/**
 * Localization strings for the Mimir Telegram notifier.
 *
 * All user-facing text lives here. Callers interpolate dynamic values (ledger
 * numbers, addresses, amounts) at the call site — the localization layer
 * provides the template; the caller provides the variables.
 *
 * ── Choosing a language ─────────────────────────────────────────────────────
 * `MIMIR_LOCALE` selects the locale (`en` or `es`; unset means `en`). The
 * selected locale is carried on the config as `config.locale`, so the bot and
 * the formatters render every message in it. Import the named English exports
 * below only when you explicitly want the reference language; product code
 * should use {@link messagesFor} with the configured locale.
 *
 * The named exports (`HELP_TITLE`, `NOTIFICATION_MD`, ...) remain the English
 * strings for backwards compatibility, and are also available as
 * `messagesFor("en")`.
 *
 * ── MarkdownV2 notes ────────────────────────────────────────────────────────
 * Static strings that will be sent to Telegram via MarkdownV2 are stored
 * pre-escaped where they contain reserved characters. Dynamic interpolations
 * are the caller's responsibility and must pass through `escapeMd` before
 * being spliced in. Plain-text strings (used without a parse_mode) are stored
 * as-is; they never contain Markdown syntax.
 *
 * ── Adding a string ─────────────────────────────────────────────────────────
 * 1. Add the key to the relevant template interface below.
 * 2. Add the English string to the matching constant.
 * 3. Add the translation to every locale entry in `MESSAGES` (TypeScript
 *    rejects a missing or malformed entry).
 * 4. Replace the inline literal in the source file with a reference through
 *    `messagesFor(locale)`.
 * 5. Add a test in tests/i18n.test.mjs that imports the key and asserts both
 *    the value and that the caller substitutes dynamic parts correctly.
 *
 * ── Adding a language ───────────────────────────────────────────────────────
 * 1. Add the code to `SUPPORTED_LOCALES` and a label to `LOCALE_LABELS`.
 * 2. Implement `Messages` for it (typically by copying `EN_MESSAGES` and
 *    translating every string, keeping the MarkdownV2 escaping rules).
 * 3. Register it in `MESSAGES`; the compiler then enforces completeness.
 */

// ── Locale registry ──────────────────────────────────────────────────────────

/** Locales this build can render. Add a code here and to `MESSAGES`. */
export const SUPPORTED_LOCALES = ["en", "es"] as const;

/** A locale this build can render. */
export type Locale = (typeof SUPPORTED_LOCALES)[number];

/** Locale used when `MIMIR_LOCALE` is unset. */
export const DEFAULT_LOCALE: Locale = "en";

/** Human-readable name of each locale, for docs and error messages. */
export const LOCALE_LABELS: Readonly<Record<Locale, string>> = {
  en: "English",
  es: "Español",
};

/**
 * Normalize an operator-supplied locale tag.
 *
 * Accepts case and region variants (`es`, `ES`, `es-ES`, `es_MX`) and maps them
 * to a supported base locale. Returns null when the language is unsupported, so
 * config loading can fail fast instead of silently rendering English.
 */
export function normalizeLocale(value: string): Locale | null {
  const base = value.trim().toLowerCase().split(/[-_]/, 1)[0] ?? "";
  return (SUPPORTED_LOCALES as readonly string[]).includes(base) ? (base as Locale) : null;
}

/** True when `value` is exactly a supported locale code. */
export function isLocale(value: string): value is Locale {
  return (SUPPORTED_LOCALES as readonly string[]).includes(value);
}

// ── Bot: help and lifecycle (English reference strings) ──────────────────────

/** Help title (MarkdownV2). */
export const HELP_TITLE = "*Mimir notifier*";

/**
 * Help intro (plain text). The caller escapes it with `escapeMd`; the command
 * lines are generated from the command registry and COMMAND_DESCRIPTIONS.
 */
export const HELP_INTRO =
  "I watch Mimir's two Soroban contracts on Stellar and post every new on-chain event here: claims opened, challenges staked, oracle resolutions, settlements and payouts.";

// ── Bot: operator controls (MarkdownV2) ─────────────────────────────────────

export const PAUSE_MESSAGES = {
  paused:
    "*Polling paused*\nThe current scan may finish, but no new cycle will start\\. Cursors were not changed\\.",
  alreadyPaused: "*Polling is already paused*",
  stopped: "*Polling cannot pause* — the process is stopping\\.",
} as const;

export const RESUME_MESSAGES = {
  resumed: "*Polling resumed*\nThe next scan starts now\\. Cursors were not changed\\.",
  alreadyRunning: "*Polling is already running*",
  stopped: "*Polling cannot resume* — the process is stopping\\.",
} as const;

// ── Bot: unknown-command hints ───────────────────────────────────────────────

/** Plain-text replies for the unknown-command hint handler. */
export interface UnknownCommandMessages {
  /** Sent when a close suggestion exists. `typed` and `suggestion` are bare command names (no leading `/`). */
  withSuggestion(typed: string, suggestion: string): string;
  /** Sent when no close suggestion exists. `typed` is the bare command name (no leading `/`). */
  noSuggestion(typed: string): string;
}

export const UNKNOWN_COMMAND_MESSAGES: UnknownCommandMessages = {
  withSuggestion: (typed: string, suggestion: string): string =>
    `Unknown command: /${typed}. Did you mean /${suggestion}?`,
  noSuggestion: (typed: string): string =>
    `Unknown command: /${typed}. Type /help to see available commands.`,
};

// ── Bot: callback recovery hints ────────────────────────────────────────────

export interface CallbackMessages {
  pauseExpiredAlert: string;
  pauseExpiredMessage: string;
  broadcastExpiredAlert: string;
  broadcastExpiredMessage: string;
}

export const CALLBACK_MESSAGES: CallbackMessages = {
  pauseExpiredAlert: "Confirmation expired. Run /pause again.",
  pauseExpiredMessage: "⏱ *Pause confirmation expired\\.* Run /pause again\\.",
  broadcastExpiredAlert: "Broadcast confirmation expired. Run /broadcast again.",
  broadcastExpiredMessage: "⚠️ Broadcast confirmation expired. Run /broadcast again.",
};

// ── Bot: audit command ───────────────────────────────────────────────────────

/**
 * Hint displayed after the audit report, pointing operators to the standalone
 * CLI. Plain text (the audit reply has no parse_mode).
 */
export const AUDIT_CLI_HINT =
  "See `npm run audit -- --help` for the standalone report tool.";

// ── Telegram command descriptions (shown in the UI autocomplete) ─────────────

