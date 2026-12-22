# Configuration and Operational Reference

This document outlines the expected behavior of the Mimir Telegram bot under long-running failure scenarios, operational safeguards, and how configuration drives these behaviors.

## Guiding Principles
- **Read-Only**: The bot strictly reads from the chain and writes to Telegram. It holds no signing keys and never signs or submits transactions. The blockchain is the sole source of truth.
- **Fail Fast on Boot**: Configuration is validated synchronously on startup. If environment variables are missing, malformed, or internally inconsistent, the bot crashes immediately with a detailed error listing all problems, preventing silent failures.
- **Resilience During Operation**: Once running, the bot gracefully handles transient errors from the Stellar RPC and Telegram APIs. It will retry without crashing the process.

## Environment Variables (`.env`)

The `.env.example` file contains the base configuration. The bot uses strict environment variable loading.

### Telegram Settings
- `BOT_TOKEN`: The API token for the Telegram bot. Required.
- `TELEGRAM_CHAT_ID`: The chat identifier where notifications are posted. Required. Accepts either an integer decimal string (positive or negative, arbitrarily large, e.g. `-1001234567890123456`), or a channel handle such as `@channelusername`. Fractional values (`-100.5`) and exponent notation (`-1e12`) are rejected at startup; identifiers are kept as strings and never converted through JavaScript numbers.
- `TELEGRAM_CHAT_ID`: The numeric ID or `@channelusername` where notifications are posted. Required.
- `TELEGRAM_WEBHOOK_URL`: Optional public webhook URL. Must use `https://` because Telegram's `setWebhook` refuses plain `http://`; an `http://` value, or one that is not a valid URL, fails startup with a collected configuration problem. Leave it unset to keep long-polling mode, which is unaffected.
- `TELEGRAM_DEFAULT_TOPIC_ID`: Optional positive integer forum topic (`message_thread_id`) used when a notification has no matching category override.
- `TELEGRAM_CATEGORY_TOPICS`: Optional per-category forum topic overrides (`category:topicId` comma-separated pairs or JSON `{ "category": topicId }`). Category overrides are resolved before `TELEGRAM_DEFAULT_TOPIC_ID`. Setting a category to `off`, `none`, `disabled`, `0`, or `null` explicitly disables topic routing for that category (omitting `message_thread_id` instead of falling back to `TELEGRAM_DEFAULT_TOPIC_ID`). Categories disabled by `NOTIFY_CATEGORIES` are still suppressed before delivery.
- `MIMIR_LOCALE`: Language for bot replies and notifications. Supported: `en` (default) and `es`; region tags such as `es-MX` resolve to the base language. Any other value fails fast at startup. See [Translator Guide](translating.md).
- `BROADCAST_CONFIRMATION_STORE_PATH`: Optional path to a JSON file where `/broadcast` confirmation identities (operator, chat, action, expiry, consumed state) are persisted. When set, confirmations that were already consumed or have expired are rejected after a process restart, so a replayed Confirm button cannot re-send a broadcast. Message bodies are never written to disk. Defaults to unset (in-memory only). Use a path on a persistent volume, e.g. `data/broadcast-confirmations.json`.
- **Slash-command argument limit**: All registered slash commands enforce a shared 256-byte UTF-8 argument limit (`MAX_COMMAND_ARGUMENT_BYTES`) before individual handlers run. Arguments exceeding the limit are rejected with a bounded reply and logged with byte counts only, never full user input.
- Per-route language preference (`TelegramRoute.locale`): Optional locale override on individual entries in `config.routes` (matched by destination `chatId`). Region tags such as `es-MX` resolve to the base language; omitted or unsupported route locales fall back deterministically to the global `config.locale` and then to `en`. Applies across MarkdownV2, plaintext, HTML, and inline keyboard renderers.

### Mimir Contract Settings
- `MARKET_CONTRACT_ID`: The Mimir market Soroban contract address. Required. Must be a valid `C...` strkey.
- `SQUAD_CONTRACT_ID`: The Mimir squad Soroban contract address. Required. Must be a valid `C...` strkey.

