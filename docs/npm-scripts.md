# npm scripts

Every script defined in `package.json`'s `scripts` object, in one place. This
table is the single reference for what each script does, what it needs from the
environment, whether it touches the network, and whether it needs `dist/` to
exist first.

Run any script with `npm run <script>`. Arguments after `--` are passed to the
underlying command, for example `npm run scan -- --pages 40`.

**Environment variables** are listed as *required* (the command fails without
them) or *optional* (they change behaviour when set). A `.env` file in the
working directory is loaded by the scripts that read configuration; see
[`.env.example`](../.env.example) and
[docs/configuration-reference.md](configuration-reference.md) for the full list
and the defaults.

**Network access** means outbound traffic to a service other than this
machine. Loopback-only listeners (the mock RPC on `127.0.0.1:8420`, the local
health endpoint) are not external network access and are called out explicitly
where they matter.

**Build required** means the script executes a compiled file under `dist/`.
The build command is `npm run build` (`tsc -p tsconfig.json`); `dist/` is
gitignored, so a fresh checkout has to be built once.

| Script | Command | Purpose | Required environment variables | Network access | Build required |
|---|---|---|---|---|---|
| `dev` | `tsx watch src/index.ts` | Runs the bot from TypeScript source in watch mode, restarting on every file change. Same runtime path as `npm start`, but transpiled on the fly and without type-checking. | Required: `BOT_TOKEN`, `TELEGRAM_CHAT_ID`, `MARKET_CONTRACT_ID`, `SQUAD_CONTRACT_ID`<br>Optional: `STELLAR_NETWORK`, `STELLAR_RPC_URL`, `STELLAR_HORIZON_URL`, `STELLAR_NETWORK_PASSPHRASE`, `STELLAR_EXPLORER_BASE_URL`, `MARKET_CONTRACT_VERSION`, `SQUAD_CONTRACT_VERSION`, `POLL_INTERVAL_MS`, `START_LOOKBACK_LEDGERS`, `CURSOR_FILE`, `INSTANCE_LOCK_FILE`, `STATUS_FILE`, `HEALTH_HOST`, `HEALTH_PORT`, `METRICS_PORT`, `NOTIFY_ENABLED`, `NOTIFY_MARKET`, `NOTIFY_SQUAD`, `SILENT_EVENTS`, `ALLOWED_CHAT_IDS`, `OPERATOR_TELEGRAM_USER_ID`, `MIMIR_LOCALE`, `LOG_LEVEL`, `LOG_FORMAT`, `LOG_FILE`, `LOG_FILE_MAX_BYTES`, `LOG_FILE_MAX_FILES` | Yes — reads the Soroban RPC and delivers notifications to the Telegram Bot API | No — runs from `src/` through `tsx` |
| `start` | `node dist/index.js` | Runs the compiled bot in production mode. `npm start -- --status` prints the last status snapshot instead of booting the bot. | Required: `BOT_TOKEN`, `TELEGRAM_CHAT_ID`, `MARKET_CONTRACT_ID`, `SQUAD_CONTRACT_ID`<br>Optional: same set as `dev` | Yes — reads the Soroban RPC and delivers notifications to the Telegram Bot API | **Yes** — executes `dist/index.js`; run `npm run build` first |
| `build` | `tsc -p tsconfig.json` | Compiles `src/` to `dist/`, type-checking on the way. The build command used by every other script and by the Docker image. | None | No | No — this *is* the build |
| `typecheck` | `tsc -p tsconfig.json --noEmit` | Type-checks the whole project without emitting any output. | None | No | No |
| `check:root-files` | `node scripts/check-root-files.mjs` | Checks tracked root-level files against the reviewed allowlist in `scripts/root-files-allowlist.mjs`; reports unapproved paths and exits non-zero. | None | No | No — reads the Git index only |
| `check:config-refs` | `node scripts/check-config-references.mjs` | Checks that every tracked root-level config file (`*.config.js`/`*.configs.mjs`, `tsconfig*.json`, `docker-compose*.yml`, `.*rc`, `.env*`) is named by at least one tracked non-markdown file other than itself. Convention-loaded files (`package.json`, `.nvmrc`, `railway.json`, ...) are exempt through the commented `CONVENTION_REFERENCED_CONFIG_FILES` map; anything else must be wired into a script, CI step or test, or deleted. | None | No | No |
| `lockfile:check` | `node scripts/check-lockfile.mjs` | Offline consistency check of `package-lock.json` against `package.json`: lockfile version 3, root dependency ranges in sync, every package resolved to a `registry.npmjs.org` tarball with a `sha512` integrity hash, every direct dependency pinned at the top level, and no `hasInstallScript: true` package outside the reviewed `INSTALL_SCRIPT_ALLOWLIST`. | None | No — reads only `package.json` and `package-lock.json` | No |
| `lockfile:reproduce` | `node scripts/check-lockfile.mjs --reproduce` | Runs the same consistency check and additionally asks npm to regenerate the lockfile from itself in a scratch directory, failing if the resolved package set changes. The repository working tree is never written to. | None | Yes — `npm install` in the scratch directory fetches from `registry.npmjs.org` | No |
| `scripts:check` | `node scripts/check-script-entries.mjs` | Offline check that every `src/`, `scripts/` and `dist/` entry referenced by a `package.json` script exists. A `dist/*.js` entry also passes when its `src/*.ts` source exists, since `dist/` is gitignored build output. Exits 1 listing any missing entry. | None | No — reads `package.json` and the working tree | No |
| `image:check` | `node scripts/check-image-contents.mjs --context .` | Offline build-context half of the image-contents guard: fails when a dotenv or runtime-state file would reach the Docker build context past `.dockerignore`. CI also builds the image and checks its file listing (`--list`). Exits 0 when clean, 1 on a finding, 2 on usage errors. | None | No — reads only the working tree and `.dockerignore` | No |
| `test` | `npm run build && node --test --test-timeout=120000 tests/*.test.mjs` | Builds the project and runs the whole test suite with Node's built-in test runner. This is the same command CI runs. | None | No — the suite never contacts the Testnet RPC or the Telegram API | **Yes** — the script runs `npm run build` itself before the tests |
| `test:mock` | `npm run build && node --test --test-timeout=120000 tests/mock-*.test.mjs` | Builds the project and runs only the mock-profile suites (`tests/mock-*.test.mjs`). | None | No | **Yes** — the script runs `npm run build` itself before the tests |
| `test:fast` | `node --import ./scripts/tsx-dist-loader.mjs --test --test-timeout=120000 tests/*.test.mjs` | Runs the whole suite directly against `src/` using `tsx` as the transpiler: no `tsc`, no `dist/`. A loader shim rewrites `../dist/*.js` import specifiers to their `src/*.ts` counterparts. No type-checking. | None | No | No — deliberately skips the build; use `npm test` for the type-checked run |
| `test:coverage` | `c8 node --import ./scripts/tsx-dist-loader.mjs --test --test-timeout=120000 tests/*.test.mjs test/*.test.ts test/notifications/*.test.ts` | Runs the test suite under c8 and enforces the coverage thresholds in `package.json` (`c8`), exiting non-zero when coverage falls below them. | None | No | Yes — CLI tests spawn `dist/` entry points; run `npm run build` first |
| `scan` | `tsx src/stellar/events.ts` | Standalone chain scanner: walks contract events from the Soroban RPC with the cursor-paginated reader, decodes them, and prints a histogram plus a few sample events. Flags: `--pages`, `--show`, `--from`, `--contract`, `--json`, `--jsonl`, `--markdown`, `--mock`, `--help`. | Required: `MARKET_CONTRACT_ID`, `SQUAD_CONTRACT_ID`<br>Optional: `STELLAR_NETWORK`, `STELLAR_RPC_URL`, `STELLAR_HORIZON_URL`, `STELLAR_NETWORK_PASSPHRASE`, `MARKET_CONTRACT_VERSION`, `SQUAD_CONTRACT_VERSION` | Yes — reads the public Soroban RPC (`STELLAR_RPC_URL`, Testnet by default). No Telegram traffic | No |
| `scan:secrets` | `node scripts/scan-secrets.mjs` | Deterministic, zero-dependency scan of every tracked (and untracked-but-not-ignored) text file for secret-shaped strings, including unquoted dotenv-style credential assignments such as `HEALTH_AUTH_TOKEN=...`. Exits 0 when clean, 1 with a redacted report on a finding, 2 when the scanner itself cannot run. | None | No — reads the working tree through `git ls-files`; no network, no credentials | No |
| `privacy:review` | `tsx src/cli/privacy-review.ts` | Reviews the files given as arguments (`<file>...`) for privacy-sensitive values: Telegram chat ids and bot tokens, secret strkeys, URL credentials, bearer tokens and credential assignments. Prints a Markdown report (or JSON with `--json`) with masked excerpts only. `--max-bytes <n>` bounds per-file reads. Exits 0 when clean, 1 when findings or skipped files are reported, 2 on usage errors. | None | No — reads only the named local files | No |
| `scan:mock` | `tsx src/stellar/events.ts --mock` | The same scanner pointed at the local mock Soroban RPC. `--mock` selects the `MIMIR_PROFILE=mock` defaults for anything the environment leaves unset, so no contract ids or credentials are needed. | None — the `mock` profile supplies the contract ids and the loopback RPC URL | No external network — connects to the local mock RPC on `127.0.0.1:8420`, so `npm run mock:rpc` must be running first | No |
| `mock:rpc` | `tsx src/stellar/mock-rpc.ts` | Serves the fixture scenario as a local Soroban JSON-RPC endpoint on `127.0.0.1:8420` (default port). Failure-injection flags: `--fail-events`, `--fail-health`, `--stale-cursor`, `--rate-limit`, `--fail-rpc`, `--malformed`, `--port`. | None | No — binds a loopback listener and serves in-memory fixtures | No |
| `mock:poll` | `tsx src/mock-run.ts` | Dry run for the mock profile: boots the in-process mock RPC, the real poller against it, and the local health endpoint, with a log-only notifier instead of Telegram. Flags: `--fail-events`, `--fail-health`, `--stale-cursor`, `--rate-limit`, `--malformed`, `--port`. | None — the `mock` profile supplies placeholder Telegram values so `loadConfig()` validates | No — the mock RPC runs in-process on loopback and Telegram is never contacted | No |
| `mock:stack` | `docker compose -f docker-compose.mock.yml up --build` | Brings up the containerised mock stack from `docker-compose.mock.yml`: a `mock-rpc` service and a `bot` service wired to it. | None for the script itself. The compose file sets `MIMIR_PROFILE=mock`, `NODE_ENV=development`, `STELLAR_RPC_URL`, `TELEGRAM_MODE` and `DRI_RUN` for its own services; `TELEGRAM_MODE` and `DRI_RUN` are not read by the application code | Yes — `docker compose up --build` runs `npm ci` inside the image build and pulls the `node:20-alpine` base image | No — the compose file builds the image itself; `npm run build` runs inside the Docker build |
| `mock:stack:down` | `docker compose -f docker-compose.mock.yml down -v` | Tears the mock stack down and removes its named volume. | None | No | No |
| `audit` | `tsx src/audit-cli.ts` | Renders the operator audit report from the JSONL audit log. Flags: `--tail`, `--json`, `--file`. | None | No — reads a local file | No |
| `audit:report` | `tsx src/audit-cli.ts` | The operator audit report — an alias of `audit` with an identical command, kept for discoverability. Same flags, same output. | None | No — reads a local file | No |
| `audit:check` | `tsx src/audit-check-cli.ts` | Schema-checks an audit JSONL file: JSON syntax, known audit kinds, detail-field size, timestamp ordering and format version. Exits non-zero when problems are found. Flag: `--file`. | None | No — reads a local file | No |
| `analytics:export` | `tsx src/analytics-export-cli.ts` | Reads an event archive directory (`--archive <dir>`) and prints the versioned analytics summary: volume buckets (`--bucket hour\|day`, default `day`) and resolution latency, with units, bounds and completeness fields. Output is deterministic for identical archived input; `--out <file>` writes it to a file instead. Schema: [docs/schemas/analytics-summary.schema.json](schemas/analytics-summary.schema.json); see [docs/analytics-export.md](analytics-export.md). | None | No — reads only the archive directory | No — runs from `src/` through `tsx` |
| `seed:cursor` | `tsx src/dev/seedCursor.ts` | Writes a deterministic version-1 cursor file so a local checkout can resume from a known position. Refuses to overwrite an existing cursor without `--force`. Flags: `--out`, `--force`, `--empty`, `--market-cursor`, `--market-ledger`, `--squad-cursor`, `--squad-ledger`. | None | No — writes a local file only | No |
| `cursor` | `node dist/cursor-cli.js` | Backs up, restores, or inspects the validated cursor file. `backup` copies it to a timestamped `.bak`; `restore` reads a backup and replaces the live cursor while holding the poller's exclusive instance lock; `history` prints the bounded recovery history; `check --archive PATH` is a read-only consistency check against an event archive directory or `scan --jsonl` export that reports target-identity mismatches, ledger gaps and contradictions, and exits `1` on any error finding (see README "Cursor consistency check"). Resolves symbolic-link aliases before comparing backup and live paths so self-referential backups/restores are rejected before opening the live cursor. Flags: `--file`, `--out`, `--from`, `--force`, `--archive`, `--json`, `--market-contract`, `--squad-contract`. | None required; optional `CURSOR_FILE`, `INSTANCE_LOCK_FILE`, `DOTENV_CONFIG_PATH`; `check` also reads `MARKET_CONTRACT_ID`, `SQUAD_CONTRACT_ID` as expected contract ids | No — never contacts Stellar or Telegram | **Yes** — executes `dist/cursor-cli.js`; run `npm run build` first |
| `cursor` | `node dist/cursor-cli.js` | Backs up or restores the validated cursor file. `backup` copies it to a timestamped `.bak`; `restore` reads a backup, validates schema and target ownership against the live cursor before replacement, and writes atomically while holding the poller's exclusive instance lock. Flags: `--file`, `--out`, `--from`, `--force`. | None required; optional `CURSOR_FILE`, `INSTANCE_LOCK_FILE`, `DOTENV_CONFIG_PATH` | No — never contacts Stellar or Telegram | **Yes** — executes `dist/cursor-cli.js`; run `npm run build` first |
| `cursor` | `node dist/cursor-cli.js` | Inspects, backs up, or restores the validated cursor file with compare-and-swap protection. `inspect` reports schema metadata and the SHA-256 CAS digest; `backup` copies it to a timestamped `.bak`; `restore` reads a backup and replaces the live cursor while holding the poller's exclusive instance lock and refusing writes if the live or source file changed since inspection. Flags: `--file`, `--out`, `--from`, `--if-match`, `--expected-source-digest`, `--force`, `--json`. | None required; optional `CURSOR_FILE`, `INSTANCE_LOCK_FILE`, `DOTENV_CONFIG_PATH` | No — never contacts Stellar or Telegram | **Yes** — executes `dist/cursor-cli.js`; run `npm run build` first |
| `cursor` | `node dist/cursor-cli.js` | Backs up, restores, or migrates the validated cursor file. `backup` copies it to a timestamped `.bak`; `restore` reads a backup and replaces the live cursor while holding the poller's exclusive instance lock; `migrate` binds legacy targets or resets mismatched network/contract fingerprints with `--force`. Flags: `--file`, `--out`, `--from`, `--force`. | None required for `backup`; `migrate` (and fingerprint checks on `restore`) use `MARKET_CONTRACT_ID`, `SQUAD_CONTRACT_ID`, and optional `STELLAR_NETWORK` / `STELLAR_NETWORK_PASSPHRASE`; optional `CURSOR_FILE`, `INSTANCE_LOCK_FILE`, `DOTENV_CONFIG_PATH` | No — never contacts Stellar or Telegram | **Yes** — executes `dist/cursor-cli.js`; run `npm run build` first |
| `replay` | `tsx src/replay-cli.ts` | Cursor-range replay: reads the events in a ledger range and, only when `--send` is passed, delivers them to Telegram. Never writes a cursor and never touches the live poller's state. Flags: `--from` (required), `--to`, `--send`, `--dry-run`, `--contract`, `--pages`, `--cap`, `--show`, `--json`, `--mock`, `--progress-file`, `--rpm`. | Required: `MARKET_CONTRACT_ID`, `SQUAD_CONTRACT_ID`; with `--send` also `BOT_TOKEN` and `TELEGRAM_CHAT_ID`<br>Optional: `STELLAR_NETWORK`, `STELLAR_RPC_URL`, `STELLAR_NETWORK_PASSPHRASE`, `MARKET_CONTRACT_VERSION`, `SQUAD_CONTRACT_VERSION` | Yes — reads the Soroban RPC; with `--send` it also calls the Telegram Bot API. Dry-run mode (the default) only touches the RPC | No |
| `replay:mock` | `tsx src/replay-cli.ts --mock` | The same replay against the local mock profile. Dry-run by default: no credentials, no Telegram. Flags are the same as `replay`. | None — the `mock` profile supplies the contract ids and the loopback RPC URL | No external network — reads the local mock RPC on `127.0.0.1:8420`, so `npm run mock:rpc` must be running first | No |
| `doctor` | `tsx src/doctor-cli.ts` | One-command environment check: Node version against `engines.node`, presence of the `.env` file, writability of the cursor directory, contract-id format, bot-token shape and chat-id format. Also summarises quarantined state files in the state directories — `.corrupt.*` copies of corrupt cursor, message-index, digest-checkpoint and follow-store files plus `quarantine-*.jsonl` undecodable-event records — reporting their count, newest timestamp and total size; file contents are never read or printed. Exits non-zero when any check fails; secret values are never printed. | None — it is a diagnostic. It reads `DOTENV_CONFIG_PATH`, `CURSOR_FILE`, `DIGEST_CHECKPOINT_FILE`, `MESSAGE_INDEX_FILE`, `FOLLOW_FILE`, `MARKET_CONTRACT_ID`, `SQUAD_CONTRACT_ID`, `BOT_TOKEN`, `TELEGRAM_CHAT_ID` and `MIMIR_PROFILE` from the environment or the `.env` file and reports on them | No — deliberately contacts no external service | No |
| `support-bundle` | `tsx src/support-bundle.ts` | Generates a redacted operator support bundle as JSON: doctor results, status/cursor/counters schema versions, health (when `--health-url` is supplied) and bounded error summaries. Flags: `--status`, `--cursor`, `--counters`, `--health-url`, `--out`. Tokens, private messages and complete environment dumps are never included. See [docs/support-bundle.md](support-bundle.md). | None required. Reads `STATUS_FILE`, `CURSOR_FILE`, `COUNTERS_FILE`, `DOTENV_CONFIG_PATH` and the same diagnostic variables as `doctor` | No external network. An optional `--health-url` probe normally targets the loopback health listener | No |
| `rpc-compare` | `tsx src/rpc-compare-cli.ts` | Reads the same contract and ledger range from two Soroban RPC endpoints and diffs the results, reporting missing, extra and differing events. Intended for operators switching RPC providers. Flags: `--rpc-a`, `--rpc-b`, `--contract` (all required), `--from`, `--to`, `--pages`, `--budget`, `--json`. | None — the endpoints and the contract id come from the command line, not the environment | Yes — contacts both RPC endpoints | No |
| `docs:check-scripts` | `node scripts/check-npm-scripts-docs.mjs` | Offline consistency check: verifies that every script key in `package.json` has a corresponding row in `docs/npm-scripts.md` and that every documented row names a real script. Exits 0 when in sync, 1 with a report listing missing names. Use `--pkg <path>` or `--docs <path>` to point at alternative files. | None | No — reads only `package.json` and `docs/npm-scripts.md` | No |
| `scan-diff` | `tsx src/scan-diff-cli.ts` | Compares two JSON scan reports or streams two JSONL event archives (`<before> <after>`) keyed by canonical `eventKey` identity (`id` -> `eventId` -> `v2:` composite) with bounded line and event buffers. Auto-detects `.jsonl`/`.ndjson` (or pass `--jsonl`). `--json` (in any position) prints a versioned document described by [`docs/schemas/scan-diff.schema.json`](schemas/scan-diff.schema.json) (including `mode: "jsonl"` and `summary` for streamed archives); errors stay as text on stderr. Optional bounds: `--max-buffered-events <n>` (default `10000`), `--max-line-bytes <n>` (default `65536`). Exits `0` when identical, `1` when differences are found, and `2` on usage, parse, schema, identity, or memory-bound errors. | None | No — reads local JSON/JSONL files only | No |