/** Every command the bot registers, in menu order. */
export const COMMAND_NAMES = [
  "start",
  "help",
  "about",
  "menu",
  "status",
  "events",
  "activity",
  "claim",
  "closing",
  "fees",
  "audit",
  "contracts",
  "filters",
  "health",
  "preview",
  "categories",
  "stats",
  "pause",
  "resume",
  "follow",
  "unfollow",
  "follows",
] as const;

/** A registered command name. */
export type CommandName = (typeof COMMAND_NAMES)[number];

/** Descriptions registered with `setMyCommands`. */
export const COMMAND_DESCRIPTIONS: Readonly<Record<CommandName, string>> = {
  start: "What this bot does",
  help: "Show help",
  about: "About this bot",
  menu: "Show navigation menu",
  status: "Last-seen ledger and watched contracts",
  events: "Recent observed contract events",
  activity: "Activity summary for retained events",
  claim: "Recent events for a claim",
  closing: "Squad markets closing soon",
  fees: "Operator only: summarize fee events from retained window",
  audit: "Operator only: audit report (redacted, bounded)",
  contracts: "Contract ids and explorer links",
  filters: "Active notification filters and routing",
  health: "Health assessment and operational readiness",
  preview: "Preview channel notification formatting",
  categories: "Observed claim categories and counts",
  stats: "Notification and RPC counters with process uptime",
  pause: "Operator only: pause new scans",
  resume: "Operator only: resume polling now",
  follow: "Subscribe this chat to a market or squad ref",
  unfollow: "Remove a follow subscription",
  follows: "List active follow subscriptions for this chat",
} as const;

// ── Notification template interfaces ─────────────────────────────────────────

/**
 * MarkdownV2 notification headlines. Every dynamic value is supplied by the
 * caller and must already be `escapeMd`-escaped before being passed in. Static
 * reserved characters inside the templates are pre-escaped in each locale.
 */
export interface NotificationMarkdownTemplates {
  // ── mimir-market ────────────────────────────────────────────────────────
  claimCreated(claimId: string, category: string, creator: string): string;
  claimChallenged(claimId: string, stake: string, challenger: string): string;
  claimResolved(
    claimId: string,
    winnerSide: string,
    confidence: string,
    summary: string | null,
  ): string;
  claimCancelled(claimId: string): string;
  marketSettled(
    claimId: string,
    totalPaid: string,
    totalFees: string,
    owedToChallengers: string,
    ...rest: (readonly string[] | string | undefined)[]
  ): string;
  challengerPaid(
    claimId: string,
    challenger: string,
    stake: string,
    net: string,
    gross: string,
    fee: string,
  ): string;
  feeClaimed(amount: string, recipient: string): string;
  withdrawal(amount: string, to: string): string;
  withdrawalPending(amount: string, to: string): string;

  // ── mimir-squad ─────────────────────────────────────────────────────────
  marketCreated(
    marketId: string,
    question: string,
    captain: string,
    feeBps: string,
    deadline: string,
    category?: string | null,
  ): string;
  deposited(marketId: string, amount: string, side: string, participant: string): string;
  withdrawn(marketId: string, participant: string, amount: string, side: string): string;
  resolved(marketId: string, result: string, poolA: string, poolB: string): string;
  /** Gross payout per 1 USDC staked on the winning side (squad `resolved`). */
  resolvedPayout(ratio: string): string;
  /** Squad `resolved` whose winning side has no stake, so no ratio exists. */
  resolvedNoWinningStake(side: string): string;
  claimed(
    marketId: string,
    participant: string,
    net: string,
    gross: string,
    fee: string,
  ): string;
  feesClaimedSquad(amount: string, recipient: string): string;

  // ── Fallback and preview ────────────────────────────────────────────────
  /**
   * Sent when an event payload is malformed or the formatter throws.
   * All parameters must already be escapeMd-escaped.
   */
  fallbackEvent(
    source: string,
    contract: string,
    ledger: string,
    reason: string,
    txPart: string,
  ): string;
  previewModePrefix: string;
  channelPreviewMarket: string;
  channelPreviewSquad: string;
}

/** Plain-text notification headlines, used without a parse_mode. */
export interface NotificationPlainTemplates {
  // ── mimir-market ────────────────────────────────────────────────────────
  claimCreated(claimId: string | number, category: string, creator: string): string;
  claimChallenged(
    claimId: string | number,
    stake: string,
    challenger: string,
  ): string;
  claimResolved(
    claimId: string | number,
    winnerSide: string,
    confidence: string,
    summary: string | null,
  ): string;
  claimCancelled(claimId: string | number): string;
  marketSettled(
    claimId: string | number,
    totalPaid: string,
    totalFees: string,
    owedToChallengers: string,
    ...rest: (readonly string[] | string | undefined)[]
  ): string;
  challengerPaid(
    claimId: string | number,
    challenger: string,
    stake: string,
    net: string,
    gross: string,
    fee: string,
  ): string;
  feeClaimed(amount: string, recipient: string): string;
  withdrawal(amount: string, to: string): string;
  withdrawalPending(amount: string, to: string): string;

  // ── mimir-squad ─────────────────────────────────────────────────────────
  marketCreated(
    marketId: string | number,
    question: string,
    captain: string,
    feeBps: string,
    deadline: string,
    category?: string | null,
  ): string;
  deposited(
    marketId: string | number,
    amount: string,
    side: string,
    participant: string,
  ): string;
  withdrawn(
    marketId: string | number,
    participant: string,
    amount: string,
    side: string,
  ): string;
  resolved(
    marketId: string | number,
    result: string,
    poolA: string,
    poolB: string,
  ): string;
  resolvedPayout(ratio: string): string;
  resolvedNoWinningStake(side: string): string;
  claimed(
    marketId: string | number,
    participant: string,
    net: string,
    gross: string,
    fee: string,
  ): string;
  feesClaimedSquad(amount: string, recipient: string): string;

  /**
   * Last-resort one-liner when even the plain-text formatter cannot render.
   * Never returns an empty string.
   */
  minimal(source: string, ledger: string, eventId: string): string;
}

/**
 * Telegram HTML notification headlines. Every dynamic value is supplied by the
 * caller and must already be `escapeHtml`-escaped before being passed in.
 * Templates restrict formatting to Telegram's allowed tags: `<b>`, `<i>`,
 * `<code>`, and `<a>`.
 */
export interface NotificationHtmlTemplates {
  // ── mimir-market ────────────────────────────────────────────────────────
  claimCreated(claimId: string, category: string, creator: string): string;
  claimChallenged(claimId: string, stake: string, challenger: string): string;
  claimResolved(
    claimId: string,
    winnerSide: string,
    confidence: string,
    summary: string | null,
  ): string;
  claimCancelled(claimId: string): string;
  marketSettled(
    claimId: string,
    totalPaid: string,
    totalFees: string,
    owedToChallengers: string,
  ): string;
  challengerPaid(
    claimId: string,
    challenger: string,
    stake: string,
    net: string,
    gross: string,
    fee: string,
  ): string;
  feeClaimed(amount: string, recipient: string): string;
  withdrawal(amount: string, to: string): string;
  withdrawalPending(amount: string, to: string): string;

