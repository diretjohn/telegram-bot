# On-Disk State Files

Operational reference describing all on-disk state files maintained by the Mimir Telegram notifier, their environment variables, default paths, writer modules, write patterns, and recovery behaviors.

## State Files Reference Table

| File | Environment Variable | Default Path (Relative / Resolved) | Writer Module | Write Pattern | Behavior if Deleted | Behavior if Corrupt |
| :--- | :--- | :--- | :--- | :--- | :--- | :--- |
| **Cursor File** | `CURSOR_FILE` | `./data/cursor.json` | `src/poller.ts` | Durable atomic (write `${CURSOR_FILE}.tmp`, fsync it, rename, fsync directory) | Treated as cold start: poller starts scanning `START_LOOKBACK_LEDGERS` (default 60) behind chain tip. A fresh cursor file is written on the next successful cycle. | Quarantined to `${CURSOR_FILE}.corrupt.<timestamp>` to preserve forensics, then treated as cold start (`START_LOOKBACK_LEDGERS` behind tip). |
| **Cursor Backup Copy** | None (derived from cursor file) | `./data/cursor.json.bak` | `src/poller.ts` | Direct copy (`copyFile` from committed primary cursor file after each write) | Harmless during runtime. Available as a manual recovery fallback if the primary cursor is lost or quarantined. | Non-fatal during runtime. Ignored by poller startup (poller loads primary `CURSOR_FILE`). Operators should replace or delete the bad backup. |
| **Cursor Backup Metadata** | None (derived from cursor file) | `./data/cursor.json.backup-meta.json` | `src/poller.ts`, `src/cursor-cli.ts` | Durable atomic write-then-rename (fsync temp file, rename, fsync directory) | Non-fatal. Poller falls back to reading `.bak` copy for rollback detection if present. | Non-fatal. Unreadable metadata is logged and skipped without halting startup. |
| **Cursor Quarantine Copy** | None (derived from cursor file) | `./data/cursor.json.corrupt.<timestamp>` | `src/poller.ts` | Atomic rename of the live corrupt cursor file | Safe to delete once post-incident forensics and diagnosis are complete. Not loaded by runtime. | N/A (forensic artifact preserved for investigation; runtime ignores quarantine files). |
| **Dead-Letter Queue File** | `DEAD_LETTER_FILE` | `./data/dead-letter.json` | `src/deadLetter.ts` | Atomic (write temporary file `${DEAD_LETTER_FILE}.tmp` then rename) | Treated as empty queue on boot. If deleted while running, re-created on the next failed send enqueue or persist. Unsent parked messages previously queued are lost unless recovered from backups. | Logged with a warning (`[dead-letter] unreadable queue... starting empty`). Queue initializes empty in memory; subsequent persists overwrite with valid state. |
| **Audit Trail File** | `AUDIT_FILE` | `./data/audit.jsonl` | `src/audit.ts` | Append (`appendFile` with JSON line per entry) | If absent, automatically created on next append. Historical audit records prior to deletion are lost. | `/audit` skips unreadable/malformed lines (`unreadableLines` count incremented) and processes valid lines. poller append operations continue appending new entries. |
| **Follow Store File** | `FOLLOW_FILE` (optional) | `./data/follows.json` (when configured) | `src/subscriptions/store.ts` | Async serialized atomic write (`fs/promises`: write `${FOLLOW_FILE}.<pid>.<ts>.tmp` then rename), one queue per resolved path | Starts with an empty follow store; recreated on the next `/follow` or import. | Moved to `${FOLLOW_FILE}.corrupt.<timestamp>`; source bytes are retained in place if quarantine rename fails. |
| **Archive Manifest File** | `ARCHIVE_MANIFEST_FILE` | `./data/archive.manifest.json` | `src/stellar/archive.ts` | Atomic (write temporary file `${ARCHIVE_MANIFEST_FILE}.tmp` then rename) | Archive verification reports the manifest as missing; exported archives without a manifest cannot be verified and must be re-exported. | Verification fails closed with a manifest-parse error; the corrupt manifest is never used to accept records. Re-export to regenerate. |
| **Status Snapshot File** | `STATUS_FILE` | `./data/status.json` | `src/status.ts` | Atomic (write temporary file `${STATUS_FILE}.tmp` then rename) | Harmless to poller loop. Recreated atomically on the next poll cycle. CLI `--status` command will fail to find status until rewritten. | Overwritten atomically on the next poll cycle. External tools or CLI reading corrupt file before next cycle encounter parse errors. |
| **Instance Lock File** | `INSTANCE_LOCK_FILE` | `./data/poller.lock` | `src/instanceLock.ts` | Exclusive file creation (`O_EXCL` / `wx` flag via `open`) | Poller will re-acquire lock on next startup if no other instance holds it. During runtime, removal removes concurrency protection against double instances. | Stale or unparseable lock payload (non-JSON, bad schema, or dead PID) is warned and automatically unlinked by next acquiring instance. |
| **Digest Delivery Journal** | `DIGEST_DELIVERY_FILE` | `./data/digest-delivery.jsonl` | `src/notifications/schedule.ts` | Append with fsync (`open` with `"a"` and `handle.sync()`), atomic compaction | Treated as empty delivery journal on startup. Incomplete multi-page digests start fresh without prior recovery checkpoints. | Malformed or torn lines are safely skipped on read; valid recovery records are retained. |
| **Send Journal File** | `SEND_JOURNAL_FILE` | `./data/send-journal.jsonl` | `src/notifications/send-journal.ts` | Append (`open(..., "a")` + `fsync`) and bounded atomic compaction (`${SEND_JOURNAL_FILE}.tmp` -> rename) | Treated as empty on boot; no crash-recovery `maybeSent` intents are loaded. | Malformed JSONL lines are skipped rather than failing startup. |
| **Aggregate Scan Checkpoint** | N/A (caller specified) | `./data/aggregate-checkpoint.json` | `src/stellar/aggregate-checkpoint.ts` | Atomic (write temporary file `${filePath}.tmp` then rename) | Treated as fresh scan: scan reducer starts without prior aggregates or deduplication window. | Rejected with `AggregateScanCheckpointError` on load. Callers can quarantine or re-run scan. |
| **Event Archive Files** | None (configured directory) | `./data/events/events-*.jsonl` | `src/stellar/archive.ts` | Append to rotating files with `0o600` permissions and explicit `schemaVersion: 1` | Historical archived records prior to deletion are lost. New files created on next append. | Malformed records or unsupported schema versions raise `MalformedArchiveRecordError` or `UnsupportedArchiveVersionError`; `retainCommitted` yields prior valid records. |
| **Operational JSONL Log** *(optional)* | `LOG_FILE` (`LOG_FILE_MAX_BYTES`, `LOG_FILE_MAX_FILES`) | Disabled unless `LOG_FILE` is set (10 MiB, 5 files) | `src/logger.ts` | Serialized append with size rotation (`<LOG_FILE>` + `.1`..`.N-1`) | Recreated on the next log emission; rotated history is not restored. | Malformed historical lines are ignored by rotation; disk failures are reported distinctly on stderr and counted in `Logger.getJsonlStats()`. |