## Notes

**Building before you run.** Only `start` and `cursor` execute files from
`dist/`, and both need one prior build:

```bash
npm run build
```

`npm run build` is `tsc -p tsconfig.json`. `dist/` is gitignored, so a fresh
checkout has no `dist/` until it is built once. `npm test` and
`npm run test:mock` build as their first step, so they need no separate build;
`npm run test:fast` never builds at all, and `npm run typecheck` only
type-checks.

**The `mock` profile.** `MIMIR_PROFILE=mock` supplies defaults for every
setting the environment leaves unset: a loopback RPC URL, the fixture contract
ids, an isolated `data/cursor.mock.json` cursor, and placeholder Telegram
values. Explicit environment variables always win, so the profile can never
override a real deployment's configuration. `npm run scan:mock` and
`npm run replay:mock` set the profile themselves; `npm run mock:poll` does the
same. Any other profile name fails fast at startup.

**Loopback versus external network.** `mock:rpc`, `scan:mock`, `replay:mock`
and `mock:poll` all stay on this machine. They still need a
listener on a local port, and `scan:mock` and `replay:mock` need
`npm run mock:rpc` running in another terminal first.

**Credentials are only needed to deliver.** The scanners, the replay in its
default dry-run mode, the audit CLIs, the cursor tools and the seed command
never authenticate against anything. `BOT_TOKEN` and `TELEGRAM_CHAT_ID` become
required as soon as a script actually delivers to Telegram: `npm run dev`,
`npm run start`, and `npm run replay -- --send`.