  // ── mimir-squad ─────────────────────────────────────────────────────────
  marketCreated(
    marketId: string,
    question: string,
    captain: string,
    feeBps: string,
    deadline: string,
  ): string;
  deposited(marketId: string, amount: string, side: string, participant: string): string;
  withdrawn(marketId: string, participant: string, amount: string, side: string): string;
  resolved(marketId: string, result: string, poolA: string, poolB: string): string;
  claimed(
    marketId: string,
    participant: string,
    net: string,
    gross: string,
    fee: string,
  ): string;
  feesClaimedSquad(amount: string, recipient: string): string;

  // ── Fallback and preview ────────────────────────────────────────────────
  fallbackEvent(
    source: string,
    contract: string,
    ledger: string,
    reason: string,
    txPart: string,
  ): string;
  previewModePrefix: string;
}

/** Operator pause replies (MarkdownV2). */
export interface PauseMessages {
  paused: string;
  alreadyPaused: string;
  stopped: string;
}

/** Operator resume replies (MarkdownV2). */
export interface ResumeMessages {
  resumed: string;
  alreadyRunning: string;
  stopped: string;
}

// ── Fee summary templates ─────────────────────────────────────────────────────

/**
 * Localized labels for the periodic fee-summary digest message.
 * Dynamic USDC amounts and short addresses are supplied by the caller;
 * only the structural labels come from the catalogue. Labels are plain text:
 * the renderer applies MarkdownV2 escaping and bold markers.
 */
export interface FeeSummaryTemplates {
  /** Section heading rendered at the top of the message. */
  heading: string;
  /** Rendered when the window contains no fee events. */
  noFees: string;
  /** Label for the grand-total USDC line. */
  totalLabel: string;
  /** Label for the event-count line. */
  eventsLabel: string;
  /** Section heading for the per-contract breakdown. */
  byContractHeading: string;
  /** Section heading for the per-recipient breakdown. */
  byRecipientHeading: string;
}

// ── Activity summary templates ────────────────────────────────────────────────

/**
 * Localized labels for the periodic activity-summary digest message.
 * Counts and formatted timestamps are interpolated by the caller.
 */
export interface ActivitySummaryTemplates {
  /** Section heading rendered at the top of the message. */
  heading: string;
  /** Label for the time window line, rendered as "<label>: <from> — <to>". */
  windowLabel: string;
  /** Label for claims-created count. */
  claimsCreatedLabel: string;
  /** Label for claims-challenged count. */
  claimsChallengedLabel: string;
  /** Label for claims-resolved count. */
  claimsResolvedLabel: string;
  /** Label for squad-deposit count. */
  squadDepositsLabel: string;
  /** Label for squad-withdrawal count. */
  squadWithdrawalsLabel: string;
  /** Label for other-event count. */
  otherLabel: string;
  /** Label for total-stake USDC. */
  totalStakeLabel: string;
  /** Label for total-deposit-volume USDC. */
  totalDepositVolumeLabel: string;
}

/** Every localized string the bot can render. */
export interface Messages {
  helpTitle: string;
  helpIntro: string;
  pauseMessages: PauseMessages;
  resumeMessages: ResumeMessages;
  callbackMessages: CallbackMessages;
  auditCliHint: string;
  commandDescriptions: Readonly<Record<CommandName, string>>;
  unknownCommandMessages: UnknownCommandMessages;
  notificationMd: NotificationMarkdownTemplates;
  notificationPlain: NotificationPlainTemplates;
  notificationHtml: NotificationHtmlTemplates;
  feeSummary: FeeSummaryTemplates;
  activitySummary: ActivitySummaryTemplates;
  explorerButtonText: string;
  mimirAppButtonText: string;
}

// ── Notifications: event headlines (English MarkdownV2) ─────────────────────

export const NOTIFICATION_MD: NotificationMarkdownTemplates = {
  // ── mimir-market ────────────────────────────────────────────────────────
  /** @param claimId already-escaped string, e.g. "7" */
  claimCreated: (claimId: string, category: string, creator: string): string =>
    `🆕 *New claim* \\#${claimId}\nCategory: ${category}\nCreator: ${creator}`,

  claimChallenged: (claimId: string, stake: string, challenger: string): string =>
    `⚔️ *Claim \\#${claimId} challenged*\nStake: *${stake}*\nChallenger: ${challenger}`,

  claimResolved: (
    claimId: string,
    winnerSide: string,
    confidence: string,
    summary: string | null,
  ): string =>
    (
      `⚖️ *Claim \\#${claimId} resolved* — winner: *${winnerSide}*\n` +
      `Confidence: ${confidence}\n` +
      (summary ? `_${summary}_` : "")
    ).trimEnd(),

  claimCancelled: (claimId: string): string =>
    `🚫 *Claim \\#${claimId} cancelled* — stakes returned`,

  marketSettled: (
    claimId: string,
    totalPaid: string,
    totalFees: string,
    owedToChallengers: string,
    ...rest: (readonly string[] | string | undefined)[]
  ): string => {
    const lines = rest[0];
    const linesPart = Array.isArray(lines)
      ? `\n${lines.join("\n")}`
      : typeof lines === "string" && lines.length > 0
        ? `\n${lines}`
        : "";
    if (linesPart) {
      return `💰 *Claim \\#${claimId} settled*\nPaid out: *${totalPaid}* · fees ${totalFees}${linesPart}`;
    }
    return `💰 *Claim \\#${claimId} settled*\nPaid out: *${totalPaid}* · fees ${totalFees}\nOwed to challengers: ${owedToChallengers}`;
  },

  challengerPaid: (
    claimId: string,
    challenger: string,
    stake: string,
    net: string,
    gross: string,
    fee: string,
  ): string =>
    `🏆 *Challenger paid* on claim \\#${claimId}\n${challenger} staked ${stake} → net *${net}*\nGross ${gross} · fee ${fee}`,

  feeClaimed: (amount: string, recipient: string): string =>
    `🧾 *Fees claimed* — ${amount} to ${recipient}`,

  withdrawal: (amount: string, to: string): string =>
    `📤 *Withdrawal* — ${amount} to ${to}`,

  withdrawalPending: (amount: string, to: string): string =>
    `⏳ *Withdrawal parked* — ${amount} claimable by ${to}`,

  // ── mimir-squad ─────────────────────────────────────────────────────────
  marketCreated: (
    marketId: string,
    question: string,
    captain: string,
    feeBps: string,
    deadline: string,
    category?: string | null,
  ): string =>
    (
      `🆕 *New squad market* \\#${marketId}\n${question}\nCaptain: ${captain} · fee ${feeBps} bps · deadline ${deadline}` +
      (category ? `\nCategory: ${category}` : "")
    ),

  deposited: (marketId: string, amount: string, side: string, participant: string): string =>
    `➕ *Squad \\#${marketId}* — ${amount} on *${side}*\nParticipant: ${participant}`,

  withdrawn: (marketId: string, participant: string, amount: string, side: string): string =>
    `➖ *Squad \\#${marketId}* — ${participant} pulled ${amount} from ${side}`,

  resolved: (marketId: string, result: string, poolA: string, poolB: string): string =>
    `🏁 *Squad \\#${marketId} resolved* — *${result}*\nPools: A ${poolA} · B ${poolB}`,

  resolvedPayout: (ratio: string): string =>
    `Payout: ${ratio} per 1 USDC staked \\(gross\\)`,

  resolvedNoWinningStake: (side: string): string =>
    `Payout: none — no stake on ${side}`,

  claimed: (
    marketId: string,
    participant: string,
    net: string,
    gross: string,
    fee: string,
  ): string =>
    `💸 *Squad payout* on \\#${marketId}\n${participant} → net *${net}* \\(gross ${gross}, fee ${fee}\\)`,

  feesClaimedSquad: (amount: string, recipient: string): string =>
    `🧾 *Squad fees claimed* — ${amount} to ${recipient}`,

  // ── Fallback ─────────────────────────────────────────────────────────────
  fallbackEvent: (
    source: string,
    contract: string,
    ledger: string,
    reason: string,
    txPart: string,
  ): string =>
    `⚠️ *Event Notification Fallback* \\(${source}\\)\nContract: \`${contract}\` · Ledger: ${ledger}${txPart}\nReason: _${reason}_`,

  // ── Preview mode prefix ──────────────────────────────────────────────────
  previewModePrefix: "🧪 *\\[PREVIEW MODE\\]*",

  // ── Channel preview headers ──────────────────────────────────────────────
  channelPreviewMarket: "🧪 *Channel Preview — mimir\\-market*",
  channelPreviewSquad: "🧪 *Channel Preview — mimir\\-squad*",
};

