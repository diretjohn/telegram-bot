/**
 * Outbound notification sending: the poller's one path to Telegram.
 *
 * Extracted from `src/bot.ts` so notification-send changes and
 * command-handling changes no longer touch the same file.
 *
 * Public API (all re-exported from `src/bot.ts` for backwards compatibility):
 *   - {@link SendExtra}                   — extra options a caller attaches to a send
 *   - {@link PERMANENT_SEND_ERROR_CODES}  — stable reason codes for permanent send failures
 *   - {@link isTelegramAuthFailure}       — classifier for Telegram 401 token rejection
 *   - {@link isBotBlockedError}           — classifier for Telegram 403 bot-blocked failures
 *   - {@link isChatNotFoundError}         — classifier for Telegram 400 chat-not-found failures
 *   - {@link classifyPermanentSendError}  — unified permanent-error classifier
 *   - {@link isMarkdownParseError}        — classifier for Telegram entity-parse failures
 *   - {@link notifierSkips}               — counters for suppressed sends
 *   - {@link createNotifier}              — factory that returns the poller's send function
 *   - {@link previewRouting}              — read-only routing preview (no Telegram calls)
 *   - {@link routeStatus}                 — actionable status when zero routes are active
 */

import { createHash } from "node:crypto";
import type { Bot } from "grammy";

import {
  applyChatMigration,
  DEFAULT_ROUTE_COOLDOWN_MS,
  type BotConfig,
  type TelegramRoute,
} from "../config.js";
import { DEFAULT_MAX_LEN, redactText } from "../redact.js";
import { normalizeCategory } from "../stellar/category.js";
import type { ContractSource } from "../stellar/decode.js";
import {
  isTimeoutError,
  safeErrorMessage,
  splitTelegramMessage,
  type ExplorerKeyboard,
} from "./format.js";
import { DEFAULT_SILENT_EVENTS, isSilent } from "./priority.js";
import { retryDelayMs, type SendJournal } from "./send-journal.js";

// Re-export isTimeoutError so callers that only import from notifier.ts
// can classify timeout errors without also depending on format.ts directly.
export { isTimeoutError } from "./format.js";

// ── SendExtra ────────────────────────────────────────────────────────────────

/** A Telegram destination: a chat id plus an optional forum topic (thread) id. */
export interface NotificationDestination {
  chatId: string;
  topicId?: number | undefined;
}

/** Extra Telegram send options the poller may attach to a notification. */
export interface SendExtra {
  reply_markup?: ExplorerKeyboard | undefined;
  /**
   * Plain-text rendering of the same notification, sent without a `parse_mode`
   * when Telegram rejects the MarkdownV2 version for entity/parse reasons.
   * Optional: without it the notifier behaves exactly as before (parse errors
   * propagate, no second send). Empty or whitespace-only values count as absent.
   */
  plainText?: string | undefined;
  /**
   * Bounded identifiers for fallback logging only. Optional; never sent.
   */
  eventRef?: {
    eventId?: string | undefined;
    ledger?: number | undefined;
    source?: string | undefined;
    correlationId?: string | undefined;
  } | undefined;
  /**
   * Post the notification as a reply to this message, for chats that thread
   * their notifications. Optional: omitted from the payload entirely when
   * absent, so the send is byte-identical to the unthreaded one.
   */
  replyToMessageId?: number | undefined;
  /** Decoded contract event name used to apply silent-notification policy. */
  eventName?: string | undefined;
  /** Optional claim/event category used to resolve forum topic overrides. */
  category?: string | undefined;
  /**
   * Optional callback invoked when the send timed out before Telegram
   * responded. The notification may or may not have been accepted — this is an
   * **unknown outcome**, distinct from a confirmed rejection (4xx error).
   * Callers that maintain a send journal should call `journal.recordTimeout(id)`
   * inside this hook to flag the pending intent as a confirmed-unknown outcome
   * so recovery tooling can distinguish it from a plain crash-recovery intent.
   * The error that triggered the timeout is passed for bounded logging; never
   * re-throw from this callback.
   */
  onTimeout?: ((err: unknown) => void) | undefined;
  /** Optional Telegram forum topic id (`message_thread_id`) for single-route sends. */
  topicId?: number | undefined;
  /** Optional explicit list of destinations (each with chatId and optional topicId). */
  destinations?: readonly NotificationDestination[] | undefined;
  /**
   * When true and a `sendJournal` is attached, only send to destinations that
   * have an unresolved intent in the journal for `eventRef.eventId`.
   */
  recoverOnly?: boolean | undefined;
}

// ── isMarkdownParseError ─────────────────────────────────────────────────────

/**
 * True when a Telegram send failed because the requested parse mode could not
 * be used for the message.
 *
 * Two response families qualify:
 *  - entity/parse failures for MarkdownV2 (`can't parse entities`,
 *    `can't find end of the entity`);
 *  - an unsupported or unknown parse mode (`unsupported parse_mode`,
 *    `parse_mode is not supported`, `unknown parse mode`), which a Telegram
 *    deployment or proxy may return when it rejects the configured renderer.
 *
 * grammy (1.x) surfaces Bot API failures as `GrammyError` with `error_code`
 * and `description` straight from Telegram. The classifier requires error 400
 * when a numeric code is present, so rate limits (429), auth failures (401),
 * chat errors, and network `HttpError`s never qualify. Duck-typed errors
 * carrying the same Telegram description (mocks, wrapped rejections) match on
 * the phrasing alone when no numeric `error_code` is present.
 */
export function isMarkdownParseError(err: unknown): boolean {
  if (!err || typeof err !== "object") return false;
  const record = err as { error_code?: unknown; description?: unknown; message?: unknown };
  const text = [record.description, record.message]
    .filter((part): part is string => typeof part === "string" && part !== "")
    .join(" ");
  const parseFailure =
    /can't parse entities|can't find end of the entity/i.test(text) ||
    /unsupported parse[_ ]mode|unknown parse[_ ]mode|parse[_ ]mode (?:is )?(?:unsupported|not supported)/i.test(
      text,
    );
  if (!parseFailure) return false;
  if (typeof record.error_code === "number") return record.error_code === 400;
  return true;
}

/**
 * The most recent parse-mode fallback, for diagnostics and tests.
 *
 * `selectedMode` records which renderer actually delivered the event:
 * `markdown-v2` for the first attempt, `plain-text` for the fallback. Only
 * bounded, redacted values are stored — never message text, a token, or a raw
 * remote payload.
 */
export interface ParseFallbackDiagnostic {
  at: number;
  source: string;
  selectedMode: "plain-text";
  error: string;
  eventRef?: SendExtra["eventRef"];
}

export const notifierDiagnostics: { lastParseFallback: ParseFallbackDiagnostic | null } = {
  lastParseFallback: null,
};

/** Test helper — resets the recorded fallback diagnostic. */
export function resetNotifierDiagnostics(): void {
  notifierDiagnostics.lastParseFallback = null;
}

/**
 * Extract `parameters.migrate_to_chat_id` from a Telegram Bot API 400 error
 * when a group chat has been upgraded to a supergroup. Returns `null` for any
 * other error or invalid migration target.
 */