### Network Settings
- `STELLAR_RPC_URL`: The Soroban RPC endpoint used to poll for events. (e.g., `https://soroban-testnet.stellar.org`). Must be a valid `https` URL for non-loopback hosts, or `http` only for loopback hosts (`localhost`, `127.0.0.1`, `::1`), without embedded credentials (`user:pass@host`); invalid URLs fail fast before startup and report only the affected configuration key.
- `ALLOW_INSECURE_RPC`: Optional boolean (default `false`). Set to `true` only when polling a trusted private network over plain `http://` (for example a container-local mock service such as `http://mock-rpc:8000`). It permits plain-http non-loopback Stellar RPC URLs; public endpoints should always use `https`.
- `STELLAR_RPC_EGRESS_ALLOWLIST`: Optional comma-separated list of allowed RPC egress hosts, wildcards, or origins (e.g., `soroban-testnet.stellar.org,*.stellar.org`). When set, both initial RPC URLs and HTTP redirect destinations are validated against the allowlist, while credential-free loopback URLs (`127.0.0.1`, `localhost`, `::1`) remain permitted in `MIMIR_PROFILE=mock`.
- `STELLAR_HORIZON_URL`: Used for generating transaction links. Must be a valid `http(s)` URL without embedded credentials.
- `STELLAR_EXPLORER_BASE_URL`: Explorer origin for transaction links (default `https://stellar.expert/explorer`). Must be an `https:` URL the notification link policy can render (no userinfo, control characters, or oversized values); a non-loopback `http:` URL fails fast at startup. The `mock` profile also accepts loopback `http:` URLs. See [notification-links.md](notification-links.md).
- `MIMIR_APP_URL`: Optional Mimir web-app origin for the "Open in Mimir" notification button. Validated with the same rules as `STELLAR_EXPLORER_BASE_URL`; unset disables the button.
- `STELLAR_NETWORK_PASSPHRASE`: Must match the RPC network's passphrase.

### Poller Tuning & Safeguards
- `POLL_INTERVAL_MS`: How often to query the RPC for new events. Minimum is 5000ms. Testnet ledgers close roughly every 5 seconds.
- `CONSECUTIVE_FAILURE_EXIT_THRESHOLD`: Number of consecutive poll cycles in which every RPC target fails before the process flushes its cursor and exits with `EXIT_RPC_PERSISTENT` (code `3`). Defaults to `5`; must be a positive integer. Any successful target scan resets the count.
- `START_LOOKBACK_LEDGERS`: On a cold start (no cursor file), the number of recent ledgers to check for events. Defaults to 60. Limits unbounded backfilling.
- `CURSOR_FILE`: Path to a persistent JSON file where the bot stores its last-seen ledger cursor.
- `FOLLOW_FILE`: Optional path to the persistent JSON follow store. When set, `/follow`, `/unfollow`, `/follows`, and follow-store imports are serialized per path and persisted with asynchronous temp-file-then-rename writes so file I/O does not block the event loop.
- `ACKNOWLEDGE_CURSOR_REPLAY`: Explicitly allow starting the bot when a rollback to an older cursor backup is detected. Defaults to `false` (halts startup to prevent unintended duplicate notifications).
- `MAX_NOTIFICATIONS_PER_CYCLE`: Operational safeguard. The maximum number of notifications to dispatch in a single poll cycle. Defaults to 20. Prevents Telegram rate limiting if a massive burst of events occurs on-chain. Additional events are skipped (logged), but the cursor advances.

### Notification Filtering
- `NOTIFY_ENABLED`, `NOTIFY_MARKET`, `NOTIFY_SQUAD`: Coarse boolean kill switches for global or per-contract notifications (all default to `true`).
- `SILENT_EVENTS`: Comma-separated event names sent without sound. Defaults to deposits, withdrawals, and fee claims; unknown names fail configuration validation.
- `NOTIFY_CATEGORIES` (along with aliases `NOTIFICATION_CATEGORIES`, `NOTIFY_EVENT_CATEGORIES`, `EVENT_CATEGORIES`, and `CLAIM_CATEGORIES`): Optional allowlist restricting `mimir-market` `claim_created` notifications by category.
- For full details on defaults, evaluation precedence, and worked examples, see [Notification Filters](notification-filters.md).
- **Zero active routes**: When every configured route is disabled (`NOTIFY_ENABLED=false`, or both `NOTIFY_MARKET` and `NOTIFY_SQUAD` set to `false`), the notifier reports an explicit `no-active-routes` status instead of a healthy delivery status. No notification is ever reported as delivered in this state; each would-be event is counted as suppressed and logged at warn level with the reason `no active routes`.

### Routing Preview (Dry Run)
Routing previews report which Telegram destinations an event would be delivered to, without calling Telegram `sendMessage`. The preview uses the same decision path as live notification delivery, so it returns:
- **matched**: destinations that would receive the notification.
- **filtered**: destinations excluded by `NOTIFY_ENABLED`, `NOTIFY_MARKET`, `NOTIFY_SQUAD`, `NOTIFY_CATEGORIES` (and aliases), or other notification filters.
- **unavailable**: destinations that cannot currently receive messages (for example, a missing or unconfigured `TELEGRAM_CHAT_ID`).