// ── Notifications: event headlines (English plain text) ─────────────────────

export const NOTIFICATION_PLAIN: NotificationPlainTemplates = {
  // ── mimir-market ────────────────────────────────────────────────────────
  claimCreated: (claimId: string | number, category: string, creator: string): string =>
    `New claim #${claimId}\nCategory: ${category}\nCreator: ${creator}`,

  claimChallenged: (
    claimId: string | number,
    stake: string,
    challenger: string,
  ): string =>
    `Claim #${claimId} challenged\nStake: ${stake}\nChallenger: ${challenger}`,

  claimResolved: (
    claimId: string | number,
    winnerSide: string,
    confidence: string,
    summary: string | null,
  ): string =>
    `Claim #${claimId} resolved — winner: ${winnerSide}\nConfidence: ${confidence}` +
    (summary ? `\n${summary}` : ""),

  claimCancelled: (claimId: string | number): string =>
    `Claim #${claimId} cancelled — stakes returned`,

  marketSettled: (
    claimId: string | number,
    totalPaid: string,
    totalFees: string,
    owedToChallengers: string,
    ...rest: (readonly string[] | string | undefined)[]
  ): string => {
    const lines = rest[0];
    const linesPart = Array.isArray(lines)
      ? `\n${lines.join("\n")}`
      : typeof lines === "string" && lines.length > 0
        ? `\n${lines}`
        : "";
    if (linesPart) {
      return `Claim #${claimId} settled\nPaid out: ${totalPaid} · fees ${totalFees}${linesPart}`;
    }
    return `Claim #${claimId} settled\nPaid out: ${totalPaid} · fees ${totalFees}\nOwed to challengers: ${owedToChallengers}`;
  },

  challengerPaid: (
    claimId: string | number,
    challenger: string,
    stake: string,
    net: string,
    gross: string,
    fee: string,
  ): string =>
    `Challenger paid on claim #${claimId}\n${challenger} staked ${stake} → net ${net}\nGross ${gross} · fee ${fee}`,

  feeClaimed: (amount: string, recipient: string): string =>
    `Fees claimed — ${amount} to ${recipient}`,

  withdrawal: (amount: string, to: string): string =>
    `Withdrawal — ${amount} to ${to}`,

  withdrawalPending: (amount: string, to: string): string =>
    `Withdrawal parked — ${amount} claimable by ${to}`,

  // ── mimir-squad ─────────────────────────────────────────────────────────
  marketCreated: (
    marketId: string | number,
    question: string,
    captain: string,
    feeBps: string,
    deadline: string,
    category?: string | null,
  ): string =>
    (
      `New squad market #${marketId}\n${question}\nCaptain: ${captain} · fee ${feeBps} bps · deadline ${deadline}` +
      (category ? `\nCategory: ${category}` : "")
    ),

  deposited: (
    marketId: string | number,
    amount: string,
    side: string,
    participant: string,
  ): string =>
    `Squad #${marketId} — ${amount} on ${side}\nParticipant: ${participant}`,

  withdrawn: (
    marketId: string | number,
    participant: string,
    amount: string,
    side: string,
  ): string =>
    `Squad #${marketId} — ${participant} pulled ${amount} from ${side}`,

  resolved: (
    marketId: string | number,
    result: string,
    poolA: string,
    poolB: string,
  ): string =>
    `Squad #${marketId} resolved — ${result}\nPools: A ${poolA} · B ${poolB}`,

  resolvedPayout: (ratio: string): string => `Payout: ${ratio} per 1 USDC staked (gross)`,

  resolvedNoWinningStake: (side: string): string => `Payout: none — no stake on ${side}`,

  claimed: (
    marketId: string | number,
    participant: string,
    net: string,
    gross: string,
    fee: string,
  ): string =>
    `Squad payout on #${marketId}\n${participant} → net ${net} (gross ${gross}, fee ${fee})`,

  feesClaimedSquad: (amount: string, recipient: string): string =>
    `Squad fees claimed — ${amount} to ${recipient}`,

  minimal: (source: string, ledger: string, eventId: string): string => {
    const idPart = eventId ? ` (${eventId})` : "";
    return `Mimir event (${source}) — ${ledger}${idPart}`;
  },
};

// ── Fee summary (English) ────────────────────────────────────────────────────

