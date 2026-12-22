/**
 * Boundary validation for Soroban RPC getEvents responses.
 *
 * Rejects structurally invalid RPC responses at the boundary before decoding,
 * protecting against misbehaving or hostile RPCs that return missing fields,
 * wrong types, or unbounded arrays.
 */

import type { rpc } from "@stellar/stellar-sdk";
import { normalizeRpcEndpoint } from "./client.js";

import { resolveMaxBackoffMs } from "./client.js";
import { eventKey, type DedupableEvent } from "../dedup.js";
import { validateScanWindow, type ScanLedgerWindow } from "./client.js";

/** Default ceiling on the number of events permitted in a single RPC response. */
export const DEFAULT_MAX_EVENTS_PER_RESPONSE = 1_000;

export type RpcNetworkIdentityProblem =
  | "not-an-object"
  | "malformed-passphrase"
  | "passphrase-mismatch";

export {
  assertRpcEndpointUrl,
  isLoopbackRpcHost,
  RpcEndpointUrlError,
  type RpcEndpointUrlOptions,
  type RpcUrlProblem,
} from "./rpc-url-policy.js";

/**
 * Error thrown when an RPC endpoint's `getNetwork` response fails network
 * identity validation.
 *
 * Messages are strictly bounded and never echo configured or reported
 * passphrases.
 */
export class RpcNetworkIdentityError extends Error {
  readonly problem: RpcNetworkIdentityProblem;

  constructor(problem: RpcNetworkIdentityProblem, message: string) {
    super(message);
    this.name = "RpcNetworkIdentityError";
    this.problem = problem;
  }
}

export interface VerifiedNetworkIdentity {
  passphrase: string;
}

/**
 * Validate a `getNetwork` RPC response against the configured network passphrase.
 *
 * Rejects non-object payloads, missing or non-string passphrases, and endpoints
 * reporting a different network passphrase than configured. Error messages are
 * bounded and never echo the raw passphrases.
 *
 * @param value The raw `getNetwork` response value to validate.
 * @param expectedPassphrase The configured Stellar network passphrase.
 * @returns The verified network identity.
 * @throws {RpcNetworkIdentityError} When the response is malformed or serves another network.
 */
export function assertNetworkIdentity(
  value: unknown,
  expectedPassphrase: string,
): VerifiedNetworkIdentity {
  if (!isRecord(value)) {
    throw new RpcNetworkIdentityError(
      "not-an-object",
      `RPC getNetwork response must be an object; got ${value === null ? "null" : typeof value}`,
    );
  }

  const rpcPassphrase = value.passphrase;
  if (typeof rpcPassphrase !== "string") {
    throw new RpcNetworkIdentityError(
      "malformed-passphrase",
      `RPC getNetwork returned a malformed passphrase (expected a string; got ${typeof rpcPassphrase})`,
    );
  }

  if (rpcPassphrase !== expectedPassphrase) {
    throw new RpcNetworkIdentityError(
      "passphrase-mismatch",
      `RPC network passphrase does not match the configured value ` +
        `(configured=${expectedPassphrase.length} chars, received=${rpcPassphrase.length} chars)`,
    );
  }

  return { passphrase: rpcPassphrase };
}
/** Default ceiling on the byte length of a single RPC HTTP response (4 MiB). */
export const DEFAULT_MAX_RESPONSE_BYTES = 4 * 1024 * 1024;
/**
 * Default bounded interval (in milliseconds) over which a provider's
 * `latestLedger` must advance before it is flagged as stale.
 *
 * Stellar closes a ledger roughly every 5 seconds, so 60 seconds corresponds
 * to ~12 missed ledger closes.
 */
export const DEFAULT_MAX_LEDGER_STALL_MS = 60_000;

export type RpcGuardProblem =
  | "response-oversized"
  | "not-an-object"
  | "events-not-an-array"
  | "events-oversized"
  | "cursor-invalid"
  | "latest-ledger-invalid"
  | "event-not-an-object"
  | "event-missing-id"
  | "event-missing-ledger";

/**
 * Error thrown when an RPC response fails structural validation.
 *
 * Messages are strictly bounded and never echo raw response payloads.
 */
export class RpcResponseShapeError extends Error {
  readonly problem: RpcGuardProblem;

  constructor(problem: RpcGuardProblem, message: string) {
    super(message);
    this.name = "RpcResponseShapeError";
    this.problem = problem;
  }
}

export interface AssertEventsResponseOptions {
  /**
   * Maximum allowed items in `events`.
   * Defaults to {@link DEFAULT_MAX_EVENTS_PER_RESPONSE}.
   */
  maxEvents?: number | undefined;
}