export function extractMigrateToChatId(err: unknown): string | null {
  if (!err || typeof err !== "object") return null;
  const record = err as {
    error_code?: unknown;
    parameters?: { migrate_to_chat_id?: unknown } | undefined;
  };
  if (typeof record.error_code === "number" && record.error_code !== 400) {
    return null;
  }
  const raw = record.parameters?.migrate_to_chat_id;
  if (typeof raw === "number") {
    return Number.isSafeInteger(raw) && raw !== 0 ? String(raw) : null;
  }
  if (typeof raw === "string") {
    const trimmed = raw.trim();
    return /^-?\d+$/.test(trimmed) && trimmed !== "0" ? trimmed : null;
  }
  return null;
}

/**
 * True when a Telegram send failed due to missing chat/channel permissions
 * (e.g. 403 Forbidden, bot kicked/blocked/not a member, or 400 lacking send
 * rights). Rate limits (429), auth errors (401), entity-parse errors (400),
 * and transient network errors never qualify.
 */
export function isPermissionFailure(err: unknown): boolean {
  if (!err || typeof err !== "object") return false;
  const record = err as { error_code?: unknown; description?: unknown; message?: unknown };
  if (typeof record.error_code === "number") {
    if (record.error_code === 403) return true;
    if (record.error_code !== 400) return false;
  }
  const text = [record.description, record.message]
    .filter((part): part is string => typeof part === "string" && part !== "")
    .join(" ");
  return /not enough rights|have no rights to send|chat_write_forbidden|bot was kicked|bot was blocked|bot is not a member|need administrator rights/i.test(
    text,
  );
}

// ── Route Cooldowns ──────────────────────────────────────────────────────────

export interface RouteCooldownState {
  chatId: string;
  until: number;
  failures: number;
  reason: string;
}

export interface RouteCooldownTracker {
  isInCooldown(chatId: string): boolean;
  getCooldown(chatId: string): RouteCooldownState | undefined;
  recordPermissionFailure(chatId: string, reason: string): RouteCooldownState | undefined;
  clearCooldown(chatId: string): boolean;
  clearAllCooldowns(): void;
}

export function createRouteCooldownTracker(
  cooldownMs: number,
  now: () => number = Date.now,
): RouteCooldownTracker {
  const entries = new Map<string, RouteCooldownState>();
  const duration = Number.isFinite(cooldownMs) && cooldownMs > 0 ? cooldownMs : 0;

  function activeEntry(chatId: string): RouteCooldownState | undefined {
    const entry = entries.get(chatId);
    if (!entry) return undefined;
    if (now() >= entry.until) {
      entries.delete(chatId);
      return undefined;
    }
    return entry;
  }

  return {
    isInCooldown(chatId: string): boolean {
      return activeEntry(chatId) !== undefined;
    },
    getCooldown(chatId: string): RouteCooldownState | undefined {
      const entry = activeEntry(chatId);
      return entry ? { ...entry } : undefined;
    },
    recordPermissionFailure(chatId: string, reason: string): RouteCooldownState | undefined {
      if (duration <= 0 || !chatId) return undefined;
      const prev = entries.get(chatId);
      const next: RouteCooldownState = {
        chatId,
        until: now() + duration,
        failures: (prev?.failures ?? 0) + 1,
        reason,
      };
      entries.set(chatId, next);
      return { ...next };
    },
    clearCooldown(chatId: string): boolean {
      return entries.delete(chatId);
    },
    clearAllCooldowns(): void {
      entries.clear();
    },
  };
}

/** Optional dependencies for {@link createNotifier}. */
export interface NotifierOptions {
  /** Shared limiter across destination routes (defaults to a fresh limiter per notifier). */
  limiter?: SendLimiter | undefined;
  /** Maximum concurrent sends when creating a default limiter. */
  maxConcurrentSends?: number | undefined;
  /** Override per-route permission-failure cooldown in ms (`0` disables). */
  cooldownMs?: number | undefined;
  /** Optional external cooldown tracker shared across callers. */
  cooldowns?: RouteCooldownTracker | undefined;
  /** Optional callback invoked when a route is updated via `migrate_to_chat_id`. */
  onRouteMigrated?: ((fromChatId: string, toChatId: string) => void) | undefined;
  /** Optional send journal for persisting per-destination delivery outcomes. */
  sendJournal?: SendJournal | undefined;
  /** Clock override for journal timestamps and cooldown timing (defaults to `Date.now`). */
  now?: (() => number) | undefined;
}

// ── sanitizeTelegramError ────────────────────────────────────────────────────

export interface SanitizedTelegramError {
  /** Stable error code from Telegram (`error_code`) or Node/network (`code`), if present. */
  errorCode?: number | string;
  /** Redacted, whitespace-collapsed, length-bounded error description. */
  description: string;
}

/**
 * Sanitize a Telegram or transport error before persisting it to the send
 * journal: applies existing redaction rules and length limits to remote
 * descriptions while retaining stable error codes for operator triage.
 */
export function sanitizeTelegramError(
  err: unknown,
  secrets: readonly string[] = [],
): SanitizedTelegramError {
  let errorCode: number | string | undefined;
  let rawDescription: string | undefined;

  if (err && typeof err === "object") {
    const record = err as { error_code?: unknown; code?: unknown; description?: unknown };
    if (typeof record.error_code === "number" && Number.isFinite(record.error_code)) {
      errorCode = record.error_code;
    } else if (typeof record.code === "number" && Number.isFinite(record.code)) {
      errorCode = record.code;
    } else if (typeof record.code === "string" && record.code.trim() !== "") {
      errorCode = record.code.trim().slice(0, 64);
    }

    if (typeof record.description === "string" && record.description.trim() !== "") {
      rawDescription = record.description;
    }
  }

  let description: string;
  if (rawDescription !== undefined) {
    const collapsed = rawDescription.replace(/\s+/g, " ").trim();
    const redacted = redactText(collapsed, { secrets, maxLen: DEFAULT_MAX_LEN }).trim();
    description = redacted || "unknown error";
  } else if (
    err &&
    typeof err === "object" &&
    !(err instanceof Error) &&
    typeof (err as { message?: unknown }).message !== "string" &&
    errorCode !== undefined
  ) {
    description = `error code ${errorCode}`;
  } else {
    description = safeErrorMessage(err, secrets);
  }

  return {
    ...(errorCode !== undefined ? { errorCode } : {}),
    description,
  };
}
// ── isForumTopicClosed ───────────────────────────────────────────────────────

/**
 * True when a Telegram send failed because the target forum topic is closed.
 *
 * Telegram returns HTTP 400 with one of two descriptions for a closed topic:
 *
 *  - `"Bad Request: TOPIC_CLOSED"` — the topic exists but has been locked by
 *    an admin; no new messages may be posted until it is re-opened.
 *  - `"Bad Request: message thread not found"` — the topic was deleted or the
 *    `message_thread_id` never referred to a valid topic in this supergroup.
 *
 * Both are permanent route failures: retrying the same send will keep failing
 * until an operator re-opens or recreates the topic. The classifier matches
 * the shape grammy surfaces (error_code + description on `GrammyError`) and
 * also duck-typed errors that carry only a description string, so mocks in
 * tests do not need the full grammy class.
 *
 * Rate limits (429), auth failures (401), network errors, and every other
 * 400-level Bot API error (bad parse, chat not found, …) are intentionally
 * excluded so only this specific permanent condition is caught.
 */