export const FEE_SUMMARY: FeeSummaryTemplates = {
  heading: "Fee summary",
  noFees: "No fees in window.",
  totalLabel: "Total",
  eventsLabel: "Events",
  byContractHeading: "By contract",
  byRecipientHeading: "By recipient",
};

// ── Activity summary (English) ───────────────────────────────────────────────

export const ACTIVITY_SUMMARY: ActivitySummaryTemplates = {
  heading: "Activity summary",
  windowLabel: "Window",
  claimsCreatedLabel: "Claims created",
  claimsChallengedLabel: "Claims challenged",
  claimsResolvedLabel: "Claims resolved",
  squadDepositsLabel: "Squad deposits",
  squadWithdrawalsLabel: "Squad withdrawals",
  otherLabel: "Other events",
  totalStakeLabel: "Total stake",
  totalDepositVolumeLabel: "Total deposit volume",
};

// ── Explorer button (English) ────────────────────────────────────────────────

/** Text shown on the Telegram inline keyboard button for explorer links. */
export const EXPLORER_BUTTON_TEXT = "View on Explorer";

/**
 * Text shown on the Telegram inline keyboard button that opens the Mimir web
 * app (see `MIMIR_APP_URL`). Absent from a keyboard when no URL is configured.
 */
export const MIMIR_APP_BUTTON_TEXT = "Open in Mimir";

// ── Spanish translations ─────────────────────────────────────────────────────
// Same shape and MarkdownV2 rules as the English reference strings above.
// Dynamic values arrive already escaped; static reserved characters are
// escaped here.

// ── Fee summary (Spanish) ────────────────────────────────────────────────────

const ES_FEE_SUMMARY: FeeSummaryTemplates = {
  heading: "Resumen de comisiones",
  noFees: "Sin comisiones en el período.",
  totalLabel: "Total",
  eventsLabel: "Eventos",
  byContractHeading: "Por contrato",
  byRecipientHeading: "Por destinatario",
};

// ── Activity summary (Spanish) ───────────────────────────────────────────────

const ES_ACTIVITY_SUMMARY: ActivitySummaryTemplates = {
  heading: "Resumen de actividad",
  windowLabel: "Período",
  claimsCreatedLabel: "Reclamaciones creadas",
  claimsChallengedLabel: "Reclamaciones impugnadas",
  claimsResolvedLabel: "Reclamaciones resueltas",
  squadDepositsLabel: "Depósitos en escuadrón",
  squadWithdrawalsLabel: "Retiros de escuadrón",
  otherLabel: "Otros eventos",
  totalStakeLabel: "Apuesta total",
  totalDepositVolumeLabel: "Volumen total de depósitos",
};

const ES_UNKNOWN_COMMAND_MESSAGES: UnknownCommandMessages = {
  withSuggestion: (typed: string, suggestion: string): string =>
    `Comando desconocido: /${typed}. ¿Quisiste decir /${suggestion}?`,
  noSuggestion: (typed: string): string =>
    `Comando desconocido: /${typed}. Escribe /help para ver los comandos disponibles.`,
};

const ES_PAUSE_MESSAGES: PauseMessages = {
  paused:
    "*Sondeo en pausa*\nEl escaneo actual puede terminar, pero no se iniciará ningún ciclo nuevo\\. Los cursores no cambiaron\\.",
  alreadyPaused: "*El sondeo ya está en pausa*",
  stopped: "*El sondeo no puede pausarse* — el proceso se está deteniendo\\.",
};

const ES_RESUME_MESSAGES: ResumeMessages = {
  resumed: "*Sondeo reanudado*\nEl siguiente escaneo empieza ahora\\. Los cursores no cambiaron\\.",
  alreadyRunning: "*El sondeo ya está en marcha*",
  stopped: "*El sondeo no puede reanudarse* — el proceso se está deteniendo\\.",
};

const ES_CALLBACK_MESSAGES: CallbackMessages = {
  pauseExpiredAlert: "Confirmación caducada. Ejecuta /pause de nuevo.",
  pauseExpiredMessage: "⏱ *Confirmación de pausa caducada\\.* Ejecuta /pause de nuevo\\.",
  broadcastExpiredAlert: "Confirmación de difusión caducada. Ejecuta /broadcast de nuevo.",
  broadcastExpiredMessage: "⚠️ Confirmación de difusión caducada. Ejecuta /broadcast de nuevo.",
};

const ES_COMMAND_DESCRIPTIONS: Readonly<Record<CommandName, string>> = {
  start: "Qué hace este bot",
  help: "Mostrar ayuda",
  about: "Acerca de este bot",
  menu: "Mostrar el menú de navegación",
  status: "Último ledger visto y contratos vigilados",
  events: "Eventos recientes observados de contratos",
  activity: "Resumen de actividad de los eventos retenidos",
  claim: "Eventos recientes de una reclamación",
  closing: "Mercados de escuadra que cierran pronto",
  fees: "Resumen de eventos de comisiones de la ventana retenida",
  audit: "Solo operadores: informe de auditoría (redactado, acotado)",
  contracts: "Ids de contratos y enlaces al explorador",
  filters: "Filtros activos de notificaciones y enrutamiento",
  health: "Evaluación de salud y preparación operativa",
  preview: "Previsualizar el formato de las notificaciones del canal",
  categories: "Categorías de reclamaciones observadas y conteos",
  stats: "Contadores de notificaciones y RPC con tiempo activo",
  pause: "Solo operadores: pausar nuevos escaneos",
  resume: "Solo operadores: reanudar el sondeo ahora",
  follow: "Suscribir este chat a un ref de mercado o escuadrón",
  unfollow: "Eliminar una suscripción de seguimiento",
  follows: "Listar las suscripciones activas de este chat",
};