/** Check if a value is a non-null plain record/object. */
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Check if a ledger is a valid non-negative safe integer. */
function isValidLedger(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

/**
 * Validate the structure of a `getEvents` RPC response.
 *
 * Validates:
 * - Top-level value is a non-null object.
 * - `events` is an array whose length does not exceed `maxEvents`.
 * - `cursor` is a string (or undefined/null if omitted by endpoint).
 * - `latestLedger` is a valid non-negative integer (or undefined/null if omitted).
 * - Every event in `events` is an object with an `id` string and a valid `ledger` number.
 *
 * @param value The raw response value to validate.
 * @param options Optional configuration including `maxEvents`.
 * @returns The typed `rpc.Api.GetEventsResponse`.
 * @throws {RpcResponseShapeError} Bounded error if validation fails.
 */
export function assertEventsResponse(
  value: unknown,
  options: AssertEventsResponseOptions = {},
): rpc.Api.GetEventsResponse {
  if (!isRecord(value)) {
    throw new RpcResponseShapeError(
      "not-an-object",
      `RPC getEvents response must be an object; got ${value === null ? "null" : typeof value}`,
    );
  }

  const maxEvents = options.maxEvents ?? DEFAULT_MAX_EVENTS_PER_RESPONSE;
  const events = value.events;

  if (!Array.isArray(events)) {
    throw new RpcResponseShapeError(
      "events-not-an-array",
      `RPC getEvents response "events" field must be an array; got ${events === null ? "null" : typeof events}`,
    );
  }

  if (events.length > maxEvents) {
    throw new RpcResponseShapeError(
      "events-oversized",
      `RPC getEvents response contains ${events.length} events, exceeding cap of ${maxEvents}`,
    );
  }

  const cursor = value.cursor;
  if (cursor !== undefined && cursor !== null && typeof cursor !== "string") {
    throw new RpcResponseShapeError(
      "cursor-invalid",
      `RPC getEvents response "cursor" must be a string; got ${typeof cursor}`,
    );
  }

  const latestLedger = value.latestLedger;
  if (latestLedger !== undefined && latestLedger !== null && !isValidLedger(latestLedger)) {
    throw new RpcResponseShapeError(
      "latest-ledger-invalid",
      `RPC getEvents response "latestLedger" must be a valid non-negative integer; got ${typeof latestLedger}`,
    );
  }

  for (let i = 0; i < events.length; i++) {
    const ev = events[i];
    if (!isRecord(ev)) {
      throw new RpcResponseShapeError(
        "event-not-an-object",
        `RPC getEvents event at index ${i} must be an object; got ${ev === null ? "null" : typeof ev}`,
      );
    }

    if (typeof ev.id !== "string" || ev.id.length === 0) {
      throw new RpcResponseShapeError(
        "event-missing-id",
        `RPC getEvents event at index ${i} is missing a valid string id`,
      );
    }

    if (!isValidLedger(ev.ledger)) {
      throw new RpcResponseShapeError(
        "event-missing-ledger",
        `RPC getEvents event at index ${i} is missing a valid non-negative ledger`,
      );
    }
  }

  return value as unknown as rpc.Api.GetEventsResponse;
}

// ── Untrusted RPC retry-delay clamping ───────────────────────────────────────

/**
 * Clamp a numeric retry delay (in milliseconds) against the configured
 * authoritative maximum backoff.
 *
 * Rejects negative, non-finite (`NaN`, `Infinity`, `-Infinity`), and
 * non-numeric values by returning `null`, and clamps oversized finite values to
 * `resolveMaxBackoffMs(maxBackoffMs)`.
 */
export function clampRetryDelayMs(
  delayMs: unknown,
  maxBackoffMs?: number,
): number | null {
  const authoritativeMax = resolveMaxBackoffMs(maxBackoffMs);
  if (typeof delayMs !== "number" || !Number.isFinite(delayMs) || delayMs < 0) {
    return null;
  }
  return Math.min(delayMs, authoritativeMax);
}

/**
 * Parse and clamp a `Retry-After` header value (in seconds) from an untrusted
 * RPC response against the configured maximum backoff.
 *
 * Rejects negative, non-finite, empty, or trailing-garbage values (e.g.
 * `"-5"`, `"NaN"`, `"Infinity"`, `"10abc"`), rejects overflow to `Infinity`
 * when converting seconds to milliseconds, and clamps oversized delays to
 * `resolveMaxBackoffMs(maxBackoffMs)`.
 */
export function parseRetryAfterHeaderMs(
  headerValue: unknown,
  maxBackoffMs?: number,
): number | null {
  const authoritativeMax = resolveMaxBackoffMs(maxBackoffMs);

  let seconds: number;
  if (typeof headerValue === "number") {
    seconds = headerValue;
  } else if (typeof headerValue === "string") {
    const trimmed = headerValue.trim();
    if (!/^\d+(?:\.\d+)?$/.test(trimmed)) {
      return null;
    }
    seconds = Number(trimmed);
  } else {
    return null;
  }

  if (!Number.isFinite(seconds) || seconds < 0) {
    return null;
  }

  const delayMs = seconds * 1000;
  if (!Number.isFinite(delayMs)) {
    return null;
  }

  return Math.min(delayMs, authoritativeMax);
}
/** Matches the error message thrown by `@stellar/stellar-sdk` when `maxContentLength` is exceeded. */
const MAX_CONTENT_LENGTH_ERROR_RE = /maxContentLength size of \d+ exceeded/i;

/**
 * Validate that an RPC response byte length does not exceed the configured ceiling.
 *
 * @param byteLength The observed or declared byte length of the response.
 * @param maxBytes Maximum permitted response bytes. Defaults to {@link DEFAULT_MAX_RESPONSE_BYTES}.
 * @throws {RpcResponseShapeError} With problem `"response-oversized"` if `byteLength > maxBytes`.
 */
export function assertRpcResponseSize(
  byteLength: number,
  maxBytes: number = DEFAULT_MAX_RESPONSE_BYTES,
): void {
  if (byteLength > maxBytes) {
    throw new RpcResponseShapeError(
      "response-oversized",
      `RPC response size ${byteLength} bytes exceeds limit of ${maxBytes} bytes`,
    );
  }
}

/**
 * Normalize an HTTP client `maxContentLength` abort error into a bounded
 * {@link RpcResponseShapeError} with problem `"response-oversized"`.
 *
 * Any unrelated error is returned unchanged.
 */
export function wrapOversizedResponseError(
  err: unknown,
  maxBytes: number = DEFAULT_MAX_RESPONSE_BYTES,
): unknown {
  if (err instanceof RpcResponseShapeError) return err;
  const message =
    err instanceof Error
      ? err.message
      : typeof err === "string"
        ? err
        : "";
  if (MAX_CONTENT_LENGTH_ERROR_RE.test(message)) {
    return new RpcResponseShapeError(
      "response-oversized",
      `RPC response exceeded configured limit of ${maxBytes} bytes`,
    );
  }
  return err;
}
// ── Multi-provider disagreement tracking ─────────────────────────────────────

/** Default maximum number of window comparisons retained by {@link ProviderDisagreementTracker}. */
export const DEFAULT_MAX_DISAGREEMENT_HISTORY = 100;

/** Events returned by one RPC provider for a shared ledger window. */
export interface ProviderEventBatch {
  /** Optional provider label for diagnostics (never used to pick a winner). */
  provider?: string;
  /** Events returned by this provider for the window. */
  events: readonly DedupableEvent[];
}

/**
 * Symmetric comparison of canonical event identities from two providers on the
 * same ledger window. Exposes any disagreement without choosing an unverified
 * winner.
 */
export interface ProviderComparisonResult {
  window: ScanLedgerWindow;
  providerA: string;
  providerB: string;
  /** True only when both providers returned the exact same canonical identities and zero unidentifiable events. */
  agrees: boolean;
  /** Negation of `agrees` for direct filtering. */
  disagrees: boolean;
  /** Number of canonical event identities present in both providers' responses. */
  sharedCount: number;
  /** Canonical event identities present only in provider A (sorted). */
  onlyInA: string[];
  /** Canonical event identities present only in provider B (sorted). */
  onlyInB: string[];
  /** Count of events in provider A whose canonical identity could not be derived. */
  unidentifiableA: number;
  /** Count of events in provider B whose canonical identity could not be derived. */
  unidentifiableB: number;
}

/** Aggregated disagreement metrics across tracked ledger windows. */
export interface ProviderDisagreementSummary {
  totalWindows: number;
  agreedWindows: number;
  disagreedWindows: number;
  disagreementRate: number;
  recentDisagreements: ProviderComparisonResult[];
}

function collectCanonicalKeys(
  events: readonly DedupableEvent[],
  label: string,
): { keys: Set<string>; unidentifiable: number } {
  if (!Array.isArray(events)) {
    throw new RpcResponseShapeError(
      "events-not-an-array",
      `Provider "${label}" events must be an array; got ${events === null ? "null" : typeof events}`,
    );
  }
  const keys = new Set<string>();
  let unidentifiable = 0;
  for (const ev of events) {
    const key = eventKey(ev);
    if (key === null) {
      unidentifiable += 1;
    } else {
      keys.add(key);
    }
  }
  return { keys, unidentifiable };
}

/**
 * Compare canonical event identities returned by two RPC providers for the
 * same ledger window.
 *
 * Uses {@link eventKey} to derive canonical identities and reports missing/extra
 * identities symmetrically without selecting an unverified winner.
 */
export function compareProviderEvents(
  window: { startLedger?: unknown; endLedger?: unknown },
  batchA: ProviderEventBatch,
  batchB: ProviderEventBatch,
): ProviderComparisonResult {
  const validWindow = validateScanWindow(window);
  const providerA = batchA.provider?.trim() || "provider-a";
  const providerB = batchB.provider?.trim() || "provider-b";

  const collectedA = collectCanonicalKeys(batchA.events, providerA);
  const collectedB = collectCanonicalKeys(batchB.events, providerB);

  let sharedCount = 0;
  const onlyInA: string[] = [];
  const onlyInB: string[] = [];

  for (const key of collectedA.keys) {
    if (collectedB.keys.has(key)) {
      sharedCount += 1;
    } else {
      onlyInA.push(key);
    }
  }
  for (const key of collectedB.keys) {
    if (!collectedA.keys.has(key)) {
      onlyInB.push(key);
    }
  }

  onlyInA.sort();
  onlyInB.sort();

  const agrees =
    onlyInA.length === 0 &&
    onlyInB.length === 0 &&
    collectedA.unidentifiable === 0 &&
    collectedB.unidentifiable === 0;

  return {
    window: validWindow,
    providerA,
    providerB,
    agrees,
    disagrees: !agrees,
    sharedCount,
    onlyInA,
    onlyInB,
    unidentifiableA: collectedA.unidentifiable,
    unidentifiableB: collectedB.unidentifiable,
  };
}

/**
 * Bounded tracker for provider disagreement across ledger windows.
 *
 * Retains aggregated counts across all recorded windows and a bounded ring of
 * recent disagreements for inspection, without ever promoting an unverified
 * provider as authoritative.
 */
export class ProviderDisagreementTracker {
  readonly maxHistory: number;
  private totalWindows = 0;
  private agreedWindows = 0;
  private disagreedWindows = 0;
  private readonly recentDisagreements: ProviderComparisonResult[] = [];

  constructor(maxHistory: number = DEFAULT_MAX_DISAGREEMENT_HISTORY) {
    this.maxHistory = Number.isFinite(maxHistory) && maxHistory >= 0 ? Math.floor(maxHistory) : 0;
  }

  /** Compare two providers on `window` and record the outcome. */
  compareAndTrack(
    window: { startLedger?: unknown; endLedger?: unknown },
    batchA: ProviderEventBatch,
    batchB: ProviderEventBatch,
  ): ProviderComparisonResult {
    const result = compareProviderEvents(window, batchA, batchB);
    return this.record(result);
  }

  /** Record a pre-computed {@link ProviderComparisonResult}. */
  record(result: ProviderComparisonResult): ProviderComparisonResult {
    this.totalWindows += 1;
    if (result.agrees) {
      this.agreedWindows += 1;
    } else {
      this.disagreedWindows += 1;
      if (this.maxHistory > 0) {
        if (this.recentDisagreements.length >= this.maxHistory) {
          this.recentDisagreements.shift();
        }
        this.recentDisagreements.push(result);
      }
    }
    return result;
  }

  /** True if at least one recorded window had a disagreement. */
  hasDisagreement(): boolean {
    return this.disagreedWindows > 0;
  }

  /** Return bounded summary metrics and recent disagreements. */
  summary(): ProviderDisagreementSummary {
    return {
      totalWindows: this.totalWindows,
      agreedWindows: this.agreedWindows,
      disagreedWindows: this.disagreedWindows,
      disagreementRate: this.totalWindows === 0 ? 0 : this.disagreedWindows / this.totalWindows,
      recentDisagreements: [...this.recentDisagreements],
    };
  }

  /** Reset all tracked counts and history. */
  clear(): void {
    this.totalWindows = 0;
    this.agreedWindows = 0;
    this.disagreedWindows = 0;
    this.recentDisagreements.length = 0;
  }
}
// ── Provider ledger-progress tracking ────────────────────────────────────────

/**
 * Classification of an RPC provider's liveness based on ledger progression
 * over a bounded interval, independent of whether contract events were emitted:
 *
 * - `"active"`: provider is up-to-date (ledger advancing or within the bounded
 *   interval) and events were observed in the latest sample.
 * - `"idle"`: provider is up-to-date, and no events were observed in the latest
 *   sample. An idle event stream is healthy and must not be flagged as stale.
 * - `"stale-provider"`: provider's `latestLedger` failed to advance across the
 *   configured `maxStaleMs` interval.
 */
export type ProviderLivenessStatus = "active" | "idle" | "stale-provider";

export interface LedgerProgressSample {
  /** Chain tip (`latestLedger`) reported by the RPC provider. */
  latestLedger: number;
  /** Number of events returned in the poll (defaults to `0`). */
  eventsCount?: number | undefined;
  /** Wall-clock timestamp in ms for this observation (defaults to `now()`). */
  observedAtMs?: number | undefined;
}

export interface LedgerProgressReport {
  /** High-level classification differentiating stale providers from idle streams. */
  status: ProviderLivenessStatus;
  /** True only when `latestLedger` has not advanced for at least `maxStaleMs`. */
  stale: boolean;
  /** True when the latest sample contained zero events (`eventsCount === 0`). */
  idle: boolean;
  /** True when `latestLedger` moved backwards relative to the highest seen ledger. */
  regressed: boolean;
  /** The `latestLedger` value from the current observation. */
  latestLedger: number;
  /** Highest `latestLedger` observed so far (anchor for staleness timing). */
  baselineLedger: number;
  /** Difference `latestLedger - previousBaselineLedger` (negative on regression). */
  ledgerDelta: number;
  /** Elapsed milliseconds since `baselineLedger` was first observed without advancing. */
  stalledMs: number;
  /** Configured staleness threshold in milliseconds. */
  maxStaleMs: number;
}

export interface LedgerProgressTrackerOptions {
  /**
   * Bounded interval in milliseconds over which `latestLedger` must advance
   * before the provider is classified as `"stale-provider"`.
   * Must be a positive finite number. Defaults to {@link DEFAULT_MAX_LEDGER_STALL_MS}.
   */
  maxStaleMs?: number | undefined;
  /** Clock source returning current epoch milliseconds. Defaults to `Date.now`. */
  now?: (() => number) | undefined;
}

/**
 * Tracks a Soroban RPC provider's `latestLedger` progress over a bounded
 * interval to differentiate a stale/stuck provider from an idle event stream.
 *
 * A provider that continues advancing `latestLedger` while returning zero
 * events is classified as `"idle"` (`stale: false`), never `"stale-provider"`.
 * Only when `latestLedger` fails to advance for at least `maxStaleMs` is the
 * provider flagged as `"stale-provider"` (`stale: true`).
 */
export class LedgerProgressTracker {
  private readonly maxStaleMs: number;
  private readonly now: () => number;
  private baselineLedger: number | null = null;
  private baselineObservedAtMs: number | null = null;
  private lastReport: LedgerProgressReport | null = null;

  constructor(options: LedgerProgressTrackerOptions = {}) {
    const maxStaleMs = options.maxStaleMs ?? DEFAULT_MAX_LEDGER_STALL_MS;
    if (typeof maxStaleMs !== "number" || !Number.isFinite(maxStaleMs) || maxStaleMs <= 0) {
      throw new RangeError(
        `LedgerProgressTracker maxStaleMs must be a positive finite number; got ${String(maxStaleMs)}`,
      );
    }
    this.maxStaleMs = maxStaleMs;
    this.now = options.now ?? Date.now;
  }

  /**
   * Record a new RPC observation and return the updated liveness report.
   *
   * @throws {RpcResponseShapeError} If `latestLedger` is not a valid non-negative integer.
   */
  observe(sample: LedgerProgressSample): LedgerProgressReport {
    if (!isValidLedger(sample?.latestLedger)) {
      throw new RpcResponseShapeError(
        "latest-ledger-invalid",
        `RPC provider "latestLedger" must be a valid non-negative integer; got ${typeof sample?.latestLedger}`,
      );
    }

    const latestLedger = sample.latestLedger;
    const eventsCount = sample.eventsCount ?? 0;
    const idle = eventsCount === 0;
    const observedAtMs = sample.observedAtMs ?? this.now();

    if (typeof observedAtMs !== "number" || !Number.isFinite(observedAtMs)) {
      throw new RangeError(
        `LedgerProgressTracker observedAtMs must be a finite number; got ${String(observedAtMs)}`,
      );
    }

    if (this.baselineLedger === null || this.baselineObservedAtMs === null) {
      this.baselineLedger = latestLedger;
      this.baselineObservedAtMs = observedAtMs;
      const report: LedgerProgressReport = {
        status: idle ? "idle" : "active",
        stale: false,
        idle,
        regressed: false,
        latestLedger,
        baselineLedger: latestLedger,
        ledgerDelta: 0,
        stalledMs: 0,
        maxStaleMs: this.maxStaleMs,
      };
      this.lastReport = report;
      return report;
    }

    const previousBaseline = this.baselineLedger;
    const ledgerDelta = latestLedger - previousBaseline;

    if (ledgerDelta > 0) {
      // Provider advanced: reset stall timer even if the event stream is idle.
      this.baselineLedger = latestLedger;
      this.baselineObservedAtMs = observedAtMs;
      const report: LedgerProgressReport = {
        status: idle ? "idle" : "active",
        stale: false,
        idle,
        regressed: false,
        latestLedger,
        baselineLedger: latestLedger,
        ledgerDelta,
        stalledMs: 0,
        maxStaleMs: this.maxStaleMs,
      };
      this.lastReport = report;
      return report;
    }

    // No forward progress (stalled or regressed): keep highest baseline and anchor time.
    const stalledMs = Math.max(0, observedAtMs - this.baselineObservedAtMs);
    const stale = stalledMs >= this.maxStaleMs;
    const regressed = ledgerDelta < 0;
    const status: ProviderLivenessStatus = stale
      ? "stale-provider"
      : idle
        ? "idle"
        : "active";

    const report: LedgerProgressReport = {
      status,
      stale,
      idle,
      regressed,
      latestLedger,
      baselineLedger: previousBaseline,
      ledgerDelta,
      stalledMs,
      maxStaleMs: this.maxStaleMs,
    };
    this.lastReport = report;
    return report;
  }

  /** Return the most recent liveness report, or `null` if no sample has been observed. */
  snapshot(): LedgerProgressReport | null {
    return this.lastReport;
  }

  /** Clear tracked baseline state (e.g. after switching RPC endpoints). */
  reset(): void {
    this.baselineLedger = null;
    this.baselineObservedAtMs = null;
    this.lastReport = null;
  }
}
// ── RPC egress allowlist & redirect guard ────────────────────────────────────

export type RpcEgressProblem =
  | "invalid-url"
  | "credentials-not-allowed"
  | "protocol-not-allowed"
  | "host-not-allowed"
  | "redirect-disallowed"
  | "redirect-limit-exceeded";

/**
 * Error thrown when an RPC URL or HTTP redirect destination violates the
 * operator-configured egress allowlist or security policy.
 *
 * Messages never include embedded URL credentials or query strings.
 */
export class RpcEgressError extends Error {
  readonly problem: RpcEgressProblem;

  constructor(problem: RpcEgressProblem, message: string) {
    super(message);
    this.name = "RpcEgressError";
    this.problem = problem;
  }
}

export interface RpcEgressAllowlistOptions {
  /** Operator-configured allowlist entries (host, host:port, *.domain, or full origin URL). */
  allowlist?: readonly string[] | undefined;
  /** Permit credential-free loopback URLs (127.0.0.1, localhost, ::1) for mock mode. */
  allowLoopback?: boolean | undefined;
  /** Permit plain http: for non-loopback allowlisted entries (default false: https: required). */
  allowHttp?: boolean | undefined;
}

export interface EgressGuardedFetchOptions extends RpcEgressAllowlistOptions {
  /** Underlying fetch implementation (defaults to globalThis.fetch). */
  fetchImpl?: typeof fetch | undefined;
  /** Maximum redirect hops to follow after validating each destination (defaults to 5). */
  maxRedirects?: number | undefined;
}

const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "::1", "[::1]"]);
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);