**End-to-end smoke script.** `node scripts/e2e-smoke.mjs` exercises the mock RPC,
poller and fake notifier end to end against temporary state files. It is offline
and credential-free, and CI runs it in every build matrix leg (Node 20, 22 and 24),
not only Node 22.

**Audit file location.** `npm run audit` and `npm run audit:check` default to
`./data/audit.jsonl` and take an explicit path through `--file`. The
`AUDIT_FILE` environment variable configures where the *bot* writes the audit
log; the two report CLIs do not read it.

**Shared CLI entrypoint and usage-error exit codes.** Command-line tools share
`isDirectExecution()` and `CliUsageError` from `src/cli.ts`
so direct execution behaves identically under `tsx src/...ts`, `node dist/...js`,
relative paths, and symlinked invocations (while importing a CLI module in tests
never executes `main()`). Argument and flag errors use `EXIT_USAGE` (`4`, from
`src/exitCodes.ts`) consistently across `mock-run`
(`mock:poll`), `mock-rpc` (`mock:rpc`), `cursor-cli`, `doctor-cli`, `config-cli`,
and `seedCursor` (tools with pre-existing documented `0/1/2` contracts such as
`replay`, `scan-diff`, `rpc-compare`, `dlq`, `render`, and `analytics:export`
retain their documented codes).

**Script entry check.** `npm run scripts:check` (run in CI) fails when a
`package.json` script names a `src/`, `scripts/` or `dist/` entry file that
does not exist. Scripts whose entry files were never merged have been removed:
`decode` (`src/decode-cli.ts`) and `mock:telegram` (`src/dev/fake-telegram.ts`).
The fake Telegram server remains described in
[docs/fake-telegram.md](fake-telegram.md) but is not wired as an npm script.
