/**
 * Process exit-code taxonomy.
 *
 * Every call to `process.exit()` in this codebase uses one of these constants
 * so that a supervisor (systemd, Docker restart policy, fly.io, etc.) can act
 * on the *reason* rather than just "non-zero".
 *
 * ┌──────┬─────────────────────┬────────────────────────────────────────────┐
 * │ Code │ Constant            │ Meaning                                    │
 * ├──────┼─────────────────────┼────────────────────────────────────────────┤
 * │  0   │ EXIT_OK             │ Clean shutdown (SIGTERM / SIGINT / SIGHUP  │
 * │      │                     │ reload-before-exec). Supervisor should     │
 * │      │                     │ restart only if configured for "always".   │
 * ├──────┼─────────────────────┼────────────────────────────────────────────┤
 * │  1   │ EXIT_ERROR          │ Fatal startup error: bad config            │
 * │      │                     │ (ConfigError), RPC unreachable at boot, or │
 * │      │                     │ an uncaught exception that escapes the     │
 * │      │                     │ poll loop. Restarting without fixing the   │
 * │      │                     │ cause will loop forever — alert.           │
 * ├──────┼─────────────────────┼────────────────────────────────────────────┤
 * │  2   │ EXIT_BAD_TOKEN      │ Telegram authentication failure: the       │
 * │      │                     │ BOT_TOKEN was rejected by the Telegram     │
 * │      │                     │ API. Restarting will not help; the token   │
 * │      │                     │ must be replaced before restart.           │
 * ├──────┼─────────────────────┼────────────────────────────────────────────┤
 * │  4   │ EXIT_USAGE          │ CLI usage error: bad flags, arguments, or  │
 * │      │                     │ subcommands (including mock-run, mock-rpc, │
 * │      │                     │ cursor-cli, doctor-cli, config-cli, and    │
 * │      │                     │ seedCursor). Restarting will not help; fix │
 * │      │                     │ the invocation.                            │
 * ├──────┼─────────────────────┼────────────────────────────────────────────┤
 * │  3   │ EXIT_RPC_PERSISTENT │ Persistent Stellar RPC failure: the        │
 * │      │                     │ consecutive-failure counter reached        │
 * │      │                     │ CONSECUTIVE_FAILURE_EXIT_THRESHOLD. The    │
 * │      │                     │ process exits deliberately so the          │
 * │      │                     │ supervisor can restart it with a clean     │
 * │      │                     │ slate (fresh RPC connection, reset         │
 * │      │                     │ backoff). The cursor is safe.              │
 * ├──────┼─────────────────────┼────────────────────────────────────────────┤
 * │ 130  │ EXIT_SIGINT_FORCED  │ Second SIGINT during drain: forced exit    │
 * │      │                     │ before graceful teardown completes. Treat │
 * │      │                     │ as an operator-requested stop, not a crash. │
 * ├──────┼─────────────────────┼────────────────────────────────────────────┤
 * │ 143  │ EXIT_SIGTERM_FORCED │ Second SIGTERM during drain: forced exit   │
 * │      │                     │ before graceful teardown completes. Treat │
 * │      │                     │ as an operator-requested stop, not a crash. │
 * └──────┴─────────────────────┴────────────────────────────────────────────┘
 *
 * Exit code 3 is the only application failure expected to be retried
 * automatically. Codes 1 and 2 should trigger an alert before any retry.
 * Codes 130 and 143 follow the POSIX 128+signal convention and mean an
 * operator interrupted an in-progress drain a second time. Supervisors should
 * classify them as intentional stops (no crash alert or failure loop); restart
 * only when their explicit policy says to restart after operator stops.
 *
 * Node reserves codes 5–12 for its own fatal errors (V8 OOM, etc.).
 *
 * Every constant above must have a call site — passed to `process.exit()`
 * or returned by a CLI — or an explicit reserved entry with a reason in
 * `tests/exit-codes.test.mjs`, which enforces this. EXIT_BAD_TOKEN (2),
 * EXIT_RPC_PERSISTENT (3), and EXIT_USAGE (4) are currently reserved:
 * documented ahead of their wiring so the numbering stays stable for
 * supervisors, but not yet emitted by any code path. Remove a reserved
 * entry in the same change that wires its call site.
 */

export const EXIT_OK = 0;
export const EXIT_ERROR = 1;
export const EXIT_BAD_TOKEN = 2;
export const EXIT_RPC_PERSISTENT = 3;
export const EXIT_USAGE = 4;

/**
 * True when a Telegram startup failure is an authentication rejection
 * (HTTP 401 / Unauthorized), meaning the configured `BOT_TOKEN` itself is
 * invalid or revoked.
 *
 * grammY surfaces Bot API failures as `GrammyError` with numeric `error_code`
 * and `description` straight from Telegram. Some wrappers/proxies surface only
 * an HTTP status or the legacy `"401: Unauthorized"` message, so those shapes
 * are accepted too. Any explicit non-401 status wins over message text, and
 * unrelated errors (403 Forbidden, 409 Conflict, 429 rate limit, network
 * failures) are never classified as token rejections.
 */
export function isTelegramAuthenticationError(err: unknown): boolean {
  if (typeof err === "string") return isUnauthorizedText(err);
  if (!err || typeof err !== "object") return false;

  const record = err as {
    error_code?: unknown;
    status?: unknown;
    statusCode?: unknown;
    code?: unknown;
    description?: unknown;
    message?: unknown;
  };
  const codes = [record.error_code, record.status, record.statusCode, record.code];
  if (codes.some((value) => value === 401 || value === "401")) return true;

  // An explicit non-401 numeric status is authoritative even if the text
  // happens to mention "Unauthorized".
  const hasNumericStatus = codes.some(
    (value) =>
      typeof value === "number" ||
      (typeof value === "string" && /^\d+$/.test(value)),
  );
  if (hasNumericStatus) return false;

  const text = [record.description, record.message]
    .filter((part): part is string => typeof part === "string" && part !== "")
    .join(" ");
  return isUnauthorizedText(text);
}

function isUnauthorizedText(text: string): boolean {
  const trimmed = text.trim();
  if (/^unauthorized$/i.test(trimmed)) return true;
  return /\b401\b/.test(trimmed) && /\bunauthorized\b/i.test(trimmed);
}

/**
 * Exit code for a Telegram failure during startup: `EXIT_BAD_TOKEN` (2) when
 * Telegram rejected the bot token, `EXIT_ERROR` (1) for every other failure.
 */
export function telegramStartExitCode(err: unknown): typeof EXIT_BAD_TOKEN | typeof EXIT_ERROR {
  return isTelegramAuthenticationError(err) ? EXIT_BAD_TOKEN : EXIT_ERROR;
}

export const EXIT_SIGINT_FORCED = 130;
export const EXIT_SIGTERM_FORCED = 143;

/** POSIX-style exit status for the second signal received during shutdown. */
export function forcedSignalExitCode(signal: "SIGINT" | "SIGTERM"): number {
  if (signal === "SIGINT") return EXIT_SIGINT_FORCED;
  if (signal === "SIGTERM") return EXIT_SIGTERM_FORCED;
  throw new Error(`Unsupported forced-shutdown signal: ${signal}`);
}