/** Parse a comma-separated string or array of RPC egress allowlist entries. */
export function parseRpcEgressAllowlist(
  raw: string | readonly string[] | undefined,
): string[] {
  if (!raw) return [];
  const items = typeof raw === "string" ? raw.split(",") : raw;
  return items.map((entry) => entry.trim()).filter((entry) => entry.length > 0);
}

/** True when `hostname` refers to a local loopback address. */
export function isLoopbackHost(hostname: string): boolean {
  const normalized = hostname.trim().toLowerCase();
  return LOOPBACK_HOSTS.has(normalized);
}

function safeOriginLabel(url: URL): string {
  return `${url.protocol}//${url.host}`;
}

function matchesAllowlistEntry(url: URL, rawEntry: string): boolean {
  const entry = rawEntry.trim();
  if (!entry) return false;

  if (entry.includes("://")) {
    let parsed: URL;
    try {
      parsed = new URL(entry);
    } catch {
      return false;
    }
    return url.origin.toLowerCase() === parsed.origin.toLowerCase();
  }

  const lowerEntry = entry.toLowerCase();
  const host = url.host.toLowerCase();
  const hostname = url.hostname.toLowerCase();

  if (lowerEntry.startsWith("*.")) {
    const suffix = lowerEntry.slice(1); // ".example.com"
    return hostname.endsWith(suffix) && hostname.length > suffix.length;
  }

  if (lowerEntry.includes(":")) {
    return host === lowerEntry;
  }

  return hostname === lowerEntry;
}