export function isForumTopicClosed(err: unknown): boolean {
  if (!err || typeof err !== "object") return false;
  const record = err as { error_code?: unknown; description?: unknown; message?: unknown };
  const text = [record.description, record.message]
    .filter((part): part is string => typeof part === "string" && part !== "")
    .join(" ");
  if (!/TOPIC_CLOSED|message thread not found/i.test(text)) return false;
  if (typeof record.error_code === "number") return record.error_code === 400;
  return true;
}

// ── Permanent send error classifiers ─────────────────────────────────────────

/**
 * Stable reason codes for permanent Telegram delivery failures that must not
 * enter the transient retry loop.
 */
export const PERMANENT_SEND_ERROR_CODES = {
  BOT_BLOCKED: "BOT_BLOCKED",
  CHAT_NOT_FOUND: "CHAT_NOT_FOUND",
} as const;

export type PermanentSendErrorReason =
  (typeof PERMANENT_SEND_ERROR_CODES)[keyof typeof PERMANENT_SEND_ERROR_CODES];

function extractTelegramErrorText(err: unknown): { errorCode?: number; text: string } | null {
  if (!err || typeof err !== "object") return null;
  const record = err as { error_code?: unknown; description?: unknown; message?: unknown };
  const text = [record.description, record.message]
    .filter((part): part is string => typeof part === "string" && part !== "")
    .join(" ");
  return {
    errorCode: typeof record.error_code === "number" ? record.error_code : undefined,
    text,
  };
}

/**
 * True when Telegram rejected the bot's credentials (HTTP 401 Unauthorized).
 *
 * grammy surfaces Bot API failures as `GrammyError` with `error_code` and
 * `description` from Telegram, so a rejected `BOT_TOKEN` on `getMe`,
 * `getUpdates`, or `setWebhook` carries `error_code: 401`. Duck-typed errors
 * carrying only a description are matched on the phrasing alone. Rate limits,
 * network errors, and every other Bot API status never qualify.
 */
export function isTelegramAuthFailure(err: unknown): boolean {
  const info = extractTelegramErrorText(err);
  if (!info) return false;
  if (info.errorCode === 401) return true;
  if (info.errorCode !== undefined) return false;
  return /unauthorized|invalid token/i.test(info.text);
}

/**
 * True when Telegram rejected a send because the user blocked the bot (403).
 */
export function isBotBlockedError(err: unknown): boolean {
  const info = extractTelegramErrorText(err);
  if (!info || !/bot was blocked/i.test(info.text)) return false;
  if (info.errorCode !== undefined) return info.errorCode === 403;
  return true;
}

/**
 * True when Telegram rejected a send because the target chat does not exist (400).
 */
export function isChatNotFoundError(err: unknown): boolean {
  const info = extractTelegramErrorText(err);
  if (!info || !/chat not found/i.test(info.text)) return false;
  if (info.errorCode !== undefined) return info.errorCode === 400;
  return true;
}

/**
 * Classify a Telegram send failure into a stable permanent reason code, or
 * return `null` for transient / unrecognized errors.
 */
export function classifyPermanentSendError(err: unknown): PermanentSendErrorReason | null {
  if (isBotBlockedError(err)) return PERMANENT_SEND_ERROR_CODES.BOT_BLOCKED;
  if (isChatNotFoundError(err)) return PERMANENT_SEND_ERROR_CODES.CHAT_NOT_FOUND;
  return null;
}

// ── Helpers ──────────────────────────────────────────────────────────────────

/** Bounded log fragment identifying which event a fallback send belongs to. */
function eventRefLabel(eventRef: SendExtra["eventRef"]): string {
  if (!eventRef) return "";
  const parts: string[] = [];
  if (typeof eventRef.source === "string" && eventRef.source) parts.push(eventRef.source);
  if (typeof eventRef.ledger === "number" && Number.isFinite(eventRef.ledger)) {
    parts.push(`ledger ${eventRef.ledger}`);
  }
  if (typeof eventRef.eventId === "string" && eventRef.eventId) parts.push(eventRef.eventId);
  if (typeof eventRef.correlationId === "string" && eventRef.correlationId) {
    parts.push(`correlation ${eventRef.correlationId}`);
  }
  return parts.length > 0 ? ` (${parts.join(" ")})` : "";
}

/** Stable dedupe key for a (chatId, topicId) destination. */
function destinationKey(chatId: string, topicId?: number): string {
  return `${chatId}\0${topicId !== undefined ? String(topicId) : ""}`;
}

/** Resolves the destination chat id for a contract source. */
function resolveChatId(
  config: Pick<BotConfig, "chatId" | "marketChatId" | "squadChatId"> & Partial<Pick<BotConfig, "chatIds">>,
  source: ContractSource | undefined,
): string {
  const defaultChat = config.chatId ?? config.chatIds?.[0] ?? "";
  if (source === "market") return config.marketChatId || defaultChat;
  if (source === "squad") return config.squadChatId || defaultChat;
  return defaultChat;
}

/**
 * Resolve the target Telegram chat ID for a given contract source, falling back
 * to the configured default chat.
 */
export function resolveRouteChatId(
  config: Pick<BotConfig, "chatId"> &
    Partial<Pick<BotConfig, "marketChatId" | "squadChatId" | "chatIds">>,
  source?: ContractSource,
): string {
  return resolveChatId(config, source);
}

/** Resolves whether link previews are disabled for a contract source. */
function resolveLinkPreviewDisabled(
  config: Partial<Pick<BotConfig, "linkPreviewMarket" | "linkPreviewSquad">>,
  source: ContractSource | undefined,
): boolean {
  if (source === "market") return !config.linkPreviewMarket;
  if (source === "squad") return !config.linkPreviewSquad;
  return true;
}

// ── routeStatus ──────────────────────────────────────────────────────────────

/** Outcome of checking which configured notification routes are active. */
export type RouteStatus =
  | { state: "active"; activeRoutes: number }
  | {
      state: "no-active-routes";
      activeRoutes: 0;
      /** Human-readable, actionable explanation. Never claims delivery. */
      message: string;
    };

/**
 * Report whether any notification route is active. A zero-active-route result
 * is reported distinctly from healthy delivery, and it never implies that a
 * notification was delivered.
 *
 * `activeRoutes` is the count of routes the caller considers enabled; when it
 * is zero the result is `no-active-routes` with an actionable message.
 */
export function routeStatus(activeRoutes: number): RouteStatus {
  if (Number.isFinite(activeRoutes) && activeRoutes > 0) {
    return { state: "active", activeRoutes: Math.floor(activeRoutes) };
  }
  return {
    state: "no-active-routes",
    activeRoutes: 0,
    message:
      "No notification routes are enabled: every configured route is disabled, so no notifications will be sent. Enable at least one route in the chat configuration (chatId, marketChatId, squadChatId) to receive notifications. No delivery has been attempted or confirmed.",
  };
}