Previews are read-only: they perform no Telegram API calls, do not advance the cursor, and do not write to `CURSOR_FILE`. A preview does not guarantee delivery; the live path remains the authority for what is actually sent.

### Resolution Latency Analysis
- **Conflicting terminal events**: The resolution-latency reducer (`src/stellar/resolution-latency.ts`) tracks terminal events per identity. If two or more terminal events for the same identity disagree on their resolution (for example, one reports `resolved` and another reports `cancelled`), the reducer does **not** silently keep the last event. It returns an explicit inconsistency result naming the identity and the conflicting resolutions, and no latency summary is produced for that identity.
- Identical repeated terminal events for the same identity are treated as duplicates and do not constitute a conflict.
- This is a read-only analytical behavior. It does not alter notification dispatch, the cursor, or any on-chain state.
### Operator Digest Preview
Operators can inspect the current pending digest window via `/digestpreview [grouped|flat]` (backed by `previewPendingDigest` in `src/notifications/digest-preview.ts` and the optional `digestWindow` dependency on `CommandDeps`).
- **Live builder, non-consuming**: renders pending events through `formatDigest` without draining or mutating the pending window (for example, `DeferredQueue.peek()`), so subsequent scheduled flushes still receive all pending events.
- **Operator authorization**: protected by the existing `OPERATOR_TELEGRAM_USER_ID` gate (`operatorOnly: true`, `hidden: true`). Non-operators and deployments without `OPERATOR_TELEGRAM_USER_ID` are silently ignored without reading the pending window.
- **Completeness & schedule**: preserves period completeness metadata (`rpc_gap`, `restart`) and displays the next scheduled digest timestamp when provided.

### Dead-Letter Queue Capacity Gauge
The dead-letter queue (DLQ) capacity gauge reports how full the failed-notification queue is, as a bounded value. It exposes only counts: `used` (current entries) and `max` (configured maximum entries). Message bodies, chat IDs and payload contents are never included.
- **Output**: `dead_letter_capacity_used` and `dead_letter_capacity_max` gauges, plus a derived `dead_letter_capacity_utilization` ratio in the range `0`–`1` (`used / max`, clamped to `1`).
- **Queue disabled**: When the dead-letter queue is disabled, `max` reports `0`, `used` reports `0`, and utilization reports `0`. The gauges are still registered so dashboards do not break; no entries are ever recorded and no alert should fire on them.
- **Zero-capacity guard**: If `max` is `0` while the queue is enabled, utilization is reported as `0` rather than dividing by zero.

### Digest Scheduling Preferences
Digest batching is configured per destination (chat or channel) so that non-critical notifications can be grouped and delivered on a schedule instead of immediately.
- `DIGEST_SCHEDULES`: Optional JSON object mapping a destination ID (numeric chat ID or `@channelusername`) to a digest interval in minutes, e.g. `{"-1001234567890":15,"@mimir_updates":60}`. Destinations not listed receive notifications immediately (the existing behavior).
- Each interval must be an integer between `5` and `1440` (inclusive). Values outside this range, non-integer values, or a malformed JSON object fail fast at startup with a configuration error listing the offending entry.
- Interval validation is applied per destination; a destination must be configured exactly once.
- **Critical notifications are never delayed.** Events that are classified as critical (for example, those affecting funded state or requiring immediate attention) are dispatched immediately to their destination regardless of any digest schedule. Only non-critical notifications are grouped into digests.
- Digest delivery is best-effort: the bot does not claim exactly-once delivery. If a digest flush fails, it is logged and retried on the next scheduled window.

### Shareable Archive Privacy Review
Shareable event archives (JSONL captures produced by the archive helpers) can be checked before they leave the operator's machine. The privacy review mode scans an archive file and produces a deterministic findings report. It is fully offline: it performs no network calls to Telegram, Stellar RPC, or Horizon, and it never modifies the archive.

- **Detected findings**:
  - `private_chat_id`: Telegram private chat identifiers (numeric IDs that are positive, i.e. user-scoped rather than group/channel IDs, and `@username`-style handles found under chat-identifying keys).
  - `secret_value`: secret-shaped values, such as Telegram bot tokens (`<digits>:<35 chars>`), `S...` Stellar secret seeds, and values under secret-named keys (`token`, `secret`, `password`, `api_key`, `private_key`, etc.).
- **Output**: findings are sorted by line number, then kind, then column, so repeated runs over the same input produce byte-identical reports. Each finding records the line, JSON path, kind, and a redacted preview; raw secret or chat values are never printed in the report.
- **Failure handling**: malformed JSONL lines are reported as `parse_error` findings rather than aborting the scan.
- **Usage**: run the review on an archive path before sharing it. A non-empty findings list means the archive should be scrubbed before distribution.