function entryAllowsHttpOrigin(url: URL, rawEntry: string): boolean {
  if (!rawEntry.includes("://")) return false;
  try {
    const parsed = new URL(rawEntry);
    return (
      parsed.protocol === "http:" &&
      url.origin.toLowerCase() === parsed.origin.toLowerCase()
    );
  } catch {
    return false;
  }
}

/**
 * Validate an RPC URL against the operator-configured egress allowlist.
 *
 * - Rejects malformed URLs.
 * - Rejects embedded username/password credentials (even on loopback).
 * - Retains a credential-free loopback exception when `options.allowLoopback` is true.
 * - Requires `https:` unless credential-free loopback, `allowHttp: true`, or an
 *   explicit `http://` origin entry in `allowlist`.
 */
export function assertAllowedRpcUrl(
  rawUrl: string,
  options: RpcEgressAllowlistOptions = {},
): URL {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new RpcEgressError("invalid-url", "RPC URL is not a valid URL");
  }

  if (parsed.username !== "" || parsed.password !== "") {
    throw new RpcEgressError(
      "credentials-not-allowed",
      `RPC URL for ${safeOriginLabel(parsed)} must not contain embedded credentials`,
    );
  }

  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
    throw new RpcEgressError(
      "protocol-not-allowed",
      `RPC URL protocol "${parsed.protocol}" is not allowed`,
    );
  }

  const loopback = isLoopbackHost(parsed.hostname);
  if (options.allowLoopback && loopback) {
    return parsed;
  }

  const allowlist = parseRpcEgressAllowlist(options.allowlist);
  const matchedEntry = allowlist.find((entry) => matchesAllowlistEntry(parsed, entry));
  if (!matchedEntry) {
    throw new RpcEgressError(
      "host-not-allowed",
      `RPC egress destination ${safeOriginLabel(parsed)} is not in the configured allowlist`,
    );
  }

  if (
    parsed.protocol === "http:" &&
    !options.allowHttp &&
    !entryAllowsHttpOrigin(parsed, matchedEntry)
  ) {
    throw new RpcEgressError(
      "protocol-not-allowed",
      `Plain HTTP is not allowed for RPC egress destination ${safeOriginLabel(parsed)}`,
    );
  }

  return parsed;
}

