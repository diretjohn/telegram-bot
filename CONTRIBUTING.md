# Contributing to mimir-stellar/telegram-bot

Thanks for helping improve the Mimir Telegram notifier. This guide gives first-time
contributors the setup, test, and pull-request expectations. The bot is read-only: it
polls Mimir's Soroban contracts and posts events to Telegram — it holds no keys and
signs nothing.

## Prerequisites

- **Node.js >= 20** (the `engines.node` field in `package.json`); production runs on
  Node 22, pinned in `.nvmrc`.
- A local checkout of this repository.
- **No credentials required to develop or test.** The automated suite never calls the
  live Testnet RPC or the Telegram API; fixture and mock profiles are credential-free.
  A real `BOT_TOKEN` and `TELEGRAM_CHAT_ID` are only needed to run the bot itself, never
  to contribute.

## Setup

```bash
nvm use   # optional: selects Node 22 from .nvmrc
npm ci
```

`npm ci` installs exactly what `package-lock.json` pins (deployments rebuild the same
way). Keep the lockfile in sync when you change dependencies: edit `package.json`,
run `npm install` to regenerate the lockfile, and commit both together — drift fails
`npm ci`, `npm run lockfile:check`, `npm run lockfile:reproduce`, and CI.

## Development checks

Run these locally before opening a PR; CI runs the secret scan, the lockfile
checks, typecheck, build, the full test suite, and the offline end-to-end smoke
test (`node scripts/e2e-smoke.mjs`) on every supported Node version (20, 22, 24)
for every push and pull request.

```bash
npm run scan:secrets  # fail-fast scan for secret-shaped strings (CI runs it first)
npm run check:root-files  # tracked root files must be on the reviewed allowlist
npm run check:config-refs # root config files must be referenced by a script or tool
npm run scripts:check # fail when a package.json script points at a missing entry file
npm run typecheck     # no-emit TypeScript check (tsc -p tsconfig.json --noEmit)
npm run build         # compile src/ -> dist/
npm test              # build, then run every tests/*.test.mjs with node's built-in runner
npm run test:coverage # run tests under c8 and enforce the coverage thresholds in package.json
```

### Root-level config files must be referenced