// ── notifierSkips ────────────────────────────────────────────────────────────

/**
 * Sends suppressed by notifier guards (empty render or route permission
 * cooldown), counted so callers can prove a skipped send never reached the
 * Telegram API.
 */
export const notifierSkips = { emptyText: 0, routeCooldown: 0 };

// ── previewRouting ───────────────────────────────────────────────────────────

/** Result of previewing where a notification would be delivered. */
export interface RoutingPreview {
  /** Destinations that will receive the message. */
  matched: Array<{ chatId: string; source: ContractSource | undefined }>;
  /** Destinations suppressed by policy (empty render, blank chat id). */
  filtered: Array<{ source: ContractSource | undefined; reason: "empty-text" | "no-chat-id" }>;
  /** Destinations that cannot be reached (no chat configured for the source). */
  unavailable: Array<{ source: ContractSource | undefined; reason: "no-chat-id" }>;
  /** Whether the message would be sent silently. */
  silent: boolean;
  /** Link preview disabled flag used for the destination. */
  linkPreviewDisabled: boolean;
}

/**
 * Previews the routing decision for a notification without calling Telegram.
 * Uses the same chat resolution, empty-text guard, and silent/link-preview
 * policy as {@link createNotifier}, so the preview cannot drift from delivery.
 */
export function previewRouting(
  text: string | null,
  config: Pick<BotConfig, "chatId" | "marketChatId" | "squadChatId"> &
    Partial<Pick<BotConfig, "chatIds" | "linkPreviewMarket" | "linkPreviewSquad" | "silentEvents">>,
  source?: ContractSource,
  extra?: Pick<SendExtra, "eventName">,
): RoutingPreview {
  const preview: RoutingPreview = {
    matched: [],
    filtered: [],
    unavailable: [],
    silent: Boolean(
      extra?.eventName && isSilent(extra.eventName, config.silentEvents ?? DEFAULT_SILENT_EVENTS),
    ),
    linkPreviewDisabled: resolveLinkPreviewDisabled(config, source),
  };

  if (typeof text !== "string" || text.trim() === "") {
    preview.filtered.push({ source, reason: "empty-text" });
    return preview;
  }

  const chatId = resolveChatId(config, source);
  if (chatId.trim() === "") {
    preview.unavailable.push({ source, reason: "no-chat-id" });
    return preview;
  }

  preview.matched.push({ chatId, source });
  return preview;
}

// ── Bounded retry_after & per-route pacing ───────────────────────────────────

/** Default upper bound (60s) for honoring Telegram `retry_after` flood delays. */
export const DEFAULT_MAX_RETRY_AFTER_MS = 60_000;

export type RetryAfterParseResult =
  | { status: "none" }
  | { status: "ok"; delayMs: number }
  | { status: "rejected"; reason: "malformed" | "extreme"; raw: unknown };

function readRawRetryAfter(err: unknown): { present: boolean; raw: unknown } {
  if (!err || typeof err !== "object") return { present: false, raw: undefined };
  const e = err as Record<string, unknown> & {
    parameters?: Record<string, unknown>;
    response?: { headers?: unknown };
    headers?: unknown;
  };

  if (e.parameters && typeof e.parameters === "object" && "retry_after" in e.parameters) {
    return { present: true, raw: e.parameters.retry_after };
  }
  if ("retry_after" in e) {
    return { present: true, raw: e.retry_after };
  }

  const headers = (e.response?.headers ?? e.headers) as
    | { get?: (name: string) => unknown; [key: string]: unknown }
    | undefined;
  if (headers && typeof headers === "object") {
    const val =
      typeof headers.get === "function"
        ? headers.get("retry-after") ?? headers.get("Retry-After")
        : headers["retry-after"] ?? headers["Retry-After"];
    if (val !== undefined && val !== null) {
      return { present: true, raw: val };
    }
  }

  return { present: false, raw: undefined };
}

/**
 * Parse and validate a Telegram flood `retry_after` delay (in seconds),
 * rejecting malformed (non-finite, non-positive, non-numeric) or extreme
 * (`> maxRetryAfterMs`) server delays.
 */
export function parseBoundedRetryAfterMs(
  err: unknown,
  maxRetryAfterMs: number = DEFAULT_MAX_RETRY_AFTER_MS,
): RetryAfterParseResult {
  const { present, raw } = readRawRetryAfter(err);
  if (!present) return { status: "none" };

  let seconds: number;
  if (typeof raw === "number") {
    seconds = raw;
  } else if (typeof raw === "string") {
    const trimmed = raw.trim();
    if (trimmed === "" || !/^\d+(?:\.\d+)?$/.test(trimmed)) {
      return { status: "rejected", reason: "malformed", raw };
    }
    seconds = Number(trimmed);
  } else {
    return { status: "rejected", reason: "malformed", raw };
  }

  if (!Number.isFinite(seconds) || seconds <= 0) {
    return { status: "rejected", reason: "malformed", raw };
  }

  const delayMs = Math.ceil(seconds * 1000);
  if (!Number.isFinite(delayMs) || delayMs > maxRetryAfterMs) {
    return { status: "rejected", reason: "extreme", raw };
  }

  return { status: "ok", delayMs };
}

export interface RoutePacerOptions {
  maxRetryAfterMs?: number | undefined;
  now?: (() => number) | undefined;
  sleep?: ((ms: number) => Promise<void>) | undefined;
}

export interface RoutePacer {
  waitForRoute(route: string): Promise<void>;
  recordFloodResponse(route: string, err: unknown): RetryAfterParseResult;
  getRouteCooldownUntil(route: string): number | null;
}

const defaultSleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/**
 * Per-route flood pacer: when Telegram returns a valid bounded `retry_after`
 * for one destination route (`chatId`), only that route waits out the cooldown
 * while unrelated routes continue unblocked.
 */
export function createRoutePacer(options?: RoutePacerOptions): RoutePacer {
  const maxRetryAfterMs = options?.maxRetryAfterMs ?? DEFAULT_MAX_RETRY_AFTER_MS;
  const now = options?.now ?? Date.now;
  const sleep = options?.sleep ?? defaultSleep;
  const cooldownUntilByRoute = new Map<string, number>();

  async function waitForRoute(route: string): Promise<void> {
    const deadline = cooldownUntilByRoute.get(route);
    if (deadline === undefined) return;
    const remaining = deadline - now();
    if (remaining > 0) {
      await sleep(remaining);
    } else {
      cooldownUntilByRoute.delete(route);
    }
  }

  function recordFloodResponse(route: string, err: unknown): RetryAfterParseResult {
    const parsed = parseBoundedRetryAfterMs(err, maxRetryAfterMs);
    if (parsed.status === "ok") {
      const target = now() + parsed.delayMs;
      const existing = cooldownUntilByRoute.get(route) ?? 0;
      if (target > existing) {
        cooldownUntilByRoute.set(route, target);
      }
    } else if (parsed.status === "rejected") {
      console.warn(
        `[notifier] rejected ${parsed.reason} retry_after for route ${route}: ${String(parsed.raw).slice(0, 32)}`,
      );
    }
    return parsed;
  }

  function getRouteCooldownUntil(route: string): number | null {
    return cooldownUntilByRoute.get(route) ?? null;
  }

  return { waitForRoute, recordFloodResponse, getRouteCooldownUntil };
}