/**
 * Resolve and validate an HTTP redirect `Location` target against the egress allowlist.
 */
export function validateRpcRedirect(
  currentUrl: string,
  locationHeader: string,
  options: RpcEgressAllowlistOptions = {},
): URL {
  let target: URL;
  try {
    target = new URL(locationHeader, currentUrl);
  } catch {
    throw new RpcEgressError("redirect-disallowed", "RPC redirect Location is not a valid URL");
  }
  try {
    return assertAllowedRpcUrl(target.toString(), options);
  } catch (err) {
    if (err instanceof RpcEgressError) {
      throw new RpcEgressError(
        err.problem === "credentials-not-allowed" ? "credentials-not-allowed" : "redirect-disallowed",
        `RPC redirect blocked (${err.problem}): ${err.message}`,
      );
    }
    throw err;
  }
}

/**
 * Create a `fetch` wrapper that validates both the initial RPC URL and every
 * HTTP redirect destination against the configured egress allowlist.
 */
export function createEgressGuardedFetch(
  options: EgressGuardedFetchOptions = {},
): typeof fetch {
  const fetchImpl = options.fetchImpl ?? globalThis.fetch;
  const maxRedirects = options.maxRedirects ?? 5;

  return async (
    input: Parameters<typeof fetch>[0],
    init?: Parameters<typeof fetch>[1],
  ): Promise<Response> => {
    const initialUrl =
      typeof input === "string"
        ? input
        : input instanceof URL
          ? input.toString()
          : input.url;

    let currentUrl = assertAllowedRpcUrl(initialUrl, options).toString();
    let redirects = 0;

    for (;;) {
      const response = await fetchImpl(currentUrl, {
        ...init,
        redirect: "manual",
      });

      if (!REDIRECT_STATUSES.has(response.status)) {
        return response;
      }

      const location = response.headers.get("location");
      if (!location) {
        return response;
      }

      redirects++;
      if (redirects > maxRedirects) {
        throw new RpcEgressError(
          "redirect-limit-exceeded",
          `RPC egress exceeded maximum redirect hops (${maxRedirects})`,
        );
      }

      currentUrl = validateRpcRedirect(currentUrl, location, options).toString();
    }
  };
}
/** The transport/protocol layer an RPC failure originated from. */
export type RpcFailureCategory = "dns" | "tls" | "http" | "timeout" | "transport";

/** Stable, redacted reason codes; never derived from untrusted error text. */
export type RpcFailureReasonCode =
  | "dns_not_found"
  | "dns_temp_failure"
  | "dns_lookup_failed"
  | "tls_cert_expired"
  | "tls_cert_untrusted"
  | "tls_hostname_mismatch"
  | "tls_handshake_timeout"
  | "tls_protocol_error"
  | "http_rate_limited"
  | "http_request_timeout"
  | "http_unauthorized"
  | "http_not_found"
  | "http_client_error"
  | "http_server_error"
  | "http_unexpected_status"
  | "request_timeout"
  | "connection_refused"
  | "connection_reset"
  | "network_unreachable"
  | "transport_error";

/**
 * Result of classifying an RPC failure. `summary` is built only from the
 * category, reason code, and numeric HTTP status, so it is safe for logs,
 * `/status`, and operator messages without further redaction.
 */