A root config file that nothing loads is dead weight and a quiet supply-chain
surface: `postcss.configs.mjs` sat at the repository root pointing at a
`@tailwindcss/postcss` plugin this repository never installed, and no script,
test or CI step ever read it (issue #1348). `npm run check:config-refs` reads
the tracked file list from the Git index and fails when a tracked root config file (`*.config.js`,
`*.configs.mjs`, `tsconfig*.json`, `docker-compose*.yml`, `.*rc`, `.env*`) is
not named by another tracked non-markdown file. When it fails, either delete the
config or wire it into an npm script, a CI step or a test. Files that tooling
loads by convention only (`package.json`, `.nvmrc`, `railway.json`,
`.editorconfig`, ...) are exempt through `CONVENTION_REFERENCED_CONFIG_FILES` in
`scripts/check-config-references.mjs`; add an entry there, with a reason, only
after review. Markdown mentions deliberately do not count. Prose describing a config
is not proof a tool loads it.

### Pre-commit hook (optional)

Catch tokens locally before committing:

```bash
git config core.hooksPath .githooks
```

This opt-in hook runs `scripts/pre-commit.mjs` on staged files prior to each commit.
It rejects tracked root-level files not listed in
`scripts/root-files-allowlist.mjs`; CI enforces the same reviewed allowlist with
`npm run check:root-files`. Add a new root file to that list only after review.

- `npm test` builds `src/` into `dist/` and then runs all suites
  (`tests/*.test.mjs`). It needs no network credentials.
- To run only the local-mock suites (`tests/mock-*.test.mjs`):

```bash
npm run test:mock
```

### Fast unit-test loop (`test:fast`)

`test:fast` runs the full test suite directly against `src/` using
[tsx](https://tsx.is/) as a TypeScript transpiler — no `tsc` build step, no
`dist/` output. A tiny loader shim (`scripts/tsx-dist-loader.mjs`) intercepts
`../dist/*.js` import specifiers in the test files and rewrites them to their
`src/*.ts` counterparts; `tsx` then transpiles each module in-memory.

```bash
# Run the whole suite
npm run test:fast

# Run only the formatter and decoder tests (common inner-loop targets)
node --import tsx/esm --import ./scripts/tsx-dist-loader.mjs \
  --test --test-timeout=120000 \
  tests/format.test.mjs tests/decode.test.mjs
```

**When to use each script:**

| Script | Builds `dist/`? | Type-checks? | When to run |
|---|---|---|---|
| `npm run test:fast` | No | No (transpile only) | Inner-loop iterations on formatter/decoder logic |
| `npm test` | Yes | Yes (via tsc) | Before opening a PR; mirrors CI exactly |

> **Note:** `test:fast` skips type-checking. Always run `npm test` (or
> `npm run typecheck`) as a final check before submitting a PR.

### Local mock profile (no Testnet or Telegram)

For a five-minute quickstart walking through the mock RPC, scanner, and rendered
notifications without tokens, see [docs/quickstart-mock.md](docs/quickstart-mock.md).

Rehearse failure drills against a loopback Soroban mock instead of live services:

```bash
npm run mock:rpc    # serve the fixture scenario on 127.0.0.1:8420
npm run mock:poll   # dry run: mock RPC + real poller, sends are logged only
```

`MIMIR_PROFILE=mock` fills unset config with local, loopback-only fixtures and an
isolated cursor file (`data/cursor.mock.json`), so a drill cannot touch the live bot's
position. See `docs/contributor-fixtures.md` for the fixture catalog and failure-mode
table.

### Interactive developer REPL

To explore Soroban event decoding and Telegram notification formatting interactively without network access or `.env` credentials, launch the preloaded REPL:

```bash
node dist/dev/repl.js
# or with tsx directly from source:
npx tsx src/dev/repl.ts
```

The REPL context is preloaded with:
- **Decoders**: `decode`, `decodeEvent`, `formatUsdc`, `shortAddress`.
- **Formatters**: `format`, `formatEvent`, `formatPlainTextEvent`, `escapeMd`, `eventExplorerUrl`.
- **Fixtures & constants**: `mockConstants` (mock contract IDs, RPC port, passphrase), `sampleConfig` / `config` (offline mock configuration), `fixtures` / `events` (synthetic event builders from `tests/fixtures/events.mjs`), and `scenario` (`defaultMockScenario()`).
- **Interactive helpers**:
  - `render(name, overrides?)` — Renders Telegram notification text for an event from the in-process mock scenario (e.g. `render("claim_created")`, `render("market_created")`) or fixtures, applying optional field overrides (e.g. `render("claim_created", { claimId: 42, category: "sports" })`).
  - `scan(n?)` — Scans, decodes, and logs the first `n` events from the in-process mock scenario (defaults to all events).
  - `help()` — Prints available variables and helper signatures.


## Adding tests

- Put a new suite in its own `tests/*.test.mjs` file.
- Import compiled modules from `dist/` (for example `../dist/bot.js`), so run
  `npm run build` before `npm test` — `npm test` already does this for you.
- Use deterministic, credential-free fixtures: no live RPC calls, no Telegram API
  calls, no bot tokens, and no signing keys. Reuse the ephemeral data-dir helper for
  persistence tests instead of hand-rolled `/tmp` paths.
- Credential-free fixture rules (stable fake `C…`/`G…` ids, `example.invalid` URLs,
  redacted placeholder tokens) live in
  [docs/contributor-fixtures.md](docs/contributor-fixtures.md).

## Branching and commits

- Create a branch off `main` for one logical change: `fix/short-description`,
  `feat/short-description`, `docs/short-description`, or `test/short-description`.
- Use conventional-commit titles: `type(scope): subject`
  (e.g. `fix(poller): advance cursor after a failed send`).
- Keep each PR focused on a single logical unit; batch unrelated fixes in separate
  PRs so they can be reviewed and merged independently.

## Pull request expectations

- Open the PR against `main` and fill in the repository's pull-request template.
- Describe the *why*, not only the diff: what changed, how it was verified
  (`npm run scan:secrets`, `npm run typecheck`, `npm test`, and the mock drills
  when relevant), and any deployment or configuration impact.
- Never commit a real `BOT_TOKEN`, chat id, private key, payment proof, or a live
  `data/cursor.json`. Examples use placeholders such as `0000000000:SECRET-TOKEN-DO-NOT-LEAK`.
- Keep tests and docs consistent with the behavior they describe; a behavior change
  updates its test and, where the operator surface changes, the README.

## Adding a slash command

Commands are self-contained modules under `src/commands/`; `src/bot.ts` only walks
the registry, so a new command never needs to touch a shared handler table (and so
rarely conflicts with another in-flight branch):

1. Create `src/commands/<name>.ts` and export a module from `defineCommand({ … })`:

   ```ts
   export const widgetCommand = defineCommand({
     command: "widget",
     chatAllowlist: true, // optional: only chats in ALLOWED_CHAT_IDS
     operatorOnly: false, // optional: operator-only, silently ignored otherwise
     hidden: false,       // optional: registered but not advertised in the menu
     availability: (deps) => // optional: omit from menu & explain why disabled when data source is absent
       deps?.logs ? { available: true } : { available: false, reason: "Log buffer unavailable." },
     handler: async (ctx, deps) => {
       await ctx.reply(widgetMessage(deps.config), TELEGRAM_OPTIONS);
     },
   });
   ```

   The handler receives `(ctx, deps)`; `deps` is the same object `createBot` took
   (config, poller status, pause/resume, audit, logs). Authorization is applied by
   the registrar from `operatorOnly`/`chatAllowlist` — do not repeat it in the
   handler. Use `commandAvailabilityReport(deps)` (and `formatCommandAvailabilityReport`)
   to inspect which commands are enabled or disabled for a given runtime dependency set,
   and pass `deps` to `visibleCommandMetadata(config, deps)` to keep unavailable
   commands out of the public menu.
2. Add one import line to `src/commands/index.ts`, in menu order.
3. If the command is advertised, add its description to `COMMAND_DESCRIPTIONS`
   (both locales) in `src/i18n.ts` and its entry to `COMMAND_DETAILS` in
   `src/commands/help-detail.ts`. `/help`, the Telegram menu and the detail pages
   are generated from those tables, and startup validation
   (`validateCommandCatalogue`) rejects any advertised command that lacks a live
   registered handler (or any catalogue/menu/help mismatch) before the bot boots.
4. Cover the handler in `tests/` like any other command; `tests/command-modules.test.mjs`
   checks the registry invariants (unique names, menu parity, central authorization,
   and startup consistency validation).
   are generated from those tables.
4. `commandMenus()` in `src/commands/registry.ts` keeps `operatorOnly` modules out
   of the default Telegram menu and advertises them only in the configured
   operator's private chat. Do not treat that as authorization: Telegram caches
   menus, and the registrar's gates run on every update.
5. Cover the handler in `tests/` like any other command; `tests/command-modules.test.mjs`
   checks the registry invariants (unique names, menu parity, central authorization),
   and `tests/command-menu-scope.test.mjs` covers menu scoping.

## Where things live

- `src/` — the TypeScript source (config, RPC client, decoder, poller, bot, audit).
- `src/commands/` — one module per slash command plus the registry that lists them.
- `src/dev/repl.ts` — interactive developer REPL with preloaded decoders, formatters, and mock helpers.
- `tests/` — Node built-in test runner suites compiled against `dist/`.
- `scripts/tsx-dist-loader.mjs` — ESM loader that maps `dist/*.js` → `src/*.ts` for `test:fast`.
- `docs/contributor-fixtures.md` — credential-free fixture guide and failure modes.
- `.env.example` — the documented runtime settings (not required for testing).