export interface NotifierOptions {
  /** Upper bound for honoring Telegram `retry_after` flood delays. */
  maxRetryAfterMs?: number | undefined;
  /** Sleep override for per-route flood pacing. */
  sleep?: ((ms: number) => Promise<void>) | undefined;
  /** Optional external per-route flood pacer. */
  pacer?: RoutePacer | undefined;
}

// ── SendLimiter ──────────────────────────────────────────────────────────────

/** Default maximum number of concurrent outbound Telegram `sendMessage` calls. */
export const DEFAULT_MAX_CONCURRENT_SENDS = 4;

export type SendLimiterShutdownMode = "drain" | "cancel";

/**
 * Thrown when a send is rejected because the {@link SendLimiter} was shut down
 * (either newly submitted after shutdown or cancelled while queued).
 */
export class SendLimiterClosedError extends Error {
  readonly mode: SendLimiterShutdownMode;

  constructor(mode: SendLimiterShutdownMode = "drain") {
    super(
      mode === "cancel"
        ? "Telegram send limiter shut down (pending sends cancelled)"
        : "Telegram send limiter is shutting down",
    );
    this.name = "SendLimiterClosedError";
    this.mode = mode;
  }
}

export interface SendLimiterOptions {
  /** Maximum number of concurrent `sendMessage` calls across all routes. */
  maxConcurrent?: number | undefined;
}

export interface SendLimiterStats {
  active: number;
  queued: number;
  maxConcurrent: number;
  closed: boolean;
}

export interface SendLimiter {
  run<T>(fn: () => Promise<T>): Promise<T>;
  shutdown(mode?: SendLimiterShutdownMode): Promise<void>;
  stats(): SendLimiterStats;
}

/**
 * Bounded global concurrency limiter shared across all Telegram destination routes.
 *
 * `shutdown("drain")` stops accepting new work and waits for queued + in-flight
 * sends to finish. `shutdown("cancel")` stops accepting new work, immediately
 * rejects all queued sends with {@link SendLimiterClosedError}, and waits for
 * in-flight sends to settle.
 */
export function createSendLimiter(options?: SendLimiterOptions): SendLimiter {
  const maxConcurrent = options?.maxConcurrent ?? DEFAULT_MAX_CONCURRENT_SENDS;
  if (!Number.isInteger(maxConcurrent) || maxConcurrent < 1) {
    throw new RangeError(
      `maxConcurrent must be a positive integer, got ${String(maxConcurrent)}`,
    );
  }

  let active = 0;
  let closed = false;
  const queue: Array<{
    fn: () => Promise<unknown>;
    resolve: (value: unknown) => void;
    reject: (reason?: unknown) => void;
  }> = [];
  const idleResolvers: Array<() => void> = [];

  function notifyIdleIfDone(): void {
    if (active === 0 && queue.length === 0 && idleResolvers.length > 0) {
      const resolvers = idleResolvers.splice(0, idleResolvers.length);
      for (const resolve of resolvers) resolve();
    }
  }

  function startTask(
    fn: () => Promise<unknown>,
    resolve: (value: unknown) => void,
    reject: (reason?: unknown) => void,
  ): void {
    active += 1;
    Promise.resolve()
      .then(fn)
      .then(resolve, reject)
      .finally(() => {
        active -= 1;
        const next = queue.shift();
        if (next) {
          startTask(next.fn, next.resolve, next.reject);
        } else {
          notifyIdleIfDone();
        }
      });
  }

  function run<T>(fn: () => Promise<T>): Promise<T> {
    if (closed) {
      return Promise.reject(new SendLimiterClosedError("drain"));
    }
    return new Promise<T>((resolve, reject) => {
      if (active < maxConcurrent) {
        startTask(
          fn as () => Promise<unknown>,
          resolve as (value: unknown) => void,
          reject,
        );
      } else {
        queue.push({
          fn: fn as () => Promise<unknown>,
          resolve: resolve as (value: unknown) => void,
          reject,
        });
      }
    });
  }

  function shutdown(mode: SendLimiterShutdownMode = "drain"): Promise<void> {
    closed = true;
    if (mode === "cancel" && queue.length > 0) {
      const cancelled = queue.splice(0, queue.length);
      for (const item of cancelled) {
        item.reject(new SendLimiterClosedError("cancel"));
      }
    }
    if (active === 0 && queue.length === 0) {
      return Promise.resolve();
    }
    return new Promise<void>((resolve) => {
      idleResolvers.push(resolve);
    });
  }

  function stats(): SendLimiterStats {
    return { active, queued: queue.length, maxConcurrent, closed };
  }

  return { run, shutdown, stats };
}

/**
 * Resolve the Telegram forum topic (`message_thread_id`) for a notification.
 *
 * Precedence:
 * 1. Explicit category override in `config.categoryForumTopics` (matched case-insensitively
 *    via `normalizeCategory`). A `null` override disables topic routing for that
 *    category and returns `undefined` instead of falling back to the default topic.
 * 2. `config.defaultForumTopicId` when the category is unmatched or absent.
 * 3. `undefined` (unthreaded) when neither applies.
 */
export function resolveForumTopicId(
  config: Partial<Pick<BotConfig, "defaultForumTopicId" | "categoryForumTopics">>,
  category?: string,
): number | undefined {
  if (typeof category === "string" && category.trim() !== "" && config.categoryForumTopics) {
    const targetKey = normalizeCategory(category);
    if (targetKey) {
      if (Object.prototype.hasOwnProperty.call(config.categoryForumTopics, targetKey)) {
        const direct = config.categoryForumTopics[targetKey];
        if (direct === null) return undefined;
        if (typeof direct === "number" && Number.isInteger(direct) && direct >= 1) return direct;
      }
      for (const [rawKey, value] of Object.entries(config.categoryForumTopics)) {
        if (normalizeCategory(rawKey) === targetKey) {
          if (value === null) return undefined;
          if (typeof value === "number" && Number.isInteger(value) && value >= 1) return value;
        }
      }
    }
  }

  const def = config.defaultForumTopicId;
  return typeof def === "number" && Number.isInteger(def) && def >= 1 ? def : undefined;
}

// ── NotifierOptions ──────────────────────────────────────────────────────────

const DEFAULT_NOTIFIER_INITIAL_BACKOFF_MS = 1_000;
const DEFAULT_NOTIFIER_MAX_BACKOFF_MS = 60_000;

/**
 * Optional persistent retry scheduling for {@link createNotifier}.
 *
 * When configured, failed sends persist their next eligible attempt timestamp
 * (`nextAttemptAt`) to the send journal, and a restarted notifier hydrates
 * pending timestamps before sending so pending deliveries honour their
 * remaining backoff instead of bursting immediately on restart.
 */