export interface RpcFailureClassification {
  readonly category: RpcFailureCategory;
  readonly reasonCode: RpcFailureReasonCode;
  readonly retryable: boolean;
  readonly httpStatus: number | null;
  readonly summary: string;
}

const MAX_ERROR_CAUSE_DEPTH = 8;

const DNS_NOT_FOUND_CODES = new Set(["ENOTFOUND", "EAI_NONAME", "EAI_NODATA"]);
const DNS_TEMP_CODES = new Set(["EAI_AGAIN"]);
const DNS_OTHER_CODES = new Set([
  "EAI_FAIL",
  "EAI_BADFLAGS",
  "EAI_FAMILY",
  "EAI_MEMORY",
  "EAI_SERVICE",
  "EAI_SOCKTYPE",
]);

const TLS_EXPIRED_CODES = new Set([
  "CERT_HAS_EXPIRED",
  "CERT_NOT_YET_VALID",
  "ERR_TLS_CERT_EXPIRED",
]);
const TLS_UNTRUSTED_CODES = new Set([
  "DEPTH_ZERO_SELF_SIGNED_CERT",
  "SELF_SIGNED_CERT_IN_CHAIN",
  "UNABLE_TO_VERIFY_LEAF_SIGNATURE",
  "UNABLE_TO_GET_ISSUER_CERT",
  "UNABLE_TO_GET_ISSUER_CERT_LOCALLY",
  "CERT_UNTRUSTED",
  "CERT_REVOKED",
  "CERT_CHAIN_TOO_LONG",
  "CERT_SIGNATURE_FAILURE",
  "INVALID_CA",
]);
const TLS_HOSTNAME_CODES = new Set([
  "ERR_TLS_CERT_ALTNAME_INVALID",
  "ERR_TLS_CERT_ALTNAME_FORMAT",
  "HOSTNAME_MISMATCH",
]);
const TLS_TIMEOUT_CODES = new Set(["ERR_TLS_HANDSHAKE_TIMEOUT"]);

const TIMEOUT_CODES = new Set([
  "ETIMEDOUT",
  "ESOCKETTIMEDOUT",
  "UND_ERR_CONNECT_TIMEOUT",
  "UND_ERR_HEADERS_TIMEOUT",
  "UND_ERR_BODY_TIMEOUT",
  "ABORT_ERR",
]);
const CONN_REFUSED_CODES = new Set(["ECONNREFUSED"]);
const CONN_RESET_CODES = new Set([
  "ECONNRESET",
  "EPIPE",
  "ECONNABORTED",
  "UND_ERR_SOCKET",
  "UND_ERR_CLOSED",
]);
const NET_UNREACHABLE_CODES = new Set([
  "ENETUNREACH",
  "EHOSTUNREACH",
  "ENETDOWN",
  "EHOSTDOWN",
]);

function buildFailureResult(
  category: RpcFailureCategory,
  reasonCode: RpcFailureReasonCode,
  retryable: boolean,
  httpStatus: number | null = null,
): RpcFailureClassification {
  return {
    category,
    reasonCode,
    retryable,
    httpStatus,
    summary:
      category === "http" && httpStatus !== null
        ? `RPC HTTP ${httpStatus} failure (${reasonCode})`
        : `RPC ${category.toUpperCase()} failure (${reasonCode})`,
  };
}

function classifyHttpStatus(status: number): RpcFailureClassification {
  if (status === 429) return buildFailureResult("http", "http_rate_limited", true, status);
  if (status === 408) return buildFailureResult("http", "http_request_timeout", true, status);
  if (status === 401 || status === 403) {
    return buildFailureResult("http", "http_unauthorized", false, status);
  }
  if (status === 404 || status === 410) {
    return buildFailureResult("http", "http_not_found", false, status);
  }
  if (status >= 400 && status <= 499) {
    return buildFailureResult("http", "http_client_error", false, status);
  }
  if (status >= 500 && status <= 599) {
    return buildFailureResult("http", "http_server_error", true, status);
  }
  return buildFailureResult("http", "http_unexpected_status", false, status);
}

function extractHttpStatusCandidate(node: Record<string, unknown>): number | null {
  const response = isRecord(node.response) ? node.response : null;
  const candidates = [response?.status, response?.statusCode, node.status, node.statusCode];
  for (const candidate of candidates) {
    if (
      typeof candidate === "number" &&
      Number.isInteger(candidate) &&
      candidate >= 100 &&
      candidate <= 599
    ) {
      return candidate;
    }
  }
  return null;
}

function classifyErrorCode(
  rawCode: string,
  syscall: string,
): RpcFailureClassification | null {
  const code = rawCode.trim().toUpperCase();
  if (!code) return null;

  if (DNS_NOT_FOUND_CODES.has(code)) return buildFailureResult("dns", "dns_not_found", false);
  if (DNS_TEMP_CODES.has(code)) return buildFailureResult("dns", "dns_temp_failure", true);
  if (DNS_OTHER_CODES.has(code) || code.startsWith("ERR_DNS_") || syscall === "getaddrinfo") {
    return buildFailureResult("dns", "dns_lookup_failed", true);
  }

  if (TLS_EXPIRED_CODES.has(code)) return buildFailureResult("tls", "tls_cert_expired", false);
  if (TLS_UNTRUSTED_CODES.has(code)) return buildFailureResult("tls", "tls_cert_untrusted", false);
  if (TLS_HOSTNAME_CODES.has(code)) {
    return buildFailureResult("tls", "tls_hostname_mismatch", false);
  }
  if (TLS_TIMEOUT_CODES.has(code)) {
    return buildFailureResult("tls", "tls_handshake_timeout", true);
  }
  if (
    code === "EPROTO" ||
    code.startsWith("ERR_TLS_") ||
    code.startsWith("ERR_SSL_") ||
    code.startsWith("SSL_")
  ) {
    return buildFailureResult("tls", "tls_protocol_error", false);
  }

  if (TIMEOUT_CODES.has(code)) return buildFailureResult("timeout", "request_timeout", true);
  if (CONN_REFUSED_CODES.has(code)) {
    return buildFailureResult("transport", "connection_refused", true);
  }
  if (CONN_RESET_CODES.has(code)) return buildFailureResult("transport", "connection_reset", true);
  if (NET_UNREACHABLE_CODES.has(code)) {
    return buildFailureResult("transport", "network_unreachable", true);
  }
  return null;
}