---

## Durability of write-then-rename writers

The cursor file, the counters file (`COUNTERS_FILE`), the cursor backup metadata and the message index (`src/notifications/message-index.ts`) are written through one shared helper, `writeFileDurable` in [`src/utils/durable-write.ts`](../src/utils/durable-write.ts):

1. write the temp file and `fsync` it,
2. `rename` it over the target,
3. `fsync` the parent directory so the rename survives power loss.

Without steps 1 and 3 a rename is atomic against a process crash but not against power loss: the file system may persist the rename before the data and leave an empty or truncated state file after reboot. If writing or fsyncing the temp file fails, the temp file is removed and the previous state file is left untouched. The on-disk formats and temp-file names are unchanged.

Platform caveats:

- **Windows and some network/FUSE file systems** cannot fsync a directory (`EISDIR`, `EPERM`, `EACCES`, `EINVAL`, `ENOTSUP`, `EOPNOTSUPP`). Those errors are ignored, so only the rename's durability is best-effort there; the file contents are still fsynced. Any other directory-fsync error (for example `EIO`) fails the write and is handled like any other persist failure (logged, retried on the next cycle).
- **macOS**: Node's `fsync` does not force a flush through the drive's write cache (`F_FULLFSYNC`). The guarantee is the same as any other Node program on macOS.
- **Storage that acknowledges fsync without honouring it** (some virtual disks, `eatmydata`, mounts without barriers) defeats this protection and cannot be detected.
- Each save now waits for two fsyncs, so a cursor save costs a few milliseconds more on spinning or network disks.