### Health Reporting
- `HEALTH_HOST` & `HEALTH_PORT`: Binds a local HTTP endpoint for health probes (e.g., Kubernetes liveness probes). `HEALTH_PORT` must be an integer `0`–`65535`; set it to `0` to disable. When unset, the server and the `dist/healthcheck.js` probe both fall back to `PORT` (if it is an integer `1`–`65535`), then `8787`. Partially numeric values such as `8080abc`, `12.5`, or `+80` are rejected.
- `HEALTH_STALE_MS`: Marks the health endpoint as degraded if no successful poll completes within this window (e.g., 90000ms).
- `HEALTH_AUTH_TOKEN`: Optional bearer token for all health/metrics routes. Authorization headers over 4096 UTF-8 bytes (including `Bearer `) are rejected with the same empty `401` as other malformed values.
- `HEALTH_SHUTDOWN_GRACE_MS`: Bounds how long operational HTTP servers (`/health`, `/metrics`) wait for active or stalled client connections during shutdown before force-closing sockets (defaults to `2000` ms; `0` force-closes immediately).

### Logging
- `LOG_LEVEL`: Minimum severity emitted (`info` by default).
- `LOG_FORMAT`: Console format (`text` by default, or `json` for one JSON object per line).
- `LOG_FILE`: Optional path for a local JSONL operational log. Unset by default; records are appended as redacted JSON lines regardless of `LOG_FORMAT`.
- `LOG_FILE_MAX_BYTES`: Rotation threshold in bytes (10 MiB by default; invalid values fall back to the default).
- `LOG_FILE_MAX_FILES`: Total local files retained, including the active file (5 by default, clamped to 1–50). `1` keeps only the active file.
- `HEALTH_AUTH_TOKEN`: Optional bearer token; all health-lister routes, including the Atom feed, require it when set. Required in practice when binding beyond loopback.

### Read-only Atom Feed
- `ATOM_FEED_ENABLED`: Enables `GET /atom` on the health listener. Defaults to `false`.
- `ATOM_FEED_MAX_ENTRIES`: Maximum decoded events retained in memory for the feed (default `50`, minimum `1`). Oldest entries are dropped first.
- `ATOM_FEED_SELF_URL`: Optional public https URL used as the feed's self link; unset derives a loopback http URL (used as `<id>` only).
- The feed is read-only, makes no exactly-once delivery claim, and never signs or submits chain transactions. See [HTTP endpoints](http-endpoints.md).

## Operational Behavior

### Startup Exit Codes
- `0` (`EXIT_OK`): clean shutdown after SIGTERM/SIGINT.
- `1` (`EXIT_ERROR`): fatal startup error other than Telegram authentication — bad configuration (`ConfigError`), instance lock held, RPC unreachable at boot, or an unexpected startup failure. Supervisors should alert before retrying.
- `2` (`EXIT_BAD_TOKEN`): Telegram rejected `BOT_TOKEN` at startup (HTTP 401 `Unauthorized`) during long-polling, `setWebhook`, or another Telegram startup call. Restarting will not help; replace the token.
- `3` (`EXIT_RPC_PERSISTENT`): persistent RPC failure threshold reached during polling; safe to restart automatically.

### RPC Failures and Rate Limits
- **Behavior**: If the Stellar RPC is unreachable, returns HTTP 5xx, or rate-limits the bot (HTTP 429), the polling cycle catches the error, logs a warning, and skips the cycle. The next cycle attempts the poll again from the same cursor.
- **Safeguard**: After `CONSECUTIVE_FAILURE_EXIT_THRESHOLD` fully failed cycles (default `5`), the process flushes the cursor, shuts down, and exits with `EXIT_RPC_PERSISTENT` (code `3`) so a supervisor can restart it with a fresh RPC connection. A successful scan resets the failure count. Before the threshold, the health endpoint reports degraded if the failure duration exceeds `HEALTH_STALE_MS`.

### Telegram Failures and Rate Limits
- **Behavior**: If Telegram's API is unreachable or rate-limits the bot (HTTP 429), the `grammy` framework handles standard retry-after backoffs. If the dispatch completely fails, the bot logs the failure.
- **Safeguard**: `MAX_NOTIFICATIONS_PER_CYCLE` prevents internal bursts from hitting Telegram's strict anti-spam rate limits.
- **Delivery semantics**: Notification delivery is at-least-once in the presence of failures and is **not** exactly-once. Do not rely on delivery receipts as proof of a chain event having been announced.