function unwrapErrorChain(root: unknown): Record<string, unknown>[] {
  const nodes: Record<string, unknown>[] = [];
  const seen = new Set<unknown>();
  const queue: unknown[] = [root];

  while (queue.length > 0 && nodes.length < MAX_ERROR_CAUSE_DEPTH) {
    const current = queue.shift();
    if (current === null || typeof current !== "object" || seen.has(current)) continue;
    seen.add(current);

    const record = current as Record<string, unknown>;
    nodes.push(record);

    if (isRecord(record.cause)) queue.push(record.cause);
    if (Array.isArray(record.errors)) {
      for (const nested of record.errors) {
        if (nested !== null && typeof nested === "object") queue.push(nested);
      }
    }
  }
  return nodes;
}

/**
 * Classify an RPC error into a separated category with a stable redacted
 * reason code and the retryability decision for that failure mode. Ordinary
 * misconfigurations are non-retryable; transient outages stay retryable.
 * Untrusted message text is only pattern-matched, never copied into the result.
 */
export function classifyRpcFailure(err: unknown): RpcFailureClassification {
  const chain = unwrapErrorChain(err);

  for (const node of chain) {
    const status = extractHttpStatusCandidate(node);
    if (status !== null) return classifyHttpStatus(status);
  }

  for (const node of chain) {
    const code = typeof node.code === "string" ? node.code : "";
    const syscall = typeof node.syscall === "string" ? node.syscall.toLowerCase() : "";
    const byCode = classifyErrorCode(code, syscall);
    if (byCode !== null) return byCode;
    if (node.name === "TimeoutError") {
      return buildFailureResult("timeout", "request_timeout", true);
    }
  }

  const messages: string[] = [];
  if (typeof err === "string") messages.push(err);
  for (const node of chain) {
    if (typeof node.message === "string") messages.push(node.message);
  }

  for (const message of messages) {
    const statusMatch = /\bstatus code (\d{3})\b/i.exec(message) ?? /\bHTTP (\d{3})\b/i.exec(message);
    if (statusMatch?.[1]) {
      const status = Number(statusMatch[1]);
      if (status >= 100 && status <= 599) return classifyHttpStatus(status);
    }

    if (/\b(?:ENOTFOUND|EAI_NONAME|EAI_NODATA)\b/i.test(message)) {
      return buildFailureResult("dns", "dns_not_found", false);
    }
    if (/\bEAI_AGAIN\b/i.test(message)) {
      return buildFailureResult("dns", "dns_temp_failure", true);
    }
    if (/\bgetaddrinfo\b/i.test(message)) {
      return buildFailureResult("dns", "dns_lookup_failed", true);
    }

    if (/\b(?:CERT_HAS_EXPIRED|CERT_NOT_YET_VALID|certificate has expired)\b/i.test(message)) {
      return buildFailureResult("tls", "tls_cert_expired", false);
    }
    if (
      /\b(?:SELF_SIGNED_CERT_IN_CHAIN|DEPTH_ZERO_SELF_SIGNED_CERT|UNABLE_TO_VERIFY_LEAF_SIGNATURE|self[- ]signed certificate)\b/i.test(
        message,
      )
    ) {
      return buildFailureResult("tls", "tls_cert_untrusted", false);
    }
    if (/\b(?:ERR_TLS_CERT_ALTNAME_INVALID|Hostname\/IP does not match certificate)\b/i.test(message)) {
      return buildFailureResult("tls", "tls_hostname_mismatch", false);
    }
    if (/\b(?:SSL routines|TLS alert|ERR_TLS_|ERR_SSL_|EPROTO)\b/i.test(message)) {
      return buildFailureResult("tls", "tls_protocol_error", false);
    }

    if (/\b(?:ETIMEDOUT|timed? ?out)\b/i.test(message)) {
      return buildFailureResult("timeout", "request_timeout", true);
    }
    if (/\bECONNREFUSED\b/i.test(message)) {
      return buildFailureResult("transport", "connection_refused", true);
    }
    if (/\b(?:ECONNRESET|EPIPE|socket hang up)\b/i.test(message)) {
      return buildFailureResult("transport", "connection_reset", true);
    }
  }

  return buildFailureResult("transport", "transport_error", true);
}

/** True when {@link classifyRpcFailure} marks the failure as retryable. */
export function isRetryableRpcFailure(err: unknown): boolean {
  return classifyRpcFailure(err).retryable;
}

/** Return the fixed, secret-free summary for an RPC failure. */
export function formatClassifiedRpcFailure(err: unknown): string {
  return classifyRpcFailure(err).summary;
}
// ── Endpoint-specific half-open circuit breaker ──────────────────────────────

/** Default number of consecutive RPC failures before opening an endpoint circuit. */
export const DEFAULT_CIRCUIT_FAILURE_THRESHOLD = 5;

/** Default cooldown period in milliseconds before allowing a half-open probe. */
export const DEFAULT_CIRCUIT_COOLDOWN_MS = 60_000;

/** Default maximum concurrent recovery probes allowed while half-open. */
export const DEFAULT_HALF_OPEN_MAX_PROBES = 1;

/** Lifecycle state of an endpoint-specific RPC circuit breaker. */
export type CircuitBreakerState = "closed" | "open" | "half-open";

export interface RpcCircuitBreakerOptions {
  /** Consecutive failures required to open the circuit. Defaults to 5. */
  failureThreshold?: number;
  /** Cooldown in milliseconds before transitioning from open to half-open. Defaults to 60_000. */
  cooldownMs?: number;
  /** Maximum bounded probes allowed in half-open state. Defaults to 1. */
  maxHalfOpenProbes?: number;
  /** Clock source in unix ms (injectable for deterministic tests). */
  now?: () => number;
}

export interface CircuitProbeDecision {
  /** Whether the caller may issue an RPC request to this endpoint. */
  allowed: boolean;
  /** Current circuit state after evaluating the request. */
  state: CircuitBreakerState;
  /** True when this request was admitted as a bounded half-open recovery probe. */
  isProbe: boolean;
  /** Normalized endpoint key this decision applies to. */
  endpoint: string;
  /** Remaining cooldown in ms when rejected in open state; 0 otherwise. */
  remainingCooldownMs: number;
}

export interface EndpointCircuitSnapshot {
  endpoint: string;
  state: CircuitBreakerState;
  /** Backward-compatible flag: true only when state is `"open"`. */
  open: boolean;
  /** True when state is `"half-open"`. */
  halfOpen: boolean;
  openedAt: number | null;
  failureCount: number;
  lastFailureAt: number | null;
  probesInFlight: number;
}

interface EndpointCircuitRecord {
  state: CircuitBreakerState;
  openedAt: number | null;
  failureCount: number;
  lastFailureAt: number | null;
  probesInFlight: number;
}