Other writers (status snapshot, dead-letter queue, archive manifest, etc.) still use plain write-then-rename and are not covered by this guarantee.

## Detailed Component Behaviors

### 1. Cursor File (`CURSOR_FILE`)
- **Writer Module**: [`src/poller.ts`](../src/poller.ts) (`saveCursors`, `loadCursors`, `quarantineCorruptCursorFile`)
- **Default Path**: `./data/cursor.json` (configured via `DEFAULTS.cursorFile` in [`src/config.ts`](../src/config.ts))
- **Write Pattern**: Durable atomic write-then-rename (`${cursorFile}.tmp` -> `${cursorFile}`, see [Durability](#durability-of-write-then-rename-writers)) on every successful scan commit, graceful shutdown flush, or schema migration. If the write or rename fails, the `.tmp` sibling is removed instead of being left behind. At startup the poller logs a warning naming any leftover temp siblings for the cursor, counters and backup-metadata files; it does not delete them or unrelated files.
- **Deleted**: Poller logs that no cursor was found and falls back to a cold start lookback `START_LOOKBACK_LEDGERS` (default: 60 ledgers) behind the chain tip.
- **Corrupt**: If JSON is invalid or fails schema validation (or references an unsupported future schema version), `quarantineCorruptCursorFile` moves the corrupt file aside to `${cursorFile}.corrupt.<timestamp>` and starts cold.
- **Recovery Generation & Rollback Detection**: Includes a monotonic `recoveryGeneration` counter. On boot, poller compares this generation and target ledger positions against companion backup metadata (`${cursorFile}.backup-meta.json` or `${cursorFile}.bak`). If an older backup has replaced the live cursor without explicit operator acknowledgement (`ACKNOWLEDGE_CURSOR_REPLAY=true` or restore `--ack-replay`), startup is aborted to prevent unintended duplicate notification delivery.
- **Recovery History**: Retains an optional, additive `recoveryHistory` array (bounded to the 20 most-recent entries) recording automatic floor rewinds (`floor_rewind`), operator restores (`restore`), and corrupt-file quarantines (`quarantine`) with UTC timestamp, reason, and before/after position metadata only (no event payloads, event IDs, or secrets). Malformed history entries are dropped on load without discarding resume positions.
- **Corrupt**: If JSON is invalid or fails schema validation (or references an unsupported future schema version), `quarantineCorruptCursorFile` moves the corrupt file aside to `${cursorFile}.corrupt.<timestamp>`, sets `cursorLoadError.code = "CURSOR_CORRUPT_JSON"`, and starts cold.
- **Permission / Operational Failure**: If reading the cursor directory or file fails with `EACCES`, `EPERM`, `EROFS`, or another operational I/O error (not `ENOENT`), the poller and `cursor-cli` preserve all existing files without quarantining or overwriting them, and surface a distinct stable diagnostic (`CURSOR_PERMISSION_DENIED` / `cursor_permission_denied`, or `CURSOR_IO_ERROR` / `cursor_read_failed`).
- **Corrupt**: If JSON is invalid, contains duplicate target definitions, fails schema validation, or references an unsupported future schema version, `quarantineCorruptCursorFile` moves the corrupt file aside to `${cursorFile}.corrupt.<timestamp>` without mutating in-memory cursor state and starts cold. Offline `npm run cursor -- backup|restore` commands also reject duplicate target definitions with a specific validation error while preserving the original file.

### 2. Cursor Backup Copy & Backup Metadata
- **Writer Module**: [`src/poller.ts`](../src/poller.ts) (`saveCursors`), [`src/cursor-cli.ts`](../src/cursor-cli.ts) (`backupCursor`)
- **Default Paths**: `${cursorFile}.bak` and companion metadata `${cursorFile}.backup-meta.json`
- **Write Pattern**: Direct copy (`copyFile`) to `.bak` and durable atomic write of `.backup-meta.json` after primary cursor commit. The `.bak` copy itself is a plain `copyFile` and is not fsynced. The temp sibling is removed if the write fails.
- **Recovery Role**: Acts as an offline recovery snapshot and records monotonic recovery generation and position watermarks for startup rollback detection.

### 3. Cursor Quarantine Copy
- **Writer Module**: [`src/poller.ts`](../src/poller.ts) (`quarantineCorruptCursorFile`)
- **Default Path**: `${cursorFile}.corrupt.<YYYY-MM-DDTHH-mm-ss-sssZ>`
- **Write Pattern**: Atomic `rename` of the corrupt primary cursor file.
- **Recovery Role**: Preserves corrupt bytes for forensic examination without blocking the poller from starting cold.
- **Doctor Visibility**: `npm run doctor` counts these artifacts (see "Doctor reporting of quarantine artifacts" below).

### Doctor reporting of quarantine artifacts

`npm run doctor` (see [`src/doctor-cli.ts`](../src/doctor-cli.ts)) closes the loop on every
quarantine path in this document. It scans the directories holding the cursor file,
digest checkpoint, message index and follow store for two artifact shapes:

- `<stateFile>.corrupt.<stamp>` — quarantine copies of corrupt cursor, message-index,
  digest-checkpoint and follow-store files. The stamp is either the shared dashed ISO
  form (`2026-11-19T00-00-00-000Z`, produced by `formatQuarantineStamp` in
  [`src/poller.ts`](../src/poller.ts)) or bare epoch milliseconds.
- `quarantine-<stamp>-<index>.jsonl` — preserved undecodable-event records written by
  the event quarantine.

The doctor reports only metadata: file **count**, the **newest** artifact timestamp
(parsed from the filename stamp, falling back to file mtime) and the **total size** in
bytes. A non-zero count is a `WARN`, never a `FAIL`, because quarantined files never
block the bot. Artifact **contents are never read or printed** — corrupt bytes may
contain anything, so the doctor opens only directory listings and file stats. The same
summary (`count`, `totalBytes`, `newestTimestamp`) is carried into the support bundle's
`doctor.quarantine` section as structured metadata.

### 4. Dead-Letter Queue File (`DEAD_LETTER_FILE`)
- **Writer Module**: [`src/deadLetter.ts`](../src/deadLetter.ts) (`createDeadLetterQueue`)
- **Default Path**: `./data/dead-letter.json` (configured via `DEFAULTS.deadLetterFile` in [`src/config.ts`](../src/config.ts))
- **Write Pattern**: Atomic write-then-rename (`${filePath}.tmp` -> `${filePath}`) on message enqueue, failed replay, or successful delivery.
- **Deleted**: Treated as empty queue on startup; created upon first persisted failure.
- **Corrupt**: Emits warning `[dead-letter] unknown or corrupt queue... starting empty` and starts empty without throwing into the poll loop.

### 5. Audit Trail File (`AUDIT_FILE`)
- **Writer Module**: [`src/audit.ts`](../src/audit.ts) (`appendAuditFile`)
- **Default Path**: `./data/audit.jsonl` (configured via `DEFAULTS.auditFile` in [`src/config.ts`](../src/config.ts))
- **Write Pattern**: Append-only (`appendFile`) with newline-delimited JSON (`JSONL`).
- **Deleted**: Missing file is automatically created upon next audit flush.
- **Corrupt**: Reading via `readAuditFile` counts and skips corrupt lines without aborting. Appending continues normally.

### 6. Archive Manifest File (`ARCHIVE_MANIFEST_FILE`)
- **Writer Module**: [`src/stellar/archive.ts`](../src/stellar/archive.ts) (manifest writer and verifier)
- **Default Path**: `./data/archive.manifest.json` (configured via `DEFAULTS.archiveManifestFile` in [`src/config.ts`](../src/config.ts))
- **Write Pattern**: Atomic write-then-rename (`${file}.tmp` -> `${file}`) when an event archive is exported.
- **Content**: A hash-chained manifest binding each ordered record (by SHA-256 chain link), the network passphrase, and the first/last ledger bounds of the archive to a single root digest.
- **Verification**: Missing, reordered, or altered records cause verification to fail; the manifest is never trusted to accept records it does not cover.
- **Deleted**: Archive verification reports the manifest as missing. Exported archives without a manifest cannot be verified and must be re-exported.
- **Corrupt**: Verification fails closed with a manifest-parse error. Re-export to regenerate.

### 7. Status Snapshot File (`STATUS_FILE`)
- **Writer Module**: [`src/status.ts`](../src/status.ts) (`writeStatusFile`)
- **Default Path**: `./data/status.json` (configured via `DEFAULTS.statusFile` in [`src/config.ts`](../src/config.ts))
- **Write Pattern**: Atomic write-then-rename (`${file}.tmp` -> `${file}`) on each poll cycle.
- **Content**: Allowlisted machine-readable snapshot including `instanceLock` (`{ pid, hostname, ageMs }` while the exclusive instance lock is held, or `null` when released/unheld; never includes the lock path or secrets).
- **Deleted**: Recreated on next poll cycle.
- **Corrupt**: Replaced atomically on next cycle write.

### 8. Instance Lock File (`INSTANCE_LOCK_FILE`)
- **Writer Module**: [`src/instanceLock.ts`](../src/instanceLock.ts) (`acquireInstanceLock`)
- **Default Path**: `./data/poller.lock` (configured via `DEFAULTS.lockFile` in [`src/config.ts`](../src/config.ts))
- **Write Pattern**: Exclusive file descriptor open (`open(lockFile, "wx")`).
- **Deleted**: Frees lock if deleted while stopped. If deleted while running, secondary processes could race.
- **Corrupt**: Stale lock cleanup checks whether PID is running; if file cannot be parsed or PID is dead/unresponsive, the lock is unlinked and reclaimed.

### 8. Digest Delivery Journal (`DIGEST_DELIVERY_FILE`)
- **Writer Module**: [`src/notifications/schedule.ts`](../src/notifications/schedule.ts) (`FileDigestDeliveryStore`)
- **Default Path**: `./data/digest-delivery.jsonl`
- **Write Pattern**: Append-only (`open` with `"a"` and `handle.sync()`) with JSONL lines for `intent`, `confirmed`, `failed`, and `completed`. Compacted atomically (`.tmp` then rename) once settled digests exceed entry or byte thresholds.
- **Deleted**: If missing, treated as empty journal on boot.
- **Corrupt**: Reading skips malformed/torn lines without failing. Uncorrupted checkpoints and outcomes remain readable.
- **Recovery Role**: Persists page-level outcomes per destination for multi-page digests. On restart, confirmed pages are skipped to prevent duplicate delivery, and uncertain in-flight sends are surfaced and reported.
### 8. Send Journal File (`SEND_JOURNAL_FILE`)
- **Writer Module**: [`src/notifications/send-journal.ts`](../src/notifications/send-journal.ts) (`createSendJournal`), also used by [`src/notifications/notifier.ts`](../src/notifications/notifier.ts)
- **Default Path**: `./data/send-journal.jsonl` (configured via `DEFAULTS.sendJournalFile` in [`src/config.ts`](../src/config.ts); empty disables)
- **Write Pattern**: Append-only JSONL with `fsync` per entry (`intent` before send, `done` with optional `chatId`, `topicId`, and `outcome` after send), compacted atomically via `${sendJournalFile}.tmp` -> `${sendJournalFile}`.
- **Per-Destination Recovery**: Intents and outcomes are keyed by `(id, chatId, topicId)` (with legacy destination-less entries keyed by `id`). On crash recovery, `loadPending()` / `loadPendingForEvent(id)` returns only unfinished destinations so already-completed chats/topics are not re-sent.
- **Corrupt**: Torn or unparseable JSONL lines are skipped on read without failing the journal.
### 8. Send Journal File (`SEND_JOURNAL_FILE`)
- **Writer Module**: [`src/notifications/send-journal.ts`](../src/notifications/send-journal.ts) (`createSendJournal`)
- **Default Path**: `./data/send-journal.jsonl` (configured via `DEFAULTS.sendJournalFile` in [`src/config.ts`](../src/config.ts); empty disables)
- **Write Pattern**: Append-only JSONL with `fsync` per entry, compacted atomically when exceeding `DEFAULT_SEND_JOURNAL_MAX_ENTRIES` (`1000`) or `DEFAULT_SEND_JOURNAL_MAX_BYTES` (`1000000`).
- **Orphan Recovery**: Pending `intent` entries record `chatId` and `networkPassphrase`. On startup, `classifyPending` identifies orphaned entries whose route was removed/changed (`removed_route`) or whose network identity changed (`network_changed`). Orphaned entries are never silently replayed; `recoverOrphans` (or `onOrphanedJournalEntry` in `PollerDeps`) requires an explicit `discard` or `reroute` decision.
### 8. Send Journal File (`SEND_JOURNAL_FILE`)
- **Writer Module**: [`src/notifications/send-journal.ts`](../src/notifications/send-journal.ts) (`createSendJournal`)
- **Default Path**: `./data/send-journal.jsonl` (configured via `DEFAULTS.sendJournalFile` in [`src/config.ts`](../src/config.ts); empty disables)
- **Write Pattern**: Append-only JSONL with `fsync` per entry (`intent`, `done`, `error`), compacted atomically when exceeding `DEFAULT_SEND_JOURNAL_MAX_ENTRIES` (`1000`) or `DEFAULT_SEND_JOURNAL_MAX_BYTES` (`1000000`).
- **Error Sanitization**: Failed sends recorded via `recordError` sanitize Telegram/transport errors with `sanitizeTelegramError` (`src/notifications/notifier.ts`), retaining stable `errorCode` values for operator triage while redacting credentials/tokens and clamping `errorDescription` to `DEFAULT_MAX_LEN` (`240`) characters.
### 8. Aggregate Scan Checkpoint File
- **Writer Module**: [`src/stellar/aggregate-checkpoint.ts`](../src/stellar/aggregate-checkpoint.ts) (`saveAggregateScanCheckpoint`, `saveVolumeSeriesCheckpoint`, `saveResolutionLatencyCheckpoint`)
- **Default Path**: Optional operator / caller specified path (e.g. `./data/aggregate-checkpoint.json`).
- **Write Pattern**: Atomic write-then-rename (`${filePath}.tmp` -> `${filePath}`) on completed scan page boundaries.
- **Recovery Role**: Persists versioned, bounded reducer state (running volume sums, pending claim creations/resolutions, and a bounded recent event ID dedup window) to allow long-running chain scans to pause and resume without double-counting overlapping replay pages.
- **Deleted**: Treated as a fresh start; scan commences from its configured start ledger or cursor without resuming prior aggregates.
- **Corrupt**: Throws typed error (`AggregateScanCheckpointError`, `VolumeSeriesCheckpointError`, or `ResolutionLatencyCheckpointError`) detailing the format or syntax error rather than corrupting state.
### 8. Event Archive Files
- **Writer Module**: [`src/stellar/archive.ts`](../src/stellar/archive.ts) (`createEventArchive`, `readArchive`)
- **Default Path**: Configured archive directory (`events-<timestamp>-<index>.jsonl`)
- **Write Pattern**: Rotating JSON Lines (`JSONL`) files with `0o600` permissions. Each record is explicitly stamped with `schemaVersion: 1`.
- **Deleted**: Directory and files are recreated on subsequent append operations.
- **Corrupt / Unknown Version**: `readArchive` validates JSON and schema versions using migration adapters (`migrateArchivedRecord`, `adaptArchivedTypedEvent`, `adaptArchivedGenericEvent`). Legacy unversioned formats (including `blockTime`, `txIndex`, and unversioned envelopes) are transparently migrated to schema version 1. Unknown schema versions reject and throw `UnsupportedArchiveVersionError` without leaking payload contents; passing `retainCommitted: true` yields valid preceding records.
