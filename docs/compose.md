# Mock stack via Docker Compose

This guide explains how to bring up the mock Stellar RPC and the bot together using `docker-compose.mock.yml`. It is intended for local demos and development only — no real token or Telegram credentials are required.

## Prerequisites

- Docker Engine 20.10+ with the Compose v2 plugin (`docker compose`)
- The repository checked out locally

## QuickStart

From the repository root:

```bash
docker compose -f docker-compose.mock.yml up
bash
```

This starts two services:

| Service    | Description                                                     |
|------------|-------------------------------------------------------------------------|
| `mock-rpc` | Mock Stellar RPC server (`npm run mock:rpc`) exposed on host port `8000`. |
| `bot`      | The bot running with `MIMIR_PROFILE=mock` and `STELLAR_RPC_URL` pointed at the mock RPC. |

The bot waits for the mock RPC to report healthy before starting.

## Dockerfile stages

The `Dockerfile` defines three stages:

| Stage     | Contents | Used by |
|-----------|----------|---------|
| `builder` | Full `node_modules` (all deps) + compiled `dist/` | internal base only |
| `dev`     | Extends `builder` — keeps `devDependencies` (including `tsx`) and the TypeScript source tree. `NODE_ENV=development`. | `docker-compose.mock.yml` |
| `runner`  | Minimal production image: `dist/` only, no source, no `devDependencies`. `NODE_ENV=production`. Starts with `CMD ["node", "dist/index.js"]` so `SIGTERM` reaches the graceful drain directly (see README "Graceful shutdown"). | production deploys |

Both compose services set `build.target: dev`. The mock tooling
(`mock:rpc`, `mock:poll`) is invoked through `tsx`, a `devDependency`,
so it can only run from the `dev` stage; the `runner` stage omits it on
purpose to stay minimal. The services run the compiled
`dist/stellar/mock-rpc.js` and `dist/mock-run.js` entry points, which
work in either stage, and the `dev` target additionally keeps `tsx`
and `src/` available for ad-hoc drill commands.

## Configuration

The compose file sets the following environment variables for the `bot` service:

- `MIMIR_PROFILE=mock` — uses mock profile settings (dry-run behaviour, no real Token).
- `STELLAR_RPC_URL=http://mock-rpc:8000` — points the bot at the mock RPC service.
- `ALLOW_INSECURE_RPC=true` — permits plain http to the non-loopback compose hostname `mock-rpc` for this local mock only.
- `TELEGRAM_BOT_TOKEN=`${TELEGRAM_BOT_TOKEN:-}` — optional; leave unset to run with the fake Telegram client when available.

Override any of these by exporting them in your shell or via an `.env` file before running compose.

## Data Persistence

Bot state is stored in the `mock-data` named volume, mounted at `/app/data`. This is the only writable mount: both service root filesystems are read-only, and no source tree or host path is mounted into the containers. Data survives container restarts and `docker compose down`.

To reset state completely:

```bash
docker compose -f docker-compose.mock.yml down -v

```

## Security

Both services run as a non-root user, matching the production `Dockerfile`, and are hardened in `docker-compose.mock.yml`:

- `read_only: true` — the container root filesystem is read-only. Only the `mock-data` named volume at `/app/data` is mounted writable, so the mock RPC and bot can write cursor, status, and audit state.
- `cap_drop: [ALL]` — all Linux capabilities are dropped; the services bind unprivileged ports and need none.
- `security_opt: ["no-new-privileges:true"]` — processes cannot gain new privileges through setuid or setgid binaries.

Do not run the mock stack in production.

The build context excludes local state before `COPY . .`: `data/`, `.env` and `.env.*` (except `.env.example`), logs, coverage output, and editor/OS files. The mock stack gets its settings from `docker-compose.mock.yml` and stores state in the `mock-data` volume, not in the image.

### Image contents

The image never carries credentials or state: `.dockerignore` excludes dotenv
files (`.env`, `.env.*`, `*.env`) and runtime state (`data/*`, `cursor.json*`,
`*.jsonl`, `*.db`, `*.bak`), and the runtime stage of the `Dockerfile` copies
only `dist/` and `package*.json`. `.env.example` is the one dotenv-shaped file
that ships — it is a credential-free template.

CI enforces this on every push and pull request: it builds the image locally
(no registry credentials, no push), lists the files inside the container, and
fails if any forbidden path is present. Reproduce it locally with:

```bash
docker build --tag mimir-telegram-bot:local .
docker run --rm --entrypoint sh mimir-telegram-bot:local \
  -c 'find /app -maxdepth 4 \( -name ".*" -o -name "*.json" -o -name "*.jsonl" -o -name "*.db" -o -name "*.sqlite*" -o -name "*.bak" \) -print' \
  > image-contents.txt
node scripts/check-image-contents.mjs --list image-contents.txt --context .
```

`npm run image:check` runs the build-context half of the same check without
Docker.

## Common Commands

```bash
# Start in the background
docker compose -f docker-compose.mock.yml up -d

# Stream logs
docker compose -f docker-compose.mock.yml logs -f

# Stop and remove containers
docker compose -f docker-compose.mock.yml down

# Rebuild images after code changes
docker compose -f docker-compose.mock.yml up --build
```

## Troubleshooting

- Port `8000` already in use: stop the conflicting process or change the published port in `docker-compose.mock.yml`.
- Bot exits immediately: check `mock-rpc` health with `docker compose -f docker-compose.mock.yml ps `.
- Stale data: remove the `mock-data` volume with `docker compose -f docker-compose.mock.yml down -v`.
- `sh: tsx: not found`: the service was built from the `runner` stage instead of `dev`. Rebuild with `docker compose -f docker-compose.mock.yml up --build` and confirm both services still declare `target: dev`.