/**
 * Endpoint-specific RPC circuit breaker with bounded half-open recovery probes.
 *
 * Each normalized RPC endpoint tracks its own closed / open / half-open state
 * so a degraded endpoint cannot trip or starve another endpoint. After
 * cooldown elapses, the breaker admits at most `maxHalfOpenProbes` (default 1)
 * bounded probe instead of exposing the recovering endpoint to full poller
 * load. A successful probe closes the circuit; a failed probe immediately
 * re-opens it for a fresh cooldown.
 */
export class RpcCircuitBreaker {
  readonly failureThreshold: number;
  readonly cooldownMs: number;
  readonly maxHalfOpenProbes: number;
  private readonly now: () => number;
  private readonly endpoints = new Map<string, EndpointCircuitRecord>();

  constructor(options: RpcCircuitBreakerOptions = {}) {
    const threshold = options.failureThreshold ?? DEFAULT_CIRCUIT_FAILURE_THRESHOLD;
    this.failureThreshold = Number.isFinite(threshold) ? Math.max(1, Math.floor(threshold)) : threshold;
    const cooldown = options.cooldownMs ?? DEFAULT_CIRCUIT_COOLDOWN_MS;
    this.cooldownMs = Math.max(0, Number.isFinite(cooldown) ? cooldown : DEFAULT_CIRCUIT_COOLDOWN_MS);
    const maxProbes = options.maxHalfOpenProbes ?? DEFAULT_HALF_OPEN_MAX_PROBES;
    this.maxHalfOpenProbes = Math.max(1, Number.isFinite(maxProbes) ? Math.floor(maxProbes) : 1);
    this.now = options.now ?? (() => Date.now());
  }

  private getOrCreate(endpoint: string): { key: string; record: EndpointCircuitRecord } {
    const key = normalizeRpcEndpoint(endpoint);
    let record = this.endpoints.get(key);
    if (!record) {
      record = {
        state: "closed",
        openedAt: null,
        failureCount: 0,
        lastFailureAt: null,
        probesInFlight: 0,
      };
      this.endpoints.set(key, record);
    }
    return { key, record };
  }

  private toSnapshot(key: string, record: EndpointCircuitRecord): EndpointCircuitSnapshot {
    return {
      endpoint: key,
      state: record.state,
      open: record.state === "open",
      halfOpen: record.state === "half-open",
      openedAt: record.openedAt,
      failureCount: record.failureCount,
      lastFailureAt: record.lastFailureAt,
      probesInFlight: record.probesInFlight,
    };
  }

  /**
   * Decide whether a request to `endpoint` is permitted.
   *
   * - `closed`: allowed (`isProbe: false`).
   * - `open`: rejected while within cooldown; once cooldown elapses, transitions
   *   to `half-open` and admits one bounded recovery probe (`isProbe: true`).
   * - `half-open`: admits up to `maxHalfOpenProbes` concurrent probes; rejects
   *   additional requests so the recovering endpoint does not receive full load.
   */
  allowRequest(endpoint: string): CircuitProbeDecision {
    const { key, record } = this.getOrCreate(endpoint);

    if (record.state === "closed") {
      return {
        allowed: true,
        state: "closed",
        isProbe: false,
        endpoint: key,
        remainingCooldownMs: 0,
      };
    }

    if (record.state === "open") {
      const nowMs = this.now();
      const elapsed = record.openedAt !== null ? Math.max(0, nowMs - record.openedAt) : Infinity;
      if (elapsed >= this.cooldownMs) {
        record.state = "half-open";
        record.probesInFlight = 1;
        return {
          allowed: true,
          state: "half-open",
          isProbe: true,
          endpoint: key,
          remainingCooldownMs: 0,
        };
      }
      return {
        allowed: false,
        state: "open",
        isProbe: false,
        endpoint: key,
        remainingCooldownMs: Math.max(0, this.cooldownMs - elapsed),
      };
    }

    // half-open
    if (record.probesInFlight < this.maxHalfOpenProbes) {
      record.probesInFlight += 1;
      return {
        allowed: true,
        state: "half-open",
        isProbe: true,
        endpoint: key,
        remainingCooldownMs: 0,
      };
    }

    return {
      allowed: false,
      state: "half-open",
      isProbe: false,
      endpoint: key,
      remainingCooldownMs: 0,
    };
  }

  /** Record a successful RPC call for `endpoint`, closing any half-open circuit. */
  recordSuccess(endpoint: string): EndpointCircuitSnapshot {
    const { key, record } = this.getOrCreate(endpoint);
    record.state = "closed";
    record.openedAt = null;
    record.failureCount = 0;
    record.lastFailureAt = null;
    record.probesInFlight = 0;
    return this.toSnapshot(key, record);
  }

  /**
   * Record one or more RPC failures for `endpoint`.
   *
   * In `half-open`, a single failure immediately re-opens the circuit for a
   * fresh cooldown. In `closed`, the circuit opens once `failureCount` reaches
   * `failureThreshold`.
   */
  recordFailure(endpoint: string, count = 1): EndpointCircuitSnapshot {
    const { key, record } = this.getOrCreate(endpoint);
    const increment = Math.max(1, Math.floor(count));
    const nowMs = this.now();
    record.failureCount += increment;
    record.lastFailureAt = nowMs;

    if (record.state === "half-open") {
      record.state = "open";
      record.openedAt = nowMs;
      record.probesInFlight = 0;
    } else if (record.state === "closed" && record.failureCount >= this.failureThreshold) {
      record.state = "open";
      record.openedAt = nowMs;
      record.probesInFlight = 0;
    }

    return this.toSnapshot(key, record);
  }

  /**
   * Release a previously admitted half-open probe slot without recording a
   * success or failure (e.g. when no target was eligible to send an RPC).
   */
  releaseProbe(endpoint: string): EndpointCircuitSnapshot {
    const { key, record } = this.getOrCreate(endpoint);
    if (record.state === "half-open" && record.probesInFlight > 0) {
      record.probesInFlight -= 1;
    }
    return this.toSnapshot(key, record);
  }

  /** Return a snapshot of the circuit state for `endpoint`. */
  snapshot(endpoint: string): EndpointCircuitSnapshot {
    const { key, record } = this.getOrCreate(endpoint);
    return this.toSnapshot(key, record);
  }

  /** Return snapshots for all tracked endpoints. */
  snapshots(): Record<string, EndpointCircuitSnapshot> {
    const result: Record<string, EndpointCircuitSnapshot> = {};
    for (const [key, record] of this.endpoints.entries()) {
      result[key] = this.toSnapshot(key, record);
    }
    return result;
  }

  /** Reset one endpoint (or all endpoints when omitted) to a clean closed state. */
  reset(endpoint?: string): void {
    if (endpoint === undefined) {
      this.endpoints.clear();
      return;
    }
    this.endpoints.delete(normalizeRpcEndpoint(endpoint));
  }
}
