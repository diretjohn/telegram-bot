# Changelog

**Internal import migration:** The `src/stellar/archive-coverage.ts` and `src/utils/markdown.ts` shims were removed. Import archive directory adapters from `src/stellar/archive.ts`, scan coverage and report helpers from `src/stellar/scan-jsonl.ts`, and `escapeMd` from `src/notifications/format.ts`.

All notable changes to this project are documented here.

## [Unreleased]

### Fixed

**Durable state writes across power loss** (#1322)

- The cursor, counters, cursor backup metadata and message-index writers now
  fsync the temp file before the rename and fsync the directory after it
  (`writeFileDurable` in `src/utils/durable-write.ts`), so a power loss can no
  longer leave an empty or truncated state file behind a committed rename.
  Directory fsync is best-effort on platforms that do not support it (Windows,
  some network file systems). File formats and temp-file names are unchanged;
  see `docs/state-files.md`. Covered by `tests/durable-write.test.mjs`.

### Added

**Bounded closing-soon and leaderboard messages**

- `closingSoonMessages(markets, nowMs, options?)` and `leaderboardMessages(rows, options?)`
  return Telegram-bounded MarkdownV2 pages (each at most 4096 characters). Pages hold whole
  rows only, so no MarkdownV2 escape or entity is cut in half; every page of a multi-page
  list repeats the title with `(page/total)`, and leaderboard ranks keep counting across pages.
  `options.maxLength` sets the page budget; `options.maxRows` caps the list with an
  `…and N more` line. A list that fits comes back as one page identical to the existing
  singular builder. Built on the new `formatMarkdownListPages()` in
  `src/notifications/format.ts`, which uses `splitTelegramMessage()`. Covered by
  `tests/list-pages.test.mjs`.

**`/closing [horizon]` command** (#1291)

- Lists open squad markets whose deadline falls within the horizon, soonest
  first, using the injected clock (`deps.now`). The horizon is `<n>m`, `<n>h`
  or `<n>d` (a bare number means hours), from `1m` to `7d`, default `24h`;
  anything else replies with a usage message. At most 20 markets are listed,
  then a count of the rest.
- The retained event window (`RecentEventStore`) now also keeps squad
  `market_created` / `resolved` events, exposed as
  `poller.recentSquadEvents()` and `CommandDeps.recentSquadEvents`.
  `closingSoonMessage()` takes an optional `{ horizonLabel }`; without it the
  output is unchanged. Covered by `tests/closing-command.test.mjs`.

**Scan diff JSON output** (#1315)

- `npm run scan-diff -- <before.json> <after.json> --json` prints a versioned
  `{ schemaVersion, before, after, diffs }` document instead of the text
  report, described by `docs/schemas/scan-diff.schema.json`. Big integers are
  decimal strings, an absent `before`/`after` key means the field did not
  exist in that report and `null` means it was null. Text output and exit codes
  are unchanged; `formatDiffsJson()` and `SCAN_DIFF_SCHEMA_VERSION` are
  exported from `src/scan-diff-cli.ts`. Covered by
  `tests/scan-diff-cli.test.mjs`.

**Root config reference check** (#1348)

- `npm run check:config-refs` (`scripts/check-config-references.mjs`) reads the
  Git index and fails when a tracked root-level config file is not named by any
  other tracked non-markdown file, which is the class of bug that let the stray
  `postcss.configs.mjs` (a Tailwind PostCSS config for a plugin this repository
  never installed) live at the root unread. Convention-loaded files are exempt
  through the commented `CONVENTION_REFERENCED_CONFIG_FILES` map, so each
  exemption is a reviewed line rather than a silent allowlist entry. Wired into
  CI's `scan-secrets` job, covered by `tests/config-references.test.mjs` and
  documented in `CONTRIBUTING.md` and `docs/npm-scripts.md`.
- Removed the dead `postcss.configs.mjs` entry from
  `scripts/root-files-allowlist.mjs`; the file itself was already deleted, so
  the allowlist kept naming a config that no longer exists.

**Archive coverage comparison**

- `compareLedgerCoverage(first, second, options?)` in
  `src/stellar/scan-jsonl.ts`
  compares two ledger captures and reports missing and overlapping ledger spans
  with stable per-side event counts, per-ledger count drift and spans present
  only in the second capture.
- `options.range` declares an intentionally retained/filtered ledger range;
  `options.expectedRange` declares the acquisition scope. Missing ledgers
  outside those bounds are reported as intentional filtering (`expected: true`,
  `filtered`), while ledgers absent inside them are incomplete acquisition
  (`incomplete`) and fail the comparison.
- `compareArchiveCoverage()`, `compareArchiveDirCoverage()` and
  `compareScanJsonlCoverage()` accept archive directories, canonical scan JSONL,
  raw archive JSONL or JSON event arrays as inputs;
  `formatArchiveCoverageReport()` (`renderArchiveCoverageReport()`,
  `formatCoverageReport()`, `renderCoverageReport()`) renders a deterministic
  text report. Existing archive, compaction and JSONL behavior is unchanged.
  Documented in `docs/component-architecture.md`; covered by
  `tests/archive-coverage.test.mjs`.

**Compaction aggregate reconciliation** (#911)

- `reconcileCompaction(before, after, options?)` in `src/stellar/compaction-reconciliation.ts`
  compares volume and latency aggregates before and after archive compaction and
  reports range loss separately from arithmetic mismatch;
  `renderReconciliationReport()` renders the deterministic text report. See
  `docs/analytics-export.md`.

**Filter explanation tree**

- `explainFilterRule(rule, event, options?)` in `src/notifications/filter-expr.ts`
  returns a deterministic tree mirroring the filter expression AST (`rule`,
  `event-name`, `and`/`or`, `comparison`, and an optional `threshold` node), with
  each node's `matched`, `outcome` and a short reason. Short-circuited branches are
  reported as `not-evaluated`; the root always agrees with `evaluateFilterRule` /
  `evaluateFilterDryRun`, whose behavior is unchanged.
- Reasons never include payload values, and string literals from the rule are shown
  as `<redacted>`, so addresses, route identities and message text stay out of the
  output. The tree is bounded by node count, depth and reason length
  (`MAX_EXPLANATION_NODES`, `MAX_EXPLANATION_DEPTH`,
  `MAX_EXPLANATION_REASON_LENGTH`); `renderFilterExplanation` renders it as text.
- Documented in `docs/notification-filters.md` §5; covered by
  `tests/filter-explanation.test.mjs`.

**Read-only cursor consistency check against scan archives**

- `npm run cursor -- check --archive PATH` compares the persisted cursor
  (`CURSOR_FILE`) with an event archive directory or a `scan --jsonl` export
  and reports target-identity mismatches (untracked targets, mixed or
  unexpected contract ids), observed ledger-range gaps and contradictions
  (archive ends before the cursor's last event, archived events past the
  cursor's position, processed event ids missing from the archived span,
  recorded floor-rewind gaps), and archive self-contradictions (event-id vs
  ledger, conflicting/exact duplicates, out-of-order records). `--json` prints
  the report as JSON; `--market-contract` / `--squad-contract` (or
  `MARKET_CONTRACT_ID` / `SQUAD_CONTRACT_ID`) set the expected contract ids.
- Strictly read-only: it takes no instance lock and never advances, rewinds or
  writes a cursor or the archive. Exits `0` when no error finding is reported
  (warnings allowed) and `1` otherwise. The pure report builder lives in
  `src/cursor-consistency.ts`; `tests/cursor-consistency.test.mjs` covers it.

**Selectable bot language**

- `src/i18n.ts` now ships a message catalog per locale behind
  `messagesFor(locale)`, with `en` as the base and fallback catalog and `es`
  shipped. The named English exports (`HELP_TITLE`, `NOTIFICATION_MD`, ...) stay
  the reference strings, so existing imports and tests keep working.
- `MIMIR_LOCALE` selects the language at startup (`en` default, `es` shipped).
  Case and a region suffix (`es-MX`, `es_419`) are accepted; an unsupported
  value fails config validation with the supported list. The choice is carried
  on the config as `config.locale` and reported by `configProvenance()`.
- Notifications, the inline keyboard labels, `/help`, the Telegram command menu
  and pause/resume replies now render from the catalog selected by
  `config.locale`, so switching languages does not require rebuilding the call
  sites.
- `docs/translating.md` documents choosing and adding a language;
  `tests/i18n-locale.test.mjs` covers selection and config validation, and the
  MarkdownV2 linter now validates every shipped locale.

**Per-cycle activity baseline**

- The poller now keeps a bounded rolling window of events observed per complete poll
  cycle (`src/activity-baseline.ts`). Each cycle is compared with the mean and sample
  standard deviation of the cycles before it and classified as `normal`, `spike`
  (z ≥ 3) or `drop` (z ≤ −3); until ten cycles exist it reports `warming-up`. Partial
  cycles — one target in backoff or failed — are not recorded, so an RPC problem is not
  mistaken for a quiet chain.
- Anomalies are logged once as a bounded `[poller] activity spike|drop: …` line and
  counted in `mimir_bot_activity_anomalies_total`.
- `GET /health` exposes the full snapshot at `poller.activity` (window size, samples,
  last value, baseline mean and standard deviation, z-score, classification and anomaly
  count). Both metrics endpoints expose the last cycle's events, the baseline mean, the
  z-score and the anomaly count (`mimir_bot_*` and `mimir_telegram_activity_*`).
- The health-report JSON schema is updated with the new closed `activity` object.

**Malformed-event robustness**

- `clip()` is now applied to the `category` field in `claim_created` notifications (bounded
  to 80 characters). `question` in `market_created` and `summary` in `claim_resolved` were
  already clipped at 200 characters. This prevents a crafted or unexpectedly long contract
  string from producing an oversized Telegram message or an unbounded log line.
- `clip()` is now exported from `src/notifications/format.ts` so it can be used from tests
  and shared utilities without re-implementing the cap logic.
- The event name and decode-error reason logged when skipping an `unknown` event are now
  bounded (80 and 120 characters respectively) to prevent unbounded remote payloads reaching
  log output.

**Stale cursor detection**

- The poller now warns when a persisted cursor points to a ledger that is more than 12 096
  ledgers (~10 % of the Testnet retention window) behind the RPC's current `oldestLedger`.
  Events in the gap will never be delivered; the warning names the cursor file path and
  explains how to recover (`delete the cursor file to cold-start`).
- The threshold constant `STALE_CURSOR_LEDGER_LAG` is documented inline.

**Configurable inter-send delay**

- New env var `INTER_SEND_DELAY_MS` (default `1500`) controls the pause between successive
  Telegram sends in one poll cycle. The previous hardcoded `1500 ms` constant is now a
  validated config field (`interSendDelayMs` on `BotConfig`), documented in `.env.example`,
  and accessible to tests without any fixed delay (`interSendDelayMs: 0`).

**Rate-cap logging**

- When `MAX_NOTIFICATIONS_PER_CYCLE` is reached the poller now emits a single
  `console.warn` for the entire cycle (not one per dropped event) that names the cap,
  explains what to do, and confirms that the cursor still advances.

**Consecutive-failure circuit-breaker logging**

- When the poller completes a cycle where every contract scan failed, it increments
  `consecutiveFailures` (this existed before). It now also emits a structured `console.warn`
  the first time the count crosses each threshold (5, 10, 25, 50, 100). The warning names
  the RPC URL, the last error (bounded to 200 characters), and confirms the cursor is intact.

**Cursor file version guard**

- `loadCursors()` now explicitly checks `parsed.version`. If the field is absent or is not
  `1`, the poller cold-starts and logs an actionable warning rather than silently proceeding
  with an unknown file layout. This protects against reading a cursor file written by a
  future release after a downgrade.

**Scanner CLI improvements**

- `--contract <market|squad>` flag added: scans only the named contract instead of both.
  Passing an unrecognised value exits immediately with a clear error message.
- `--help` / `-h` flag added: prints the full usage block and exits without making any
  network calls.
- `--pages` and `--show` flags now validate their arguments (must be integers within a
  stated range) and exit with an error rather than silently using `NaN`.
- `--show` is capped at 200 decoded events per contract (`SCAN_SHOW_MAX`).

**Log safety**

- The bot token, private keys, and payment proofs are never logged. No log path in the
  poller, bot, or config loader references `config.botToken`.
- Remote string payloads (`eventName`, decode reasons, error messages) that reach log lines
  are passed through `clip()` with explicit bounds before logging.
- `errMessage()` in `poller.ts` always returns a plain string, so stack traces from the RPC
  or grammy are bounded by JavaScript's own `Error.message` field rather than re-serialised
  response bodies.

### Changed

- `closingSoonMessage()` / `leaderboardMessage()` now flatten line breaks inside a market
  question or challenger address to a space, so an untrusted value cannot split its row or fake
  extra rows. Output for single-line values is unchanged.
- `src/notifications/format.ts`: removed duplicated `FormatDigestPagesOptions`, `DigestEntry`
  and `formatDigestPages` declarations and an orphaned completeness-based `digestHeader` that
  shadowed the paged one, added the missing `DigestPeriodCompleteness` type import, and defined
  the `utf16Length` helper `splitTelegramMessage()` called but nothing declared. Without these the
  module did not compile or load. Completeness labels in `formatDigest` headers are not wired up
  on this baseline (see `tests/digest-grouping.test.mjs`); that is left for a separate fix.
- `clip()` in `src/notifications/format.ts` is now `export`ed (was a module-private
  function). No callers outside the module existed before; making it exported enables direct
  testing without duplication.
- The standalone `events.ts` CLI `flag()` helper is joined by `flagBool()` and `flagInt()`
  to support the new validated flags.
- `SEND_SPACING_MS` in `poller.ts` (previously a module-level constant) is replaced by
  `config.interSendDelayMs` so the value is configurable without a code change.
- `sanitizeShareLink()` in `src/notifications/app-links.ts` now matches private
  query keys case-insensitively, so `Invite`, `TOKEN`, `Signature` and other case
  variants are dropped (and the fragment with them) like their lowercase forms.
  Previously they passed through unchanged. Every other key is still kept
  verbatim with its original spelling; the redundant public/neutral key sets are
  removed so the keep rule ("not private → kept") is explicit. Covered by
  `tests/app-links.test.mjs`.
- `highlightLevel()` in `src/notifications/highlights.ts` now rejects highlight
  thresholds where `huge` is below `large` (after defaults are applied) with
  `InvalidHighlightThresholdsError`, instead of silently swapping their
  precedence. The new `validateHighlightThresholds()` runs the same check. A
  threshold `<= 0` still turns that level off, equal thresholds still classify
  as `huge`, and defaults are unchanged. For affected stake/deposit events,
  `formatEvent()` (MarkdownV2) renders its existing fallback message and
  `formatPlainTextEvent()` its minimal line, as they do for an invalid marker;
  the HTML formatter does not use highlights and is unaffected. Covered by
  `tests/highlights.test.mjs`.
- The production Docker image (`runner` stage) now starts with
  `CMD ["node", "dist/index.js"]` instead of `CMD ["npm", "start"]`, so node is
  PID 1 and `SIGTERM` from `docker stop` or an orchestrator reaches the graceful
  shutdown drain directly. Same entry point as `npm start`; no configuration
  change. The README "Graceful shutdown" section documents the drain and grace
  period under this entrypoint. Covered by `tests/dockerfile-cmd.test.mjs`.

### Tests

- **`tests/format.test.mjs`** — extended with 7 new cases:
  - `clip()` at exactly the boundary, over the boundary, empty string, and whitespace-only
    input.
  - Category bounded in `claim_created` notification.
  - Question bounded in `market_created` notification.
  - Summary bounded in `claim_resolved` notification.
- **`tests/config.test.mjs`** — new file, 22 cases:
  - `BOT_TOKEN`, `TELEGRAM_CHAT_ID`, `MARKET_CONTRACT_ID` required-field validation.
  - Multi-problem collection in one `ConfigError`.
  - `INTER_SEND_DELAY_MS`: default, `0`, custom value, non-integer, negative.
  - `MAX_NOTIFICATIONS_PER_CYCLE`: default, minimum (1), below minimum (0).
  - `POLL_INTERVAL_MS`: below 5000 rejected, exactly 5000 accepted.
  - Chat ID: numeric negative, `@channelusername`, invalid format.
  - `networkLabel`: testnet, public, custom.
  - `loadStellarConfig` works without Telegram credentials.
  - `ConfigError` message content and `problems` array.
- **`tests/poller.test.mjs`** — new file, 10 cases:
  - Version guard: no version field → cold-start + warning; version 99 → cold-start + warning;
    version 1 → no version warning.
  - Rate-cap warning text contains the cap value.
  - `interSendDelayMs` config field is present and typed correctly.
  - Circuit breaker: `consecutiveFailures` increments after all scans fail.
  - Stale cursor: warning emitted when lag exceeds threshold; no warning when within range.
  - Log safety: bot token does not appear in any log output during poller construction.

### CI

- `.github/workflows/ci.yml` now runs `npm test` (which includes `tsc` + all three test
  files) rather than running `npm run typecheck` and `npm run build` separately. The
  previous two-step job is replaced by a single `Build and test` step.

---

## Failure modes, cursor safety, and deployment impact

### Failure modes

| Failure | What happens | Recovery |
|---|---|---|
| RPC call fails | That contract's scan is skipped for one cycle; cursor is left untouched | Auto-resumes next cycle |
| RPC retention gap (stale cursor) | Warning logged; events in the gap are not posted | Delete cursor file; bot cold-starts from the current tip |
| Telegram send fails | One message is dropped; cursor still advances | None — notifications are lossy by design |
| Cursor file missing | Cold-start `START_LOOKBACK_LEDGERS` behind the tip | Normal operation |
| Cursor file unreadable or corrupt | Cold-start; warning logged | Normal operation |
| Cursor file has unknown version | Cold-start; warning logged with recovery instructions | Normal operation |
| All contracts fail for N consecutive cycles | Structured warning at thresholds 5, 10, 25, 50, 100 | Check RPC and Telegram connectivity |
| `MAX_NOTIFICATIONS_PER_CYCLE` reached | Remaining events in the cycle skipped; one warning logged; cursor advances | Raise the cap or wait for the backlog to drain |

### Cursor safety

The cursor file is written with a write-then-rename pattern (`.tmp` → final), so a crash
mid-write cannot produce a truncated file that replays the entire retained history.

The file includes a `version: 1` field. Future schema changes will use a different version
number; the poller will cold-start rather than silently misread an unknown layout.

On an ephemeral filesystem (e.g. a container without a persistent volume), every restart is a
cold start. Mount `data/` (or the path in `CURSOR_FILE`) on a persistent volume to preserve
the resume position across restarts.

### Deployment impact of this change

- **New env var `INTER_SEND_DELAY_MS`** — optional, default `1500`. Existing deployments are
  unaffected; the default matches the previous hardcoded constant.
- **No change to the cursor file format** — existing `data/cursor.json` files with
  `"version": 1` load without modification.
- **CI now runs the test suite** — `npm test` replaces the previous typecheck-only CI job.
  The build output is still produced as part of `npm test`.