### Broadcast Confirmations
- **Behavior**: `/broadcast` confirmations are bound to the issuing operator, the chat in which they were issued, and the action (confirm or cancel). Each identity is consumed on first use.
- **Pending List & Explicit Cancellation**: Operators in private chat can inspect their active pending confirmations with `/broadcast list` (or `/confirmations`) and explicitly cancel an action by ID (`/broadcast cancel <id>`, `/confirmations cancel <id>`, `/confirmations cancel all`, or via the inline cancel button). The pending confirmation store and listing are bounded to `MAX_PENDING_CONFIRMATIONS` (20 entries, oldest evicted at capacity). Listings show only the current operator's unexpired actions with remaining time and expiry timestamp, and report only destination counts so target chat IDs or other operators' actions are never exposed.
- **Restarts**: When `BROADCAST_CONFIRMATION_STORE_PATH` is set, identities survive restarts. Replayed or expired confirmations are rejected after a restart. Without it, pending confirmations are lost on restart and are rejected as unknown.
- **Expired Callbacks & Recovery Hints**: When an operator interacts with an expired broadcast confirmation or cancellation callback, the callback query is acknowledged exactly once with a localized alert dialog (`ctx.answerCallbackQuery`) and the prompt message is updated with a localized recovery hint directing the authorized operator to recreate the action via `/broadcast`.

### Pause Confirmations
- **Behavior**: Operator `/pause` commands require inline confirmation. The callback verifies operator authorization and enforces a TTL (`PAUSE_CONFIRM_TTL_MS`, 5 minutes).
- **Expired Callbacks & Recovery Hints**: If the pause confirmation prompt expires before the operator confirms, the callback is acknowledged exactly once with a localized alert dialog and the prompt message is updated with a recovery hint directing the operator to run `/pause` again. Failed message edits (such as deleted prompt messages) do not trigger duplicate callback acknowledgments.

### Cursor Management and Restarts
- **Behavior**: The cursor (the last ingested event's ledger sequence and ID) is persisted to `CURSOR_FILE` after events are dispatched along with a monotonic `recoveryGeneration`.
- **Cold Start (No Cursor)**: The bot calculates a start ledger using the current network ledger minus `START_LOOKBACK_LEDGERS`. This prevents it from attempting to fetch all historical events.
- **Warm Start (Existing Cursor)**: The bot reads `CURSOR_FILE`. It validates the format and compares its recovery generation and target positions against backup metadata (`${CURSOR_FILE}.backup-meta.json` or `${CURSOR_FILE}.bak`). If an unacknowledged rollback to an older cursor backup is detected, startup aborts with `CursorRollbackError` unless `ACKNOWLEDGE_CURSOR_REPLAY=true` or replay was acknowledged during restore.
- **Corrupt Cursor**: If the cursor file is missing, empty, or structurally invalid, it's treated as a Cold Start. If it contains data but is stale (far behind the network tip), the RPC's retention window might clip the query. The poller automatically resets to the lookback window if the cursor is too old.

### Malformed On-Chain Events
- **Behavior**: If a parsed event matches the watched topics but has a payload that doesn't match expected XDR/contract semantics, the decoding step will safely catch the discrepancy.
- **Safeguard**: The event is skipped (with a debug log) and the cursor continues to advance. The bot does not crash and does not log raw, unbounded payloads to prevent log stuffing.

### Logs
- Operational outputs are structured and actionable.
- **Redaction**: Bot tokens and private payloads are never logged.
- **Optional file sink**: `LOG_FILE` writes size-rotated JSONL with bounded retention. Writes are serialized with rotation, and disk failures are reported distinctly on stderr without stopping the poller.

## Deployment & Rollback

### Assumptions
- Node.js version 20+.
- `CURSOR_FILE` exists on a persistent volume. If the deployment is ephemeral and restarts frequently, mounting a volume for `data/cursor.json` ensures the bot doesn't spam recent events on every restart.
- If `/broadcast` confirmations must survive restarts, `BROADCAST_CONFIRMATION_STORE_PATH` must also point at a persistent volume.

### Rollback
- Since the bot is read-only, rolling back to an older version requires no on-chain coordination or state migrations.
- **Cursor Compatibility**: If a rollback happens, ensure the older version is compatible with the format in `CURSOR_FILE` (a JSON object with `ledger` and `id`). If incompatible, clear the cursor file for a cold start lookback.
- **Broadcast Store Compatibility**: The confirmation file is versioned (`version: 1`). Rolling back to a version without this feature simply ignores the file; in-flight confirmations are then lost, which fails closed.