const ES_NOTIFICATION_MD: NotificationMarkdownTemplates = {
  // ── mimir-market ────────────────────────────────────────────────────────
  claimCreated: (claimId: string, category: string, creator: string): string =>
    `🆕 *Nueva reclamación* \\#${claimId}\nCategoría: ${category}\nCreador: ${creator}`,

  claimChallenged: (claimId: string, stake: string, challenger: string): string =>
    `⚔️ *Reclamación \\#${claimId} impugnada*\nApuesta: *${stake}*\nImpugnador: ${challenger}`,

  claimResolved: (
    claimId: string,
    winnerSide: string,
    confidence: string,
    summary: string | null,
  ): string =>
    (
      `⚖️ *Reclamación \\#${claimId} resuelta* — ganador: *${winnerSide}*\n` +
      `Confianza: ${confidence}\n` +
      (summary ? `_${summary}_` : "")
    ).trimEnd(),

  claimCancelled: (claimId: string): string =>
    `🚫 *Reclamación \\#${claimId} cancelada* — apuestas devueltas`,

  marketSettled: (
    claimId: string,
    totalPaid: string,
    totalFees: string,
    owedToChallengers: string,
    ...rest: (readonly string[] | string | undefined)[]
  ): string => {
    const lines = rest[0];
    const linesPart = Array.isArray(lines)
      ? `\n${lines.join("\n")}`
      : typeof lines === "string" && lines.length > 0
        ? `\n${lines}`
        : "";
    if (linesPart) {
      return `💰 *Reclamación \\#${claimId} liquidada*\nPagado: *${totalPaid}* · comisiones ${totalFees}${linesPart}`;
    }
    return `💰 *Reclamación \\#${claimId} liquidada*\nPagado: *${totalPaid}* · comisiones ${totalFees}\nAdeudado a impugnadores: ${owedToChallengers}`;
  },

  challengerPaid: (
    claimId: string,
    challenger: string,
    stake: string,
    net: string,
    gross: string,
    fee: string,
  ): string =>
    `🏆 *Impugnador pagado* en la reclamación \\#${claimId}\n${challenger} apostó ${stake} → neto *${net}*\nBruto ${gross} · comisión ${fee}`,

  feeClaimed: (amount: string, recipient: string): string =>
    `🧾 *Comisiones reclamadas* — ${amount} a ${recipient}`,

  withdrawal: (amount: string, to: string): string =>
    `📤 *Retiro* — ${amount} a ${to}`,

  withdrawalPending: (amount: string, to: string): string =>
    `⏳ *Retiro en espera* — ${amount} reclamable por ${to}`,

  // ── mimir-squad ─────────────────────────────────────────────────────────
  marketCreated: (
    marketId: string,
    question: string,
    captain: string,
    feeBps: string,
    deadline: string,
    category?: string | null,
  ): string =>
    (
      `🆕 *Nuevo mercado de escuadrón* \\#${marketId}\n${question}\nCapitán: ${captain} · comisión ${feeBps} bps · plazo ${deadline}` +
      (category ? `\nCategoría: ${category}` : "")
    ),

  deposited: (marketId: string, amount: string, side: string, participant: string): string =>
    `➕ *Escuadrón \\#${marketId}* — ${amount} en *${side}*\nParticipante: ${participant}`,

  withdrawn: (marketId: string, participant: string, amount: string, side: string): string =>
    `➖ *Escuadrón \\#${marketId}* — ${participant} retiró ${amount} de ${side}`,

  resolved: (marketId: string, result: string, poolA: string, poolB: string): string =>
    `🏁 *Escuadrón \\#${marketId} resuelto* — *${result}*\nPozos: A ${poolA} · B ${poolB}`,

  resolvedPayout: (ratio: string): string =>
    `Pago: ${ratio} por cada 1 USDC apostado \\(bruto\\)`,

  resolvedNoWinningStake: (side: string): string =>
    `Pago: ninguno — nadie apostó en ${side}`,

  claimed: (
    marketId: string,
    participant: string,
    net: string,
    gross: string,
    fee: string,
  ): string =>
    `💸 *Pago de escuadrón* en \\#${marketId}\n${participant} → neto *${net}* \\(bruto ${gross}, comisión ${fee}\\)`,

  feesClaimedSquad: (amount: string, recipient: string): string =>
    `🧾 *Comisiones de escuadrón reclamadas* — ${amount} a ${recipient}`,

  // ── Fallback ─────────────────────────────────────────────────────────────
  fallbackEvent: (
    source: string,
    contract: string,
    ledger: string,
    reason: string,
    txPart: string,
  ): string =>
    `⚠️ *Notificación de evento alternativa* \\(${source}\\)\nContrato: \`${contract}\` · Ledger: ${ledger}${txPart}\nMotivo: _${reason}_`,

  previewModePrefix: "🧪 *VISTA PREVIA*",
  channelPreviewMarket: "🧪 *Vista previa del canal — mimir\\-market*",
  channelPreviewSquad: "🧪 *Vista previa del canal — mimir\\-squad*",
};

const ES_NOTIFICATION_PLAIN: NotificationPlainTemplates = {
  // ── mimir-market ────────────────────────────────────────────────────────
  claimCreated: (claimId: string | number, category: string, creator: string): string =>
    `Nueva reclamación #${claimId}\nCategoría: ${category}\nCreador: ${creator}`,

  claimChallenged: (
    claimId: string | number,
    stake: string,
    challenger: string,
  ): string =>
    `Reclamación #${claimId} impugnada\nApuesta: ${stake}\nImpugnador: ${challenger}`,

  claimResolved: (
    claimId: string | number,
    winnerSide: string,
    confidence: string,
    summary: string | null,
  ): string =>
    `Reclamación #${claimId} resuelta — ganador: ${winnerSide}\nConfianza: ${confidence}` +
    (summary ? `\n${summary}` : ""),

  claimCancelled: (claimId: string | number): string =>
    `Reclamación #${claimId} cancelada — apuestas devueltas`,

  marketSettled: (
    claimId: string | number,
    totalPaid: string,
    totalFees: string,
    owedToChallengers: string,
    ...rest: (readonly string[] | string | undefined)[]
  ): string => {
    const lines = rest[0];
    const linesPart = Array.isArray(lines)
      ? `\n${lines.join("\n")}`
      : typeof lines === "string" && lines.length > 0
        ? `\n${lines}`
        : "";
    if (linesPart) {
      return `Reclamación #${claimId} liquidada\nPagado: ${totalPaid} · comisiones ${totalFees}${linesPart}`;
    }
    return `Reclamación #${claimId} liquidada\nPagado: ${totalPaid} · comisiones ${totalFees}\nAdeudado a impugnadores: ${owedToChallengers}`;
  },

  challengerPaid: (
    claimId: string | number,
    challenger: string,
    stake: string,
    net: string,
    gross: string,
    fee: string,
  ): string =>
    `Impugnador pagado en la reclamación #${claimId}\n${challenger} apostó ${stake} → neto ${net}\nBruto ${gross} · comisión ${fee}`,

  feeClaimed: (amount: string, recipient: string): string =>
    `Comisiones reclamadas — ${amount} a ${recipient}`,

  withdrawal: (amount: string, to: string): string =>
    `Retiro — ${amount} a ${to}`,

  withdrawalPending: (amount: string, to: string): string =>
    `Retiro en espera — ${amount} reclamable por ${to}`,

  // ── mimir-squad ─────────────────────────────────────────────────────────
  marketCreated: (
    marketId: string | number,
    question: string,
    captain: string,
    feeBps: string,
    deadline: string,
    category?: string | null,
  ): string =>
    (
      `Nuevo mercado de escuadrón #${marketId}\n${question}\nCapitán: ${captain} · comisión ${feeBps} bps · plazo ${deadline}` +
      (category ? `\nCategoría: ${category}` : "")
    ),

  deposited: (
    marketId: string | number,
    amount: string,
    side: string,
    participant: string,
  ): string =>
    `Escuadrón #${marketId} — ${amount} en ${side}\nParticipante: ${participant}`,

  withdrawn: (
    marketId: string | number,
    participant: string,
    amount: string,
    side: string,
  ): string =>
    `Escuadrón #${marketId} — ${participant} retiró ${amount} de ${side}`,

  resolved: (
    marketId: string | number,
    result: string,
    poolA: string,
    poolB: string,
  ): string =>
    `Escuadrón #${marketId} resuelto — ${result}\nPozos: A ${poolA} · B ${poolB}`,

  resolvedPayout: (ratio: string): string => `Pago: ${ratio} por cada 1 USDC apostado (bruto)`,

  resolvedNoWinningStake: (side: string): string => `Pago: ninguno — nadie apostó en ${side}`,

  claimed: (
    marketId: string | number,
    participant: string,
    net: string,
    gross: string,
    fee: string,
  ): string =>
    `Pago de escuadrón en #${marketId}\n${participant} → neto ${net} (bruto ${gross}, comisión ${fee})`,

  feesClaimedSquad: (amount: string, recipient: string): string =>
    `Comisiones de escuadrón reclamadas — ${amount} a ${recipient}`,

  minimal: (source: string, ledger: string, eventId: string): string => {
    const idPart = eventId ? ` (${eventId})` : "";
    return `Evento de Mimir (${source}) — ${ledger}${idPart}`;
  },
};

