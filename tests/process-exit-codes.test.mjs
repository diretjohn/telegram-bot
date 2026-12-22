/**
 * Process exit-code verification against fake local services (issue #1345).
 *
 * Spawns the built entry point (`dist/index.js`) with loopback-only fake Telegram
 * and Soroban RPC servers and asserts the documented taxonomy:
 *   - 1 (EXIT_ERROR): bad config, or RPC unreachable at boot
 *   - 2 (EXIT_BAD_TOKEN): Telegram rejects BOT_TOKEN (401) on long-poll or webhook
 *   - 3 (EXIT_RPC_PERSISTENT): consecutive failed cycles reach the configured threshold
 *
 * The boundary case (threshold disabled, `0`) keeps the fail-soft poll loop and
 * exits cleanly on SIGTERM, proving the opt-in is backwards compatible.
 */

import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, test } from "node:test";
import { fileURLToPath } from "node:url";

import {
  MOCK_MARKET_CONTRACT_ID,
  MOCK_NETWORK_PASSPHRASE,
  MOCK_SQUAD_CONTRACT_ID,
} from "../dist/stellar/mock-constants.js";
import { startMockRpc } from "../dist/stellar/mock-rpc.js";

const ENTRY = fileURLToPath(new URL("../dist/index.js", import.meta.url));
const FAKE_TOKEN = ["123456789", "TESTONLY".repeat(5)].join(":");
const CHAT_ID = "-1001234567890";

const ENV_STRIP = [
  "MIMIR_PROFILE",
  "BOT_TOKEN",
  "TELEGRAM_CHAT_ID",
  "TELEGRAM_API_ROOT",
  "TELEGRAM_WEBHOOK_URL",
  "STELLAR_NETWORK",
  "STELLAR_RPC_URL",
  "STELLAR_NETWORK_PASSPHRASE",
  "MARKET_CONTRACT_ID",
  "SQUAD_CONTRACT_ID",
  "POLL_INTERVAL_MS",
  "STARTUP_HEALTH_DEADLINE_MS",
  "STARTUP_HEALTH_RETRY_MS",
  "CONSECUTIVE_FAILURE_EXIT_THRESHOLD",
  "HEALTH_PORT",
  "METRICS_PORT",
  "CURSOR_FILE",
  "COUNTERS_FILE",
  "INSTANCE_LOCK_FILE",
  "STATUS_FILE",
  "AUDIT_FILE",
  "DEAD_LETTER_FILE",
  "SEND_JOURNAL_FILE",
  "DIGEST_CHECKPOINT_FILE",
];

/** Fake Telegram Bot API on loopback only. */
async function startFakeTelegram({ rejectToken = false } = {}) {
  const methods = [];
  const server = createServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    const match = /^\/bot[^/]+\/([A-Za-z]+)$/.exec(url.pathname);
    const method = match?.[1] ?? "unknown";
    methods.push(method);

    let body;
    if (rejectToken && (method === "getMe" || method === "getUpdates" || method === "setWebhook")) {
      body = { ok: false, error_code: 401, description: "Unauthorized" };
    } else if (method === "getMe") {
      body = {
        ok: true,
        result: { id: 123456789, is_bot: true, first_name: "Fake", username: "fake_bot" },
      };
    } else if (method === "getUpdates") {
      body = { ok: true, result: [] };
    } else {
      body = { ok: true, result: true };
    }
    const payload = JSON.stringify(body);
    res.writeHead(200, {
      "content-type": "application/json",
      "content-length": Buffer.byteLength(payload),
    });
    res.end(payload);
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = server.address().port;
  return {
    url: `http://127.0.0.1:${port}`,
    methods: () => [...methods],
    close: () =>
      new Promise((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections?.();
      }),
  };
}

