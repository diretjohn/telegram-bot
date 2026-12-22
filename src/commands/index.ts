/**
 * The command catalogue — the one place that knows which commands exist.
 *
 * Every module below calls `defineCommand` when it loads, and the import order
 * here is the order Telegram's menu and `/help` list them in. Adding a command:
 *
 *   1. create `src/commands/<name>.ts` and export a module from
 *      `defineCommand({ command, operatorOnly?, chatAllowlist?, hidden?, availability?, handler })`
 *   2. add one import line here — in menu order — and re-export anything
 *      `src/bot.ts` or the tests need
 *   3. if the command is advertised, add its description to
 *      `COMMAND_DESCRIPTIONS` (both locales) in `src/i18n.ts` and its entry to
 *      `COMMAND_DETAILS` in `src/commands/help-detail.ts`
 *
 * `src/bot.ts` never needs editing: it registers whatever the registry holds.
 * `commandMenus()` derives the default public menu and the operator-chat menu
 * from these modules; declared authorization gates still run on every update.
 */

// Registration order = menu order. Keep this list in sync with the menu.
import "./help.js"; // registers /start and /help, in that order
import "./about.js";
import "./menu.js";
import "./status.js";
import "./events.js";
import "./activity.js";
import "./claim.js";
import "./closing.js";
import "./fees.js"; // operator-only: summarize fee events from retained window
import "./audit.js";
import "./contracts.js";
import "./filters.js";
import "./health.js";
import "./preview.js";
import "./categories.js";
import "./stats.js";
import "./pause.js";
import "./resume.js";
import "./follow.js";
import "./unfollow.js";
import "./follows.js";
import "./log-export.js"; // hidden: operator log export
import "./match-preview.js"; // hidden: operator subscription match count
import "./digest-preview.js"; // hidden: operator pending digest preview

import { COMMAND_DETAILS } from "./help-detail.js";
import {
  validateCommandConsistency,
  type CommandConsistencyOptions,
} from "./registry.js";

/**
 * Validate that the live command catalogue, Telegram menu descriptions
 * (`COMMAND_DESCRIPTIONS`), and `/help` detail entries (`COMMAND_DETAILS`) are
 * consistent. Throws {@link CommandConsistencyError} naming any missing or
 * mismatched command so an invalid deployment stops at startup.
 */
export function validateCommandCatalogue(options?: CommandConsistencyOptions): void {
  validateCommandConsistency({
    helpDetails: COMMAND_DETAILS,
    ...options,
  });
}

export {
  CommandConsistencyError,
  commandAvailabilityReport,
  commandMenus,
  commandMetadata,
  commandModule,
  defineCommand,
  findCommandConsistencyIssues,
  formatCommandAvailabilityReport,
  registeredCommands,
  validateCommandConsistency,
  visibleCommandMetadata,
  type CommandConsistencyIssue,
  type CommandConsistencyOptions,
  type CommandAvailabilityCheck,
  type CommandAvailabilityCheckResult,
  type CommandAvailabilityEntry,
  type CommandAvailabilityReport,
  type CommandDeps,
  type CommandHandler,
  type CommandMenu,
  type CommandMetadata,
  type CommandModule,
} from "./registry.js";
export {
  MAX_COMMAND_ARGUMENT_BYTES,
  TELEGRAM_OPTIONS,
  chatAllowed,
  checkCommandArgumentLength,
  commandArgument,
  commandArgumentAllowed,
  commandArgumentTooLongMessage,
  isChatAllowed,
  isCommandForAnotherBot,
  isOperator,
  operatorAllowed,
  replyMarkdown,
  type CommandArgumentCheck,
} from "./runtime.js";
export {
  CALLBACK_PAUSE_CANCEL,
  CALLBACK_PAUSE_CONFIRM,
  contractsKeyboard,
  operatorKeyboard,
  pauseConfirmKeyboard,
  statusKeyboard,
} from "./keyboards.js";
export { aboutMessage, aboutCommand } from "./about.js";
export { helpCommand, helpMessage, startCommand } from "./help.js";
export { auditCommand, renderAuditForTelegram } from "./audit.js";
export { claimCommand } from "./claim.js";
export { contractsCommand, contractsMessage } from "./contracts.js";
export { filtersCommand, filtersMessage } from "./filters.js";
export { healthCommand, healthMessage } from "./health.js";
export { menuCommand, menuKeyboard, menuMessage } from "./menu.js";
export { pauseCommand, pauseMessage, PAUSE_PROMPT } from "./pause.js";
export { previewCommand } from "./preview.js";
export {
  CategoryCounter,
  categoriesCommand,
  categoriesMessage,
  createCategoryCounter,
} from "./categories.js";
export {
  statsCommand,
  statsMessage,
  statsSnapshotFromDeps,
  type StatsSnapshot,
} from "./stats.js";
export { resumeCommand, resumeMessage } from "./resume.js";
export { lastEventMessage, statusCommand, statusMessage } from "./status.js";
export {
  EVENTS_PAGE_SIZE,
  EVENTS_USAGE_MESSAGE,
  MAX_EVENT_SUMMARY_CHARS,
  RecentEventStore,
  eventsCommand,
  eventsMessage,
  eventsPage,
  parseEventsPageArg,
  resolveRecentEvents,
  toCanonicalEventSummary,
  type CanonicalEventSummary,
} from "./events.js";
export {
  activityCommand,
  activityWindow,
  resolveActivityEvents,
  toActivityEvent,
} from "./activity.js";
export { logExportCommand } from "./log-export.js";
export {
  matchPreviewCommand,
  matchPreviewMessage,
  matchPreviewInvalidMessage,
  MATCH_PREVIEW_USAGE,
} from "./match-preview.js";
export {
  digestPreviewCommand,
  DIGEST_PREVIEW_UNAVAILABLE,
} from "./digest-preview.js";
export { feesCommand, feesMessage } from "./fees.js";
export { followCommand, followQuotaMessage } from "./follow.js";
export { unfollowCommand } from "./unfollow.js";
export { followsCommand } from "./follows.js";