// ── Notifications: event headlines (English HTML) ───────────────────────────

export const NOTIFICATION_HTML: NotificationHtmlTemplates = {
  // ── mimir-market ────────────────────────────────────────────────────────
  claimCreated: (claimId: string, category: string, creator: string): string =>
    `🆕 <b>New claim</b> #${claimId}\nCategory: ${category}\nCreator: ${creator}`,

  claimChallenged: (claimId: string, stake: string, challenger: string): string =>
    `⚔️ <b>Claim #${claimId} challenged</b>\nStake: <b>${stake}</b>\nChallenger: ${challenger}`,

  claimResolved: (
    claimId: string,
    winnerSide: string,
    confidence: string,
    summary: string | null,
  ): string => {
    const summaryPart = summary ? `\n<i>${summary}</i>` : "";
    return (
      `⚖️ <b>Claim #${claimId} resolved</b> — winner: <b>${winnerSide}</b>\n` +
      `Confidence: ${confidence}` +
      summaryPart
    );
  },

  claimCancelled: (claimId: string): string =>
    `🚫 <b>Claim #${claimId} cancelled</b> — stakes returned`,

  marketSettled: (
    claimId: string,
    totalPaid: string,
    totalFees: string,
    owedToChallengers: string,
  ): string =>
    `💰 <b>Claim #${claimId} settled</b>\n` +
    `Paid out: <b>${totalPaid}</b> · fees ${totalFees}\n` +
    `Owed to challengers: ${owedToChallengers}`,

  challengerPaid: (
    claimId: string,
    challenger: string,
    stake: string,
    net: string,
    gross: string,
    fee: string,
  ): string =>
    `🏆 <b>Challenger paid</b> on claim #${claimId}\n` +
    `${challenger} staked ${stake} → net <b>${net}</b>\n` +
    `Gross ${gross} · fee ${fee}`,

  feeClaimed: (amount: string, recipient: string): string =>
    `🧾 <b>Fees claimed</b> — ${amount} to ${recipient}`,

  withdrawal: (amount: string, to: string): string =>
    `📤 <b>Withdrawal</b> — ${amount} to ${to}`,

  withdrawalPending: (amount: string, to: string): string =>
    `⏳ <b>Withdrawal parked</b> — ${amount} claimable by ${to}`,

  // ── mimir-squad ─────────────────────────────────────────────────────────
  marketCreated: (
    marketId: string,
    question: string,
    captain: string,
    feeBps: string,
    deadline: string,
  ): string =>
    `🆕 <b>New squad market</b> #${marketId}\n` +
    `${question}\n` +
    `Captain: ${captain} · fee ${feeBps} bps · deadline ${deadline}`,

  deposited: (marketId: string, amount: string, side: string, participant: string): string =>
    `➕ <b>Squad #${marketId}</b> — ${amount} on <b>${side}</b>\n` +
    `Participant: ${participant}`,

  withdrawn: (marketId: string, participant: string, amount: string, side: string): string =>
    `➖ <b>Squad #${marketId}</b> — ${participant} pulled ${amount} from ${side}`,

  resolved: (marketId: string, result: string, poolA: string, poolB: string): string =>
    `🏁 <b>Squad #${marketId} resolved</b> — <b>${result}</b>\n` +
    `Pools: A ${poolA} · B ${poolB}`,

  claimed: (
    marketId: string,
    participant: string,
    net: string,
    gross: string,
    fee: string,
  ): string =>
    `💸 <b>Squad payout</b> on #${marketId}\n` +
    `${participant} → net <b>${net}</b> (gross ${gross}, fee ${fee})`,

  feesClaimedSquad: (amount: string, recipient: string): string =>
    `🧾 <b>Squad fees claimed</b> — ${amount} to ${recipient}`,

  // ── Fallback and preview ────────────────────────────────────────────────
  fallbackEvent: (
    source: string,
    contract: string,
    ledger: string,
    reason: string,
    txPart: string,
  ): string =>
    `⚠️ <b>Event Notification Fallback</b> (${source})\n` +
    `Contract: <code>${contract}</code> · Ledger: ${ledger}${txPart}\n` +
    `Reason: <i>${reason}</i>`,

  previewModePrefix: "🧪 <b>[PREVIEW MODE]</b>",
};

// ── Notifications: event headlines (Spanish HTML) ───────────────────────────