/** Spawn the built entry point and wait for its exit status or output marker. */
function runEntry(env, { waitFor = null, timeoutMs = 90_000 } = {}) {
  const child = spawn(process.execPath, [ENTRY], {
    cwd: tmpdir(),
    env,
    stdio: ["ignore", "pipe", "pipe"],
  });
  let output = "";
  child.stdout.on("data", (chunk) => {
    output += String(chunk);
  });
  child.stderr.on("data", (chunk) => {
    output += String(chunk);
  });

  const settled = new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      reject(new Error(`timed out waiting for exit; output:\n${output}`));
    }, timeoutMs);
    child.once("error", (err) => {
      clearTimeout(timer);
      reject(err);
    });
    child.once("exit", (code, signal) => {
      clearTimeout(timer);
      resolve({ code, signal, output });
    });
  });

  let waitTimer;
  let waitTimeout;
  const waitForOutput = waitFor
    ? new Promise((resolve, reject) => {
        const done = (fn, value) => {
          clearInterval(waitTimer);
          clearTimeout(waitTimeout);
          fn(value);
        };
        waitTimer = setInterval(() => {
          if (output.includes(waitFor)) done(resolve);
        }, 50);
        waitTimeout = setTimeout(() => {
          done(reject, new Error(`timed out waiting for ${JSON.stringify(waitFor)}; output:\n${output}`));
        }, timeoutMs);
      })
    : null;

  return {
    child,
    settled,
    waitForOutput,
    cleanupTimers: () => {
      clearInterval(waitTimer);
      clearTimeout(waitTimeout);
    },
    get output() {
      return output;
    },
  };
}