export interface NotifierRetryOptions {
  journal: SendJournal;
  /** Clock used to compute and evaluate `nextAttemptAt` (defaults to `Date.now`). */
  now?: () => number;
  /** Sleep function used to wait until a persisted `nextAttemptAt` (defaults to `setTimeout`). */
  sleep?: (ms: number) => Promise<void>;
  /** Initial backoff in ms when a failure has no `retry_after` hint (default: 1000). */
  initialBackoffMs?: number;
  /** Maximum backoff cap in ms (default: 60_000). */
  maxBackoffMs?: number;
}

/** Optional extensions for {@link createNotifier}. */
export interface NotifierOptions {
  retry?: NotifierRetryOptions | undefined;
  /**
   * When true, require a valid positive integer `message_id` in every
   * `sendMessage` response and throw {@link InvalidDeliveryResultError} if missing.
   */
  requireMessageId?: boolean | undefined;
}

function extractRetryAfterMs(err: unknown): number | null {
  if (!err || typeof err !== "object") return null;
  const params = (err as { parameters?: { retry_after?: unknown } }).parameters;
  if (params && typeof params.retry_after === "number" && Number.isFinite(params.retry_after) && params.retry_after > 0) {
    return Math.ceil(params.retry_after * 1_000);
  }
  return null;
}

// ── createNotifier ───────────────────────────────────────────────────────────

/**
 * The poller's send path: route each contract's messages to its named chat,
 * with the event's explorer button when `extra.reply_markup` is set.
 *
 * MarkdownV2 first; exactly one plain-text retry when Telegram rejects the
 * entities *and* the caller supplied a non-blank `extra.plainText`. The retry
 * carries no `parse_mode`, so it cannot fail the same way. Every other failure —
 * network, rate limit, auth, unknown chats, or a failed plain-text retry —
 * propagates unchanged, preserving the poller's existing error/cursor
 * accounting. An oversized payload is split into chunks and an
 * unspecified one into a single call, so the MarkdownV2-to-plain-text
 * retry happens at most once per chunk, never in a loop.
 *
 * A rendering that is empty, whitespace-only, or not a string at all is
 * skipped before any API call: Telegram rejects blank message text with a
 * 400, and a formatters' `null` must never turn into a doomed send. The skip
 * is counted in {@link notifierSkips} and logged with bounded metadata.
 */
/**
 * Error thrown when Telegram's `sendMessage` response is missing a valid positive
 * integer `message_id`, so the caller does not treat it as confirmed delivery.
 */
export class InvalidDeliveryResultError extends Error {
  constructor(detail?: string) {
    super(
      detail
        ? `Telegram sendMessage returned an invalid delivery result: ${detail}`
        : "Telegram sendMessage returned an invalid delivery result (missing message_id)",
    );
    this.name = "InvalidDeliveryResultError";
  }
}

/**
 * Extract a valid Telegram `message_id` (positive finite integer) from a
 * `sendMessage` response, or return `null` when missing or malformed.
 */
export function extractMessageId(response: unknown): number | null {
  if (!response || typeof response !== "object") return null;
  const id = (response as { message_id?: unknown }).message_id;
  if (typeof id !== "number" || !Number.isInteger(id) || id <= 0) return null;
  return id;
}

function assertDeliveryMessageId(response: unknown): void {
  if (extractMessageId(response) !== null) return;
  const shape =
    response === null
      ? "null"
      : response === undefined
        ? "undefined"
        : typeof response === "object"
          ? `missing/invalid message_id`
          : typeof response;
  throw new InvalidDeliveryResultError(shape);
}

export type Notifier = ((
  text: string | null,
  source?: ContractSource,
  extra?: SendExtra,
) => Promise<void>) & {
  migrateRoute: (fromChatId: string, toChatId: string) => boolean;
  resolveChatId: (chatId: string) => string;
  clearCooldown: (chatId: string) => boolean;
  clearAllCooldowns: () => void;
  isInCooldown: (chatId: string) => boolean;
  getCooldown: (chatId: string) => RouteCooldownState | undefined;
  limiter: SendLimiter;
  shutdown: (mode?: SendLimiterShutdownMode) => Promise<void>;
};