const ES_NOTIFICATION_HTML: NotificationHtmlTemplates = {
  // ── mimir-market ────────────────────────────────────────────────────────
  claimCreated: (claimId: string, category: string, creator: string): string =>
    `🆕 <b>Nueva reclamación</b> #${claimId}\nCategoría: ${category}\nCreador: ${creator}`,

  claimChallenged: (claimId: string, stake: string, challenger: string): string =>
    `⚔️ <b>Reclamación #${claimId} impugnada</b>\nApuesta: <b>${stake}</b>\nImpugnador: ${challenger}`,

  claimResolved: (
    claimId: string,
    winnerSide: string,
    confidence: string,
    summary: string | null,
  ): string => {
    const summaryPart = summary ? `\n<i>${summary}</i>` : "";
    return (
      `⚖️ <b>Reclamación #${claimId} resuelta</b> — ganador: <b>${winnerSide}</b>\n` +
      `Confianza: ${confidence}` +
      summaryPart
    );
  },

  claimCancelled: (claimId: string): string =>
    `🚫 <b>Reclamación #${claimId} cancelada</b> — apuestas devueltas`,

  marketSettled: (
    claimId: string,
    totalPaid: string,
    totalFees: string,
    owedToChallengers: string,
  ): string =>
    `💰 <b>Reclamación #${claimId} liquidada</b>\n` +
    `Pagado: <b>${totalPaid}</b> · comisiones ${totalFees}\n` +
    `Adeudado a impugnadores: ${owedToChallengers}`,

  challengerPaid: (
    claimId: string,
    challenger: string,
    stake: string,
    net: string,
    gross: string,
    fee: string,
  ): string =>
    `🏆 <b>Impugnador pagado</b> en la reclamación #${claimId}\n` +
    `${challenger} apostó ${stake} → neto <b>${net}</b>\n` +
    `Bruto ${gross} · comisión ${fee}`,

  feeClaimed: (amount: string, recipient: string): string =>
    `🧾 <b>Comisiones reclamadas</b> — ${amount} a ${recipient}`,

  withdrawal: (amount: string, to: string): string =>
    `📤 <b>Retiro</b> — ${amount} a ${to}`,

  withdrawalPending: (amount: string, to: string): string =>
    `⏳ <b>Retiro pendiente</b> — ${amount} reclamable por ${to}`,

  // ── mimir-squad ─────────────────────────────────────────────────────────
  marketCreated: (
    marketId: string,
    question: string,
    captain: string,
    feeBps: string,
    deadline: string,
  ): string =>
    `🆕 <b>Nuevo mercado de escuadrón</b> #${marketId}\n` +
    `${question}\n` +
    `Capitán: ${captain} · comisión ${feeBps} bps · cierre ${deadline}`,

  deposited: (marketId: string, amount: string, side: string, participant: string): string =>
    `➕ <b>Escuadrón #${marketId}</b> — ${amount} en <b>${side}</b>\n` +
    `Participante: ${participant}`,

  withdrawn: (marketId: string, participant: string, amount: string, side: string): string =>
    `➖ <b>Escuadrón #${marketId}</b> — ${participant} retiró ${amount} de ${side}`,

  resolved: (marketId: string, result: string, poolA: string, poolB: string): string =>
    `🏁 <b>Escuadrón #${marketId} resuelto</b> — <b>${result}</b>\n` +
    `Pozos: A ${poolA} · B ${poolB}`,

  claimed: (
    marketId: string,
    participant: string,
    net: string,
    gross: string,
    fee: string,
  ): string =>
    `💸 <b>Pago de escuadrón</b> en #${marketId}\n` +
    `${participant} → neto <b>${net}</b> (bruto ${gross}, comisión ${fee})`,

  feesClaimedSquad: (amount: string, recipient: string): string =>
    `🧾 <b>Comisiones de escuadrón reclamadas</b> — ${amount} a ${recipient}`,

  // ── Fallback and preview ────────────────────────────────────────────────
  fallbackEvent: (
    source: string,
    contract: string,
    ledger: string,
    reason: string,
    txPart: string,
  ): string =>
    `⚠️ <b>Notificación de evento alternativa</b> (${source})\n` +
    `Contrato: <code>${contract}</code> · Ledger: ${ledger}${txPart}\n` +
    `Motivo: <i>${reason}</i>`,

  previewModePrefix: "🧪 <b>[MODO VISTA PREVIA]</b>",
};

// ── Message catalog ──────────────────────────────────────────────────────────

/** English catalog. The named exports above are this object's fields. */
export const EN_MESSAGES: Messages = {
  helpTitle: HELP_TITLE,
  helpIntro: HELP_INTRO,
  pauseMessages: PAUSE_MESSAGES,
  resumeMessages: RESUME_MESSAGES,
  callbackMessages: CALLBACK_MESSAGES,
  auditCliHint: AUDIT_CLI_HINT,
  commandDescriptions: COMMAND_DESCRIPTIONS,
  unknownCommandMessages: UNKNOWN_COMMAND_MESSAGES,
  notificationMd: NOTIFICATION_MD,
  notificationPlain: NOTIFICATION_PLAIN,
  notificationHtml: NOTIFICATION_HTML,
  feeSummary: FEE_SUMMARY,
  activitySummary: ACTIVITY_SUMMARY,
  explorerButtonText: EXPLORER_BUTTON_TEXT,
  mimirAppButtonText: MIMIR_APP_BUTTON_TEXT,
};

/** Spanish catalog. */
export const ES_MESSAGES: Messages = {
  helpTitle: "*Avisador de Mimir*",
  helpIntro:
    "Vigilo los dos contratos Soroban de Mimir en Stellar y publico aquí cada nuevo evento en cadena: reclamaciones abiertas, apuestas de impugnación, resoluciones del oráculo, liquidaciones y pagos.",
  pauseMessages: ES_PAUSE_MESSAGES,
  resumeMessages: ES_RESUME_MESSAGES,
  callbackMessages: ES_CALLBACK_MESSAGES,
  auditCliHint:
    "Consulta `npm run audit -- --help` para la herramienta de informe independiente.",
  commandDescriptions: ES_COMMAND_DESCRIPTIONS,
  unknownCommandMessages: ES_UNKNOWN_COMMAND_MESSAGES,
  notificationMd: ES_NOTIFICATION_MD,
  notificationPlain: ES_NOTIFICATION_PLAIN,
  notificationHtml: ES_NOTIFICATION_HTML,
  feeSummary: ES_FEE_SUMMARY,
  activitySummary: ES_ACTIVITY_SUMMARY,
  explorerButtonText: "Ver en el explorador",
  mimirAppButtonText: "Abrir en Mimir",
};

/** Every locale's catalog. `Record<Locale, ...>` makes a locale mandatory. */
export const MESSAGES: Readonly<Record<Locale, Messages>> = {
  en: EN_MESSAGES,
  es: ES_MESSAGES,
};

/**
 * Catalog for a locale tag, falling back to English when it is unset or not
 * supported. Config validation rejects unsupported values at boot, so the
 * fallback only covers hand-built configs and older callers.
 */
export function messagesFor(locale?: string | null): Messages {
  const normalized = locale === undefined || locale === null ? null : normalizeLocale(locale);
  return MESSAGES[normalized ?? DEFAULT_LOCALE];
}