async function withFixtures(fn, { telegram = {}, rpc = {} } = {}) {
  const dir = await mkdtemp(path.join(tmpdir(), "mimir-exit-codes-"));
  const fakeTelegram = await startFakeTelegram(telegram);
  const fakeRpc = await startMockRpc({ port: 0, ...rpc });
  const env = { ...process.env };
  for (const key of ENV_STRIP) delete env[key];
  Object.assign(env, {
    BOT_TOKEN: FAKE_TOKEN,
    TELEGRAM_CHAT_ID: CHAT_ID,
    TELEGRAM_API_ROOT: fakeTelegram.url,
    STELLAR_NETWORK: "custom",
    STELLAR_RPC_URL: fakeRpc.url,
    STELLAR_NETWORK_PASSPHRASE: MOCK_NETWORK_PASSPHRASE,
    MARKET_CONTRACT_ID: MOCK_MARKET_CONTRACT_ID,
    SQUAD_CONTRACT_ID: MOCK_SQUAD_CONTRACT_ID,
    POLL_INTERVAL_MS: "5000",
    STARTUP_HEALTH_DEADLINE_MS: "500",
    STARTUP_HEALTH_RETRY_MS: "50",
    HEALTH_PORT: "0",
    CURSOR_FILE: path.join(dir, "cursor.json"),
    COUNTERS_FILE: path.join(dir, "counters.json"),
    INSTANCE_LOCK_FILE: path.join(dir, "poller.lock"),
    STATUS_FILE: path.join(dir, "status.json"),
    AUDIT_FILE: path.join(dir, "audit.jsonl"),
    DEAD_LETTER_FILE: path.join(dir, "dead-letter.json"),
    SEND_JOURNAL_FILE: path.join(dir, "send-journal.jsonl"),
    DIGEST_CHECKPOINT_FILE: path.join(dir, "digest-checkpoint.json"),
  });

  try {
    await fn({ env, dir, fakeTelegram, fakeRpc });
  } finally {
    await fakeRpc.close();
    await fakeTelegram.close();
    await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
}

describe("process exit codes from the built entry point", { concurrency: 3 }, () => {
  test("exit 1: malformed BOT_TOKEN fails config validation", async () => {
    await withFixtures(async ({ env }) => {
      env.BOT_TOKEN = "not-a-token";
      const run = runEntry(env);
      const { code, output } = await run.settled;
      assert.equal(code, 1, output);
      assert.match(output, /Invalid configuration/);
      assert.match(output, /BOT_TOKEN is not a valid Telegram bot token/);
    });
  });

  test("exit 1: RPC unreachable at boot fails startup health", async () => {
    await withFixtures(async ({ env, fakeRpc }) => {
      await fakeRpc.close();
      env.STELLAR_RPC_URL = "http://127.0.0.1:1";
      env.STARTUP_HEALTH_DEADLINE_MS = "150";
      env.STARTUP_HEALTH_RETRY_MS = "50";
      const run = runEntry(env);
      const { code, output } = await run.settled;
      assert.equal(code, 1, output);
      assert.match(output, /\[boot\] startup failed/);
    });
  });

  test("exit 2: fake Telegram rejecting the token stops long-polling", async () => {
    await withFixtures(
      async ({ env, fakeTelegram }) => {
        const run = runEntry(env);
        const { code, output } = await run.settled;
        assert.equal(code, 2, output);
        assert.match(output, /\[fatal\] telegram long-polling failed/);
        assert.ok(!output.includes(FAKE_TOKEN), "bot token leaked into process output");
        assert.ok(
          fakeTelegram.methods().some((m) => m === "getMe" || m === "getUpdates"),
          "entry point must actually contact the fake Telegram API",
        );
      },
      { telegram: { rejectToken: true } },
    );
  });

  test("exit 2: fake Telegram rejecting setWebhook in webhook mode", async () => {
    await withFixtures(
      async ({ env, fakeTelegram }) => {
        env.TELEGRAM_WEBHOOK_URL = "https://example.invalid/telegram-webhook";
        const run = runEntry(env);
        const { code, output } = await run.settled;
        assert.equal(code, 2, output);
        assert.match(output, /\[fatal\] telegram startup failed — check BOT_TOKEN: Call to .setWebhook. failed/);
        assert.ok(fakeTelegram.methods().includes("setWebhook"));
      },
      { telegram: { rejectToken: true } },
    );
  });

  test("exit 3: persistent fake RPC failures reach the configured threshold", async () => {
    await withFixtures(
      async ({ env, fakeRpc, dir }) => {
        env.CONSECUTIVE_FAILURE_EXIT_THRESHOLD = "2";
        const run = runEntry(env);
        const { code, output } = await run.settled;
        assert.equal(code, 3, output);
        assert.match(output, /consecutive poll cycles failed; requesting restart with exit code 3 \(threshold 2\)/);
        assert.match(output, /\[shutdown\] persistent RPC failure; draining/);
        assert.ok((fakeRpc.stats().byMethod.getEvents ?? 0) >= 2, "poller must have retried getEvents");
        try {
          const cursor = JSON.parse(await readFile(path.join(dir, "cursor.json"), "utf8"));
          assert.equal(typeof cursor, "object");
        } catch (err) {
          if (err.code !== "ENOENT") throw err;
        }
      },
      { rpc: { failures: { getEvents: { kind: "http-500" } } } },
    );
  });

  test("boundary: failures below the threshold stay alive and drain cleanly on SIGTERM", async () => {
    await withFixtures(
      async ({ env }) => {
        env.CONSECUTIVE_FAILURE_EXIT_THRESHOLD = "5";
        const run = runEntry(env, { waitFor: "[poller] cycle #2" });
        try {
          await run.waitForOutput;
          assert.match(run.output, /\[poller\] cycle #2/);
          run.child.kill("SIGTERM");
          const { code, signal, output } = await run.settled;
          assert.equal(signal, null, output);
          assert.equal(code, 0, output);
          assert.match(output, /\[shutdown\] SIGTERM received/);
        } finally {
          run.cleanupTimers();
          run.child.kill("SIGKILL");
        }
      },
      { rpc: { failures: { getEvents: { kind: "http-500" } } } },
    );
  });
});