export function createNotifier(
  bot: Pick<Bot, "api">,
  config: Pick<BotConfig, "chatId" | "marketChatId" | "squadChatId" | "botToken"> &
    Partial<
      Pick<
        BotConfig,
        | "chatIds"
        | "linkPreviewMarket"
        | "linkPreviewSquad"
        | "silentEvents"
        | "routes"
        | "routeCooldownMs"
        | "defaultForumTopicId"
        | "categoryForumTopics"
      >
    >,
  options?: NotifierOptions,
): Notifier {
  const migrations = new Map<string, string>();
  const secrets = typeof config.botToken === "string" ? [config.botToken] : [];
  const sendJournal = options?.sendJournal;
  const retry = options?.retry;
  const requireMessageId = options?.requireMessageId === true;
  const retryNow = retry?.now ?? Date.now;
  const retrySleep = retry?.sleep ?? defaultSleep;
  const initialBackoffMs = Math.max(0, retry?.initialBackoffMs ?? DEFAULT_NOTIFIER_INITIAL_BACKOFF_MS);
  const maxBackoffMs = Math.max(initialBackoffMs, retry?.maxBackoffMs ?? DEFAULT_NOTIFIER_MAX_BACKOFF_MS);
  const scheduledRetries = new Map<string, { nextAttemptAt: number; attempts: number }>();
  let retryStateLoaded = false;

  async function ensureRetryStateLoaded(): Promise<void> {
    if (!retry || retryStateLoaded) return;
    retryStateLoaded = true;
    try {
      for (const entry of await retry.journal.loadPending()) {
        if (typeof entry.nextAttemptAt === "number" && Number.isFinite(entry.nextAttemptAt)) {
          scheduledRetries.set(entry.id, {
            nextAttemptAt: entry.nextAttemptAt,
            attempts: typeof entry.attempts === "number" && Number.isFinite(entry.attempts) ? entry.attempts : 1,
          });
        }
      }
    } catch (err) {
      console.warn(`[notifier] failed to load persisted retry schedule: ${safeErrorMessage(err, secrets)}`);
    }
  }

  async function recordRetryFailure(eventId: string | undefined, err: unknown): Promise<void> {
    if (!retry || !eventId) return;
    const prevAttempts = scheduledRetries.get(eventId)?.attempts ?? 0;
    const retryAfterMs = extractRetryAfterMs(err);
    const delayMs =
      retryAfterMs !== null
        ? retryAfterMs
        : Math.min(initialBackoffMs * 2 ** prevAttempts, maxBackoffMs);
    const nextAttemptAt = retryNow() + delayMs;
    const attempts = prevAttempts + 1;
    scheduledRetries.set(eventId, { nextAttemptAt, attempts });
    try {
      await retry.journal.recordRetry(eventId, nextAttemptAt, attempts);
    } catch (journalErr) {
      console.warn(
        `[notifier] failed to persist retry schedule for ${eventId}: ${safeErrorMessage(journalErr, secrets)}`,
      );
    }
  }

  async function clearRetrySuccess(eventId: string | undefined): Promise<void> {
    if (!retry || !eventId || !scheduledRetries.has(eventId)) return;
    scheduledRetries.delete(eventId);
    try {
      await retry.journal.recordDone(eventId);
    } catch (journalErr) {
      console.warn(
        `[notifier] failed to clear retry schedule for ${eventId}: ${safeErrorMessage(journalErr, secrets)}`,
      );
    }
  }
  const now = options?.now ?? Date.now;
  const cooldownMs = options?.cooldownMs ?? config.routeCooldownMs ?? DEFAULT_ROUTE_COOLDOWN_MS;
  const cooldowns = options?.cooldowns ?? createRouteCooldownTracker(cooldownMs, now);
  const limiter =
    options?.limiter ?? createSendLimiter({ maxConcurrent: options?.maxConcurrentSends });
  const pacer =
    options?.pacer ??
    createRoutePacer({
      maxRetryAfterMs: options?.maxRetryAfterMs,
      now: options?.now,
      sleep: options?.sleep,
    });

  // Only this route waits out a valid bounded retry_after; other routes keep sending.
  const sendToRoute = async (
    chatId: string,
    body: string,
    payloadOptions: Parameters<typeof bot.api.sendMessage>[2],
  ): Promise<void> => {
    await pacer.waitForRoute(chatId);
    try {
      // The pacer wait happens outside the limiter so a cooling route never holds a slot.
      const res = await limiter.run(() => bot.api.sendMessage(chatId, body, payloadOptions));
      if (requireMessageId) assertDeliveryMessageId(res);
    } catch (err) {
      pacer.recordFloodResponse(chatId, err);
      throw err;
    }
  };
  // Index verified routes by chatId for topic lookup at send time. Routes are
  // verified (verifyRoutes) before createNotifier is called.
  const routeMap = new Map<string, TelegramRoute>();
  for (const route of config.routes ?? []) {
    routeMap.set(route.chatId, route);
  }

  function resolveMigratedChatId(chatId: string): string {
    let current = chatId;
    const seen = new Set<string>();
    while (migrations.has(current) && !seen.has(current)) {
      seen.add(current);
      current = migrations.get(current)!;
    }
    return current;
  }

  function migrateRoute(fromChatId: string, toChatId: string): boolean {
    const from = fromChatId.trim();
    const to = toChatId.trim();
    if (!from || !to || from === to) return false;
    // Prevent cyclic migrations (e.g. to -> ... -> from).
    if (resolveMigratedChatId(to) === from) return false;
    if (migrations.get(from) === to) return false;

    migrations.set(from, to);
    applyChatMigration(config, from, to);
    console.warn(`[notifier] route migrated to supergroup chat id`);
    options?.onRouteMigrated?.(from, to);
    return true;
  }

  async function sendToChat(
    chatId: string,
    text: string,
    notificationOptions: {
      parse_mode: "MarkdownV2";
      link_preview_options: { is_disabled: boolean };
      disable_notification?: boolean;
    },
    silentOption: { disable_notification?: boolean },
    extra?: SendExtra,
    omitReplyTo = false,
    topicId?: number,
  ): Promise<void> {
    const replyToMessageId = omitReplyTo ? undefined : extra?.replyToMessageId;
    const reportTimeout = (err: unknown): void => {
      if (isTimeoutError(err) && typeof extra?.onTimeout === "function") {
        try {
          extra.onTimeout(err);
        } catch {
          // onTimeout must never interrupt the error path.
        }
      }
    };
    const threadOption = topicId !== undefined ? { message_thread_id: topicId } : {};

    // Oversized payloads go out as ordered chunks under Telegram's limit. The
    // thread reply rides on the first chunk and the explorer button on the
    // last, so the message reads exactly like the unsplit one.
    const parts = splitTelegramMessage(text);
    if (parts.length > 1) {
      for (const [index, part] of parts.entries()) {
        try {
          await sendToRoute(chatId, part, {
            ...notificationOptions,
            ...threadOption,
            ...(index === parts.length - 1 && extra?.reply_markup
              ? { reply_markup: extra.reply_markup }
              : {}),
            ...(index === 0 && replyToMessageId !== undefined
              ? { reply_parameters: { chat_id: chatId, message_id: replyToMessageId } }
              : {}),
          });
        } catch (chunkErr) {
          reportTimeout(chunkErr);
          throw chunkErr;
        }
      }
      return;
    }

    try {
      await sendToRoute(chatId, text, {
        ...notificationOptions,
        ...threadOption,
        ...(extra?.reply_markup ? { reply_markup: extra.reply_markup } : {}),
        ...(replyToMessageId !== undefined
          ? { reply_parameters: { chat_id: chatId, message_id: replyToMessageId } }
          : {}),
      });
      return;
    } catch (err) {
      // When the HTTP call timed out, the notification may have been accepted
      // by Telegram even though the client received no response. Notify the
      // caller so it can flag the pending journal intent as an unknown outcome
      // rather than a confirmed rejection, before the error propagates.
      reportTimeout(err);
      // A blank fallback is no fallback: sending whitespace-only text would
      // just draw the same 400, so the original parse error propagates.
      const fallback = extra?.plainText;
      if (typeof fallback !== "string" || fallback.trim() === "" || !isMarkdownParseError(err)) {
        throw err;
      }
      // Only bounded metadata is logged: the fallback outcome, the safe error
      // category, and the caller-supplied event reference — never message
      // text, tokens, or remote payloads.
      const diagnosticError = safeErrorMessage(err, secrets);
      const fallbackSource = extra?.eventRef?.source;
      notifierDiagnostics.lastParseFallback = {
        at: Date.now(),
        source: typeof fallbackSource === "string" && fallbackSource ? fallbackSource.slice(0, 32) : "default",
        selectedMode: "plain-text",
        error: diagnosticError,
        ...(extra?.eventRef ? { eventRef: extra.eventRef } : {}),
      };
      console.warn(
        `[notifier] MarkdownV2 rejected${eventRefLabel(extra?.eventRef)}, ` +
          `selected_mode=plain-text retrying as plain text: ${diagnosticError}`,
      );
      // Plain text (no parse mode), same per-source link preview setting.
      await sendToRoute(chatId, fallback, {
        link_preview_options: notificationOptions.link_preview_options,
        ...silentOption,
        ...threadOption,
        ...(extra?.reply_markup ? { reply_markup: extra.reply_markup } : {}),
        ...(replyToMessageId !== undefined
          ? { reply_parameters: { chat_id: chatId, message_id: replyToMessageId } }
          : {}),
      });
    }
  }

  const notify = async (
    text: string | null,
    source?: ContractSource,
    extra?: SendExtra,
  ): Promise<void> => {
    if (typeof text !== "string" || text.trim() === "") {
      notifierSkips.emptyText += 1;
      // Only bounded metadata: which chat path and how short the render was —
      // never the payload itself.
      console.warn(
        `[notifier] skipped empty message${eventRefLabel(extra?.eventRef)} ` +
          `(source=${typeof source === "string" && source ? source.slice(0, 32) : "default"}, ` +
          `chars=${typeof text === "string" ? text.length : -1})`,
      );
      return;
    }

    const defaultChatId = resolveChatId(config, source);
    const rawDestinations: readonly NotificationDestination[] =
      extra?.destinations && extra.destinations.length > 0
        ? extra.destinations
        : [
            {
              chatId: defaultChatId,
              // Precedence: explicit per-send topic, then a verified route topic,
              // then the category override / default forum topic.
              topicId:
                extra?.topicId ??
                routeMap.get(defaultChatId)?.topicId ??
                resolveForumTopicId(config, extra?.category),
            },
          ];

    // Deduplicate destinations by (chatId, topicId) while preserving order.
    const seen = new Set<string>();
    let destinations: NotificationDestination[] = [];
    for (const dest of rawDestinations) {
      const key = destinationKey(dest.chatId, dest.topicId);
      if (seen.has(key)) continue;
      seen.add(key);
      destinations.push(dest);
    }

    const eventId = extra?.eventRef?.eventId;
    const retryEventId = typeof eventId === "string" && eventId.length > 0 ? eventId : undefined;
    if (retry && retryEventId) {
      // Honour a persisted retry schedule (possibly from before a restart) instead of bursting.
      await ensureRetryStateLoaded();
      const scheduled = scheduledRetries.get(retryEventId);
      if (scheduled) {
        const waitMs = retryDelayMs(scheduled.nextAttemptAt, retryNow());
        if (waitMs > 0) await retrySleep(waitMs);
      }
    }
    if (sendJournal && extra?.recoverOnly && eventId) {
      const pending = await sendJournal.loadPendingForEvent(eventId);
      const pendingKeys = new Set(
        pending.map((entry) => destinationKey(entry.chatId ?? "", entry.topicId)),
      );
      destinations = destinations.filter((dest) =>
        pendingKeys.has(destinationKey(dest.chatId, dest.topicId)),
      );
      if (destinations.length === 0) return;
    }

    // Destinations whose chat hit a permission failure are skipped until the
    // cooldown expires or is cleared; the other destinations still send.
    const cooling = destinations.filter((dest) => cooldowns.isInCooldown(dest.chatId));
    if (cooling.length > 0) {
      notifierSkips.routeCooldown += cooling.length;
      console.warn(
        `[notifier] skipped send during permission cooldown${eventRefLabel(extra?.eventRef)} ` +
          `(source=${typeof source === "string" && source ? source.slice(0, 32) : "default"}, routes=${cooling.length})`,
      );
      destinations = destinations.filter((dest) => !cooldowns.isInCooldown(dest.chatId));
      if (destinations.length === 0) return;
    }

    // Select link preview settings based on the contract source.
    // Commands (where source is undefined) always use TELEGRAM_OPTIONS (disabled).
    const linkPreviewDisabled = resolveLinkPreviewDisabled(config, source);

    const silentOption = extra?.eventName && isSilent(extra.eventName, config.silentEvents ?? DEFAULT_SILENT_EVENTS)
      ? { disable_notification: true }
      : {};
    const notificationOptions = {
      parse_mode: "MarkdownV2" as const,
      link_preview_options: { is_disabled: linkPreviewDisabled },
      ...silentOption,
    };

    if (sendJournal && eventId && !extra?.recoverOnly) {
      const textHash = createHash("sha256").update(text).digest("hex").slice(0, 16);
      const ledger = extra?.eventRef?.ledger ?? 0;
      const eventName = extra?.eventName ?? "";
      const eventSource = source ?? extra?.eventRef?.source ?? "";
      const at = now();
      for (const dest of destinations) {
        try {
          await sendJournal.recordIntent({
            id: eventId,
            source: eventSource,
            ledger,
            eventName,
            chatId: dest.chatId,
            ...(dest.topicId !== undefined ? { topicId: dest.topicId } : {}),
            textHash,
            at,
          });
        } catch (err) {
          console.error(
            `[notifier] send journal intent failed for ${eventId}: ${safeErrorMessage(err, secrets)}`,
          );
        }
      }
    }

    const recordDone = async (dest: NotificationDestination, outcome: "sent" | "failed"): Promise<void> => {
      if (!sendJournal || !eventId) return;
      try {
        await sendJournal.recordDone(eventId, dest, outcome);
      } catch (err) {
        console.error(
          `[notifier] send journal done failed for ${eventId}: ${safeErrorMessage(err, secrets)}`,
        );
      }
    };

    const recordInvalidResult = async (err: InvalidDeliveryResultError): Promise<void> => {
      if (!sendJournal || !eventId) return;
      try {
        await sendJournal.recordInvalidResult(eventId, err.message);
      } catch (journalErr) {
        console.error(
          `[notifier] send journal invalid-result failed for ${eventId}: ${safeErrorMessage(journalErr, secrets)}`,
        );
      }
    };

    let firstError: unknown;
    for (const dest of destinations) {
      try {
        try {
          await sendToChat(dest.chatId, text, notificationOptions, silentOption, extra, false, dest.topicId);
        } catch (err) {
          // A group upgraded to a supergroup: follow migrate_to_chat_id once.
          const migratedTo = extractMigrateToChatId(err);
          if (!migratedTo || !migrateRoute(dest.chatId, migratedTo)) throw err;
          await sendToChat(migratedTo, text, notificationOptions, silentOption, extra, true, dest.topicId);
        }
        cooldowns.clearCooldown(dest.chatId);
        await recordDone(dest, "sent");
      } catch (err) {
        if (isPermissionFailure(err)) {
          const reason = safeErrorMessage(err, secrets);
          const state = cooldowns.recordPermissionFailure(dest.chatId, reason);
          if (state) {
            console.warn(
              `[notifier] route entered permission cooldown for ${cooldownMs}ms` +
                `${eventRefLabel(extra?.eventRef)}: ${reason}`,
            );
          }
        }
        if (err instanceof InvalidDeliveryResultError) {
          // Outcome unknown: keep the journal intent recoverable instead of settling it.
          await recordInvalidResult(err);
        } else {
          await recordDone(dest, "failed");
        }
        if (firstError === undefined) firstError = err;
      }
    }
    if (firstError !== undefined) {
      await recordRetryFailure(retryEventId, firstError);
      throw firstError;
    }
    await clearRetrySuccess(retryEventId);
  };

  return Object.assign(notify, {
    migrateRoute,
    resolveChatId: resolveMigratedChatId,
    clearCooldown: (chatId: string) => cooldowns.clearCooldown(chatId),
    clearAllCooldowns: () => cooldowns.clearAllCooldowns(),
    isInCooldown: (chatId: string) => cooldowns.isInCooldown(chatId),
    getCooldown: (chatId: string) => cooldowns.getCooldown(chatId),
    limiter,
    shutdown: (mode?: SendLimiterShutdownMode) => limiter.shutdown(mode),
  });
}
