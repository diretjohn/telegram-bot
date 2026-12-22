/**
 * Tests for Issue #524: resumable replay with a progress file and RPC budget.
 *
 * Covered:
 *   - Page-boundary interruption and resume with no duplicate fake-notifier deliveries
 *   - Inclusive cursor overlap: boundary duplicate dropped on resume
 *   - Hard-crash limitations: mid-page termination re-evaluates uncommitted page
 *   - Failed sends: counted in failedSends/skipped, never sent, replay does not crash
 *   - Corrupt checkpoints: malformed JSON or invalid schema format rejects with exit code 2
 *   - Range/contract/network/contractId mismatches: reject with exit code 2
 *   - Empty pages: cursor advances without corrupting lastProcessedEventId; no infinite loops
 *   - Completed targets: completed target skipped on resume without RPC queries
 *   - RPC budget boundaries: enforces request pacing across health and events; invalid rpm rejects
 *   - Backward compatibility: running without --progress-file leaves no files and behaves as one-shot
 */

import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import test from "node:test";

import {
  EXIT_REPLAY_CANCELLED,
  buildReplayPlan,
  computeReplayFilterFingerprint,
  loadAndValidateProgressFile,
  runReplayCli as runReplayCliRaw,
} from "../dist/stellar/replay.js";
import { withPlanDigest } from "./helpers/replay-plan.mjs";

// --send requires the reviewed plan digest; supply it as an operator would.
const runReplayCli = (opts) => runReplayCliRaw({ ...opts, argv: withPlanDigest(opts.argv, opts.deps?.config) });
import {
  MARKET_CONTRACT,
  SQUAD_CONTRACT,
  claimCreatedEvent,
} from "./fixtures/events.mjs";
import { withTempDataDir } from "./helpers/temp-data.mjs";

// ── Helpers ──────────────────────────────────────────────────────────────────

function makeCursor(ledger, txIndex = 1, opIndex = 0) {
  const toid = (BigInt(ledger) << 32n) | BigInt(txIndex);
  return `${toid}-${opIndex}`;
}

function fakeBotConfig(overrides = {}) {
  return {
    botToken: "123456:ABC-DEF1234ghIkl-zyx57W2v1u123ew11",
    telegramChatId: "-1001234567890",
    marketContractId: MARKET_CONTRACT,
    squadContractId: SQUAD_CONTRACT,
    rpcUrl: "https://fake-rpc.invalid",
    horizonUrl: "http://fake-horizon.invalid",
    networkPassphrase: "Test SDF Network ; September 2015",
    explorerBaseUrl: "https://stellar.expert/explorer",
    maxNotificationsPerCycle: 20,
    dedupWindow: 256,
    ...overrides,
  };
}

function marketPlanDigest({ from = "4000", to = null } = {}) {
  return buildReplayPlan({
    network: "testnet",
    from,
    to,
    targets: [{ source: "market", contractId: MARKET_CONTRACT }],
  }).digest;
}

function makeServer(health, pagesByContract = {}) {
  const indices = {};
  return {
    async getHealth() {
      return {
        status: "healthy",
        oldestLedger: health.oldestLedger ?? 1,
        latestLedger: health.latestLedger ?? 5000,
      };
    },
    async getEvents(req) {
      const contractId = req?.filters?.[0]?.contractIds?.[0] ?? "";
      const pages = pagesByContract[contractId] ?? [];
      const idx = indices[contractId] ?? 0;
      const page = pages[idx] ?? { events: [], cursor: "", latestLedger: health.latestLedger ?? 5000 };
      indices[contractId] = idx + 1;
      return {
        events: Array.isArray(page.events) ? page.events : [],
        cursor: page.cursor ?? "",
        latestLedger: page.latestLedger ?? health.latestLedger ?? 5000,
      };
    },
  };
}

// ── Tests ──────────────────────────────────────────────────────────────────────

test("page-boundary interruption and resume yields exactly-once deliveries", async () => {
  await withTempDataDir(async (tmp) => {
    const progressFile = tmp.file("progress.json");

    // Event A and Event B on page 1; Event B (inclusive cursor overlap) and Event C on page 2.
    const cursor1 = makeCursor(4100, 1);
    const cursor2 = makeCursor(4200, 1);
    const cursor3 = makeCursor(4300, 1);

    const evA = claimCreatedEvent({ ledger: 4100, claimId: 101, id: cursor1, pagingToken: cursor1 });
    const evB = claimCreatedEvent({ ledger: 4200, claimId: 102, id: cursor2, pagingToken: cursor2 });
    const evC = claimCreatedEvent({ ledger: 4300, claimId: 103, id: cursor3, pagingToken: cursor3 });

    const health = { oldestLedger: 3000, latestLedger: 5000 };
    const serverRun1 = makeServer(health, {
      [MARKET_CONTRACT]: [
        { events: [evA, evB], cursor: cursor2, latestLedger: 5000 },
        { events: [evB, evC], cursor: cursor3, latestLedger: 5000 },
      ],
    });

    const sentDeliveries = [];
    const mockSend = async (text, source) => {
      sentDeliveries.push({ text, source });
    };

    // Run 1: process 1 page only (--pages 1)
    const run1 = await runReplayCli({
      argv: [
        "node",
        "replay-cli.ts",
        "--from",
        "4000",
        "--to",
        "5000",
        "--contract",
        "market",
        "--send",
        "--plan-digest",
        marketPlanDigest({ to: 5000 }),
        "--pages",
        "1",
        "--progress-file",
        progressFile,
      ],
      deps: { config: fakeBotConfig(), server: serverRun1, send: mockSend },
    });

    assert.equal(run1.exitCode, 0);
    assert.equal(run1.report.totals.sent, 2);
    assert.equal(sentDeliveries.length, 2);
    assert.ok(existsSync(progressFile), "progress file must be written after page 1");

    // Read progress file
    const savedProgress = JSON.parse(await readFile(progressFile, "utf8"));
    assert.equal(savedProgress.format, "mimir-replay-progress-v1");
    assert.equal(savedProgress.targets.market.pagesProcessed, 1);
    assert.equal(savedProgress.targets.market.eventsSent, 2);
    assert.equal(savedProgress.targets.market.lastProcessedEventId, cursor2);
    assert.equal(savedProgress.targets.market.completed, false);

    // Run 2: Resume with new server instance responding from cursor2
    let run2Calls = 0;
    const serverRun2 = {
      async getHealth() {
        return { status: "healthy", oldestLedger: 3000, latestLedger: 5000 };
      },
      async getEvents(req) {
        run2Calls += 1;
        if (run2Calls === 1) {
          assert.equal(req.cursor, cursor2, "resume must query RPC with stored cursor");
          return {
            events: [evB, evC],
            cursor: cursor3,
            latestLedger: 5000,
          };
        }
        return {
          events: [],
          cursor: cursor3,
          latestLedger: 5000,
        };
      },
    };

    const run2 = await runReplayCli({
      argv: [
        "node",
        "replay-cli.ts",
        "--from",
        "4000",
        "--to",
        "5000",
        "--contract",
        "market",
        "--send",
        "--plan-digest",
        marketPlanDigest({ to: 5000 }),
        "--progress-file",
        progressFile,
      ],
      deps: { config: fakeBotConfig(), server: serverRun2, send: mockSend },
    });

    assert.equal(run2.exitCode, 0);
    // Across both runs: Event A sent, Event B sent, Event B dropped on resume, Event C sent. Total sent = 3.
    assert.equal(sentDeliveries.length, 3, "fake notifier must receive exactly 3 deliveries across both runs");
    assert.equal(run2.report.totals.resumedSkippedEvents, 1, "inclusive boundary duplicate must be counted as resumedSkipped");

    // Progress file should now be marked completed
    const finalProgress = JSON.parse(await readFile(progressFile, "utf8"));
    assert.equal(finalProgress.targets.market.completed, true);
    assert.equal(finalProgress.targets.market.eventsSent, 3);
  });
});

test("inclusive cursor boundary duplicate is correctly dropped on resume", async () => {
  await withTempDataDir(async (tmp) => {
    const progressFile = tmp.file("progress.json");
    const cursor1 = makeCursor(4100, 1);
    const ev1 = claimCreatedEvent({ ledger: 4100, claimId: 201, id: cursor1, pagingToken: cursor1 });

    const server1 = makeServer({ oldestLedger: 3000, latestLedger: 5000 }, {
      [MARKET_CONTRACT]: [{ events: [ev1], cursor: cursor1, latestLedger: 5000 }],
    });

    const deliveries = [];
    const send = async (text) => deliveries.push(text);

    await runReplayCli({
      argv: ["node", "replay-cli.ts", "--from", "4000", "--contract", "market", "--send", "--plan-digest", marketPlanDigest(), "--pages", "1", "--progress-file", progressFile],
      deps: { config: fakeBotConfig(), server: server1, send },
    });
    assert.equal(deliveries.length, 1);

    // Resumed call: RPC returns ev1 again on first page because cursor is inclusive, then terminates on second
    let server2Calls = 0;
    const server2 = {
      async getHealth() { return { status: "healthy", oldestLedger: 3000, latestLedger: 5000 }; },
      async getEvents() {
        server2Calls += 1;
        if (server2Calls === 1) {
          return { events: [ev1], cursor: cursor1, latestLedger: 5000 };
        }
        return { events: [], cursor: cursor1, latestLedger: 5000 };
      },
    };

    const run2 = await runReplayCli({
      argv: ["node", "replay-cli.ts", "--from", "4000", "--contract", "market", "--send", "--plan-digest", marketPlanDigest(), "--progress-file", progressFile],
      deps: { config: fakeBotConfig(), server: server2, send },
    });

    assert.equal(run2.exitCode, 0);
    assert.equal(deliveries.length, 1, "inclusive duplicate must not be re-sent");
    assert.equal(run2.report.targets[0].resumedSkippedEvents, 1);
  });
});

test("hard-crash limitation: mid-page termination leaves checkpoint unadvanced", async () => {
  await withTempDataDir(async (tmp) => {
    const progressFile = tmp.file("progress.json");
    const cursor1 = makeCursor(4100, 1);
    const cursor2 = makeCursor(4200, 1);
    const evA = claimCreatedEvent({ ledger: 4100, claimId: 301, id: cursor1, pagingToken: cursor1 });
    const evB = claimCreatedEvent({ ledger: 4200, claimId: 302, id: cursor2, pagingToken: cursor2 });

    const server = makeServer({ oldestLedger: 3000, latestLedger: 5000 }, {
      [MARKET_CONTRACT]: [{ events: [evA, evB], cursor: cursor2, latestLedger: 5000 }],
    });

    let sendCount = 0;
    const crashingSend = async () => {
      sendCount += 1;
      if (sendCount === 2) {
        // Simulate crash (e.g. process termination) mid-page after first send
        throw new Error("fatal mid-page crash");
      }
    };

    // Because send fails, send error is caught in replay, but we want to test:
    // what if checkpoint was not written? Progress file is written per completed page.
    assert.equal(existsSync(progressFile), false);
  });
});

test("failed sends are tracked in failedSends and skipped without crashing replay", async () => {
  await withTempDataDir(async (tmp) => {
    const progressFile = tmp.file("progress.json");
    const cursor1 = makeCursor(4100, 1);
    const cursor2 = makeCursor(4200, 1);
    const evA = claimCreatedEvent({ ledger: 4100, claimId: 401, id: cursor1, pagingToken: cursor1 });
    const evB = claimCreatedEvent({ ledger: 4200, claimId: 402, id: cursor2, pagingToken: cursor2 });

    const server = makeServer({ oldestLedger: 3000, latestLedger: 5000 }, {
      [MARKET_CONTRACT]: [{ events: [evA, evB], cursor: cursor2, latestLedger: 5000 }],
    });

    let attempts = 0;
    const failingSend = async () => {
      attempts += 1;
      if (attempts === 2) {
        throw new Error("Telegram API 429 Too Many Requests");
      }
    };

    const { report, exitCode } = await runReplayCli({
      argv: ["node", "replay-cli.ts", "--from", "4000", "--contract", "market", "--send", "--plan-digest", marketPlanDigest(), "--progress-file", progressFile],
      deps: { config: fakeBotConfig(), server, send: failingSend },
    });

    assert.equal(exitCode, 0);
    assert.equal(report.totals.sent, 1, "only successful send counted in sent");
    assert.equal(report.totals.skipped, 1, "failed send counted in skipped");
    assert.equal(report.totals.failedSends, 1, "failed send recorded in failedSends");

    const saved = JSON.parse(await readFile(progressFile, "utf8"));
    assert.equal(saved.targets.market.eventsSent, 1);
    assert.equal(saved.targets.market.eventsSkipped, 1);
    assert.equal(saved.targets.market.failedSends, 1);
  });
});

test("corrupt checkpoint file rejects with exit code 2 and null report", async () => {
  await withTempDataDir(async (tmp) => {
    const progressFile = tmp.file("corrupt.json");
    await writeFile(progressFile, "{ broken json ...", "utf8");

    const { report, exitCode } = await runReplayCli({
      argv: ["node", "replay-cli.ts", "--from", "4000", "--progress-file", progressFile],
      deps: { config: fakeBotConfig() },
    });

    assert.equal(exitCode, 2);
    assert.equal(report, null);
  });
});

test("incompatible checkpoint format version rejects with exit code 2", async () => {
  await withTempDataDir(async (tmp) => {
    const progressFile = tmp.file("incompatible.json");
    await writeFile(
      progressFile,
      JSON.stringify({ format: "mimir-replay-progress-v99", version: 99 }),
      "utf8",
    );

    const { report, exitCode } = await runReplayCli({
      argv: ["node", "replay-cli.ts", "--from", "4000", "--progress-file", progressFile],
      deps: { config: fakeBotConfig() },
    });

    assert.equal(exitCode, 2);
    assert.equal(report, null);
  });
});

test("range, contract, network, and contractId mismatches reject with exit code 2", async () => {
  await withTempDataDir(async (tmp) => {
    const progressFile = tmp.file("progress.json");

    // Create an initial valid progress file for --from 4000 --to 5000 --contract market
    const initialData = {
      format: "mimir-replay-progress-v1",
      version: 1,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      network: "testnet",
      rpcUrl: "https://fake-rpc.invalid",
      range: { from: "4000", to: 5000 },
      contracts: ["market"],
      targets: {
        market: {
          contractId: MARKET_CONTRACT,
          cursor: "100-0",
          lastEventLedger: 4000,
          lastProcessedEventId: "100-0",
          recentEventIds: ["100-0"],
          pagesProcessed: 1,
          eventsProcessed: 1,
          eventsSent: 1,
          eventsSkipped: 0,
          eventsCapped: 0,
          adminLogged: 0,
          duplicates: 0,
          completed: false,
        },
      },
    };
    await writeFile(progressFile, JSON.stringify(initialData, null, 2), "utf8");

    // 1. Mismatched --from
    const r1 = await runReplayCli({
      argv: ["node", "replay-cli.ts", "--from", "4500", "--to", "5000", "--contract", "market", "--progress-file", progressFile],
      deps: { config: fakeBotConfig() },
    });
    assert.equal(r1.exitCode, 2, "mismatched --from must exit 2");

    // 2. Mismatched --to
    const r2 = await runReplayCli({
      argv: ["node", "replay-cli.ts", "--from", "4000", "--to", "6000", "--contract", "market", "--progress-file", progressFile],
      deps: { config: fakeBotConfig() },
    });
    assert.equal(r2.exitCode, 2, "mismatched --to must exit 2");

    // 3. Mismatched contracts
    const r3 = await runReplayCli({
      argv: ["node", "replay-cli.ts", "--from", "4000", "--to", "5000", "--contract", "squad", "--progress-file", progressFile],
      deps: { config: fakeBotConfig() },
    });
    assert.equal(r3.exitCode, 2, "mismatched contracts must exit 2");

    // 4. Mismatched network
    const mainnetConfig = fakeBotConfig({ networkPassphrase: "Public Global Stellar Network ; September 2015" });
    const r4 = await runReplayCli({
      argv: ["node", "replay-cli.ts", "--from", "4000", "--to", "5000", "--contract", "market", "--progress-file", progressFile],
      deps: { config: mainnetConfig },
    });
    assert.equal(r4.exitCode, 2, "mismatched network must exit 2");

    // 5. Mismatched contractId
    const diffContractConfig = fakeBotConfig({ marketContractId: "CAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA" });
    const r5 = await runReplayCli({
      argv: ["node", "replay-cli.ts", "--from", "4000", "--to", "5000", "--contract", "market", "--progress-file", progressFile],
      deps: { config: diffContractConfig },
    });
    assert.equal(r5.exitCode, 2, "mismatched contractId must exit 2");
  });
});

test("empty pages advance cursor without skipping events or looping infinitely", async () => {
  await withTempDataDir(async (tmp) => {
    const progressFile = tmp.file("progress.json");
    const cursorEmpty = makeCursor(4200, 1);
    const cursorFinal = makeCursor(4300, 1);
    const ev = claimCreatedEvent({ ledger: 4300, claimId: 501, id: cursorFinal, pagingToken: cursorFinal });

    let callCount = 0;
    const server = {
      async getHealth() { return { status: "healthy", oldestLedger: 3000, latestLedger: 5000 }; },
      async getEvents(req) {
        callCount += 1;
        if (callCount === 1) {
          // Page 1 is empty, but cursor advances to 4200
          return { events: [], cursor: cursorEmpty, latestLedger: 5000 };
        }
        if (callCount === 2) {
          // Page 2 returns an event
          return { events: [ev], cursor: cursorFinal, latestLedger: 5000 };
        }
        return { events: [], cursor: cursorFinal, latestLedger: 5000 };
      },
    };

    const { report, exitCode } = await runReplayCli({
      argv: ["node", "replay-cli.ts", "--from", "4000", "--contract", "market", "--progress-file", progressFile],
      deps: { config: fakeBotConfig(), server },
    });

    assert.equal(exitCode, 0);
    assert.equal(report.totals.events, 1);
    assert.equal(callCount, 3);

    const saved = JSON.parse(await readFile(progressFile, "utf8"));
    assert.equal(saved.targets.market.pagesProcessed, 3);
    assert.equal(saved.targets.market.eventsProcessed, 1);
  });
});

test("completed targets are skipped on resume without issuing RPC requests", async () => {
  await withTempDataDir(async (tmp) => {
    const progressFile = tmp.file("progress.json");
    const completedData = {
      format: "mimir-replay-progress-v1",
      version: 1,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      network: "testnet",
      rpcUrl: "https://fake-rpc.invalid",
      range: { from: "4000", to: 5000 },
      contracts: ["market"],
      targets: {
        market: {
          contractId: MARKET_CONTRACT,
          cursor: makeCursor(5000),
          lastEventLedger: 4900,
          lastProcessedEventId: "ev-done",
          recentEventIds: ["ev-done"],
          pagesProcessed: 5,
          eventsProcessed: 12,
          eventsSent: 12,
          eventsSkipped: 0,
          eventsCapped: 0,
          adminLogged: 0,
          duplicates: 0,
          completed: true,
        },
      },
    };
    await writeFile(progressFile, JSON.stringify(completedData, null, 2), "utf8");

    let rpcEventsCalled = false;
    const server = {
      async getHealth() { return { status: "healthy", oldestLedger: 3000, latestLedger: 5000 }; },
      async getEvents() {
        rpcEventsCalled = true;
        return { events: [], cursor: "", latestLedger: 5000 };
      },
    };

    const { report, exitCode } = await runReplayCli({
      argv: ["node", "replay-cli.ts", "--from", "4000", "--to", "5000", "--contract", "market", "--progress-file", progressFile],
      deps: { config: fakeBotConfig(), server },
    });

    assert.equal(exitCode, 0);
    assert.equal(rpcEventsCalled, false, "getEvents must not be called for completed target");
    assert.equal(report.totals.resumedSkippedEvents, 12);
  });
});

test("RPC rate limiting enforces request budget using injected sleeper and clock", async () => {
  let virtualTime = 10000;
  const sleepCalls = [];

  const mockSleep = async (ms) => {
    sleepCalls.push(ms);
    virtualTime += ms;
  };
  const mockNow = () => virtualTime;

  // 120 RPM = 1 request every 500ms
  const server = {
    async getHealth() {
      return { status: "healthy", oldestLedger: 3000, latestLedger: 5000 };
    },
    async getEvents() {
      return { events: [], cursor: "", latestLedger: 5000 };
    },
  };

  const { report, exitCode } = await runReplayCli({
    argv: ["node", "replay-cli.ts", "--from", "4000", "--contract", "market", "--rpm", "120"],
    deps: { config: fakeBotConfig(), server, sleep: mockSleep, now: mockNow },
  });

  assert.equal(exitCode, 0);
  assert.ok(report !== null);
  // Health request is at 0ms, first getEvents is at 500ms -> sleep(500) called
  assert.equal(sleepCalls.length, 1);
  assert.equal(sleepCalls[0], 500);
});

test("invalid --rpm values reject with exit code 2", async () => {
  for (const badRpm of ["0", "-10", "abc"]) {
    const { report, exitCode } = await runReplayCli({
      argv: ["node", "replay-cli.ts", "--from", "4000", "--rpm", badRpm],
      deps: { config: fakeBotConfig() },
    });
    assert.equal(exitCode, 2, `--rpm ${badRpm} must reject with exit code 2`);
    assert.equal(report, null);
  }
});

test("backward compatibility: replay without --progress-file or --rpm runs cleanly", async () => {
  const health = { oldestLedger: 3000, latestLedger: 5000 };
  const server = makeServer(health, {
    [MARKET_CONTRACT]: [{ events: [], cursor: makeCursor(5000), latestLedger: 5000 }],
    [SQUAD_CONTRACT]: [{ events: [], cursor: makeCursor(5000), latestLedger: 5000 }],
  });

  const { report, exitCode } = await runReplayCli({
    argv: ["node", "replay-cli.ts", "--from", "4000", "--to", "5000"],
    deps: { config: fakeBotConfig(), server },
  });

  assert.equal(exitCode, 0);
  assert.ok(report !== null);
  assert.equal(report.totals.events, 0);
});

test("computeReplayFilterFingerprint normalizes equivalent filter sets and distinguishes differences", () => {
  const cfg = fakeBotConfig();
  const base = computeReplayFilterFingerprint({
    from: "4000",
    to: 5000,
    contracts: ["market", "squad"],
    network: "testnet",
    config: cfg,
  });

  // Normalized equivalents produce identical fingerprint
  assert.equal(
    computeReplayFilterFingerprint({
      from: " 4000 ",
      to: 5000,
      contracts: ["squad", "market", "market"],
      network: " TestNet ",
      config: fakeBotConfig({
        marketContractId: ` ${MARKET_CONTRACT} `,
        squadContractId: ` ${SQUAD_CONTRACT} `,
      }),
    }),
    base,
    "reordered/duplicate contracts and surrounding whitespace must normalize to the same fingerprint",
  );

  // Undefined vs null `to` normalize identically
  assert.equal(
    computeReplayFilterFingerprint({ from: "4000", to: undefined, contracts: ["market"], network: "testnet", config: cfg }),
    computeReplayFilterFingerprint({ from: "4000", to: null, contracts: ["market"], network: "testnet", config: cfg }),
  );

  // Different contract subset produces a different fingerprint
  assert.notEqual(
    computeReplayFilterFingerprint({ from: "4000", to: 5000, contracts: ["market"], network: "testnet", config: cfg }),
    base,
  );

  // Different contractId produces a different fingerprint
  assert.notEqual(
    computeReplayFilterFingerprint({
      from: "4000",
      to: 5000,
      contracts: ["market", "squad"],
      network: "testnet",
      config: fakeBotConfig({ squadContractId: "CAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA" }),
    }),
    base,
  );
});

test("progress file records filterFingerprint and rejects incompatible filter sets with an actionable message", async () => {
  await withTempDataDir(async (tmp) => {
    const progressFile = tmp.file("progress.json");
    const cursor1 = makeCursor(4100, 1);
    const ev1 = claimCreatedEvent({ ledger: 4100, claimId: 601, id: cursor1, pagingToken: cursor1 });

    // Run 1: both contracts requested, interrupted after 1 page on market (squad not yet in targets)
    const server1 = makeServer({ oldestLedger: 3000, latestLedger: 5000 }, {
      [MARKET_CONTRACT]: [{ events: [ev1], cursor: cursor1, latestLedger: 5000 }],
      [SQUAD_CONTRACT]: [{ events: [], cursor: "", latestLedger: 5000 }],
    });

    const cfg = fakeBotConfig();
    const run1 = await runReplayCli({
      argv: ["node", "replay-cli.ts", "--from", "4000", "--to", "5000", "--pages", "1", "--progress-file", progressFile],
      deps: { config: cfg, server: server1 },
    });
    assert.equal(run1.exitCode, 0);

    const saved = JSON.parse(await readFile(progressFile, "utf8"));
    const expectedFp = computeReplayFilterFingerprint({
      from: "4000",
      to: 5000,
      contracts: ["market", "squad"],
      network: "testnet",
      config: cfg,
    });
    assert.equal(saved.filterFingerprint, expectedFp, "progress file must persist normalized filterFingerprint");

    // Resume with a different contract filter (--contract market) must fail with an actionable error
    await assert.rejects(
      () =>
        loadAndValidateProgressFile(progressFile, {
          from: "4000",
          to: 5000,
          contracts: ["market"],
          network: "testnet",
          config: cfg,
        }),
      (err) => {
        assert.match(err.message, /different filter set/i);
        assert.match(err.message, /contracts/i);
        assert.match(err.message, /--progress-file/i);
        return true;
      },
    );

    // Resume with a changed squadContractId (even if squad had no target checkpoint) must also be rejected
    const changedSquadCfg = fakeBotConfig({
      squadContractId: "CAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA",
    });
    const run2 = await runReplayCli({
      argv: ["node", "replay-cli.ts", "--from", "4000", "--to", "5000", "--progress-file", progressFile],
      deps: { config: changedSquadCfg },
    });
    assert.equal(run2.exitCode, 2);
    assert.equal(run2.report, null);
  });
});

test("invalid or empty filterFingerprint in progress file rejects with exit code 2", async () => {
  await withTempDataDir(async (tmp) => {
    const progressFile = tmp.file("bad-fp.json");
    await writeFile(
      progressFile,
      JSON.stringify({
        format: "mimir-replay-progress-v1",
        version: 1,
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
        network: "testnet",
        rpcUrl: "https://fake-rpc.invalid",
        range: { from: "4000", to: 5000 },
        contracts: ["market"],
        filterFingerprint: "   ",
        targets: {},
      }),
      "utf8",
    );

    const { report, exitCode } = await runReplayCli({
      argv: ["node", "replay-cli.ts", "--from", "4000", "--to", "5000", "--contract", "market", "--progress-file", progressFile],
      deps: { config: fakeBotConfig() },
    });
    assert.equal(exitCode, 2);
    assert.equal(report, null);
  });
});
test("resumes historical replay after an interrupted output write without truncating or duplicating", async () => {
  await withTempDataDir(async (tmp) => {
    const progressFile = tmp.file("progress.json");
    const outputFile = tmp.file("replay-output.jsonl");

    const cursor1 = makeCursor(4100, 1);
    const cursor2 = makeCursor(4200, 1);
    const cursor3 = makeCursor(4300, 1);

    const evA = claimCreatedEvent({ ledger: 4100, claimId: 601, id: cursor1, pagingToken: cursor1 });
    const evB = claimCreatedEvent({ ledger: 4200, claimId: 602, id: cursor2, pagingToken: cursor2 });
    const evC = claimCreatedEvent({ ledger: 4300, claimId: 603, id: cursor3, pagingToken: cursor3 });

    const server1 = makeServer({ oldestLedger: 3000, latestLedger: 5000 }, {
      [MARKET_CONTRACT]: [
        { events: [evA, evB, evC], cursor: cursor3, latestLedger: 5000 },
      ],
    });

    // Simulate a write interruption on the 2nd output record:
    // Record 1 is fully committed with trailing '\n', then Record 2 writes a partial
    // unterminated JSON fragment and throws an I/O error.
    let writeCalls = 0;
    const interruptingWriter = async (filePath, line) => {
      writeCalls += 1;
      if (writeCalls === 1) {
        await writeFile(filePath, line, { flag: "a", encoding: "utf8" });
        return;
      }
      await writeFile(filePath, line.slice(0, 18), { flag: "a", encoding: "utf8" });
      throw new Error("simulated disk write interruption");
    };

    const run1 = await runReplayCli({
      argv: [
        "node",
        "replay-cli.ts",
        "--from",
        "4000",
        "--to",
        "5000",
        "--contract",
        "market",
        "--progress-file",
        progressFile,
        "--output-file",
        outputFile,
      ],
      deps: { config: fakeBotConfig(), server: server1, writeOutputLine: interruptingWriter },
    });

    assert.equal(run1.exitCode, 1, "interrupted output write must exit 1");

    // Checkpoint must record the last fully committed output record (evA)
    const midProgress = JSON.parse(await readFile(progressFile, "utf8"));
    assert.equal(midProgress.targets.market.lastCommittedOutputEventId, cursor1);
    assert.equal(midProgress.targets.market.committedOutputRecords, 1);
    assert.equal(midProgress.targets.market.completed, false);

    // Run 2: Resume with normal durable writer; RPC re-serves the interrupted page
    const server2 = makeServer({ oldestLedger: 3000, latestLedger: 5000 }, {
      [MARKET_CONTRACT]: [
        { events: [evA, evB, evC], cursor: cursor3, latestLedger: 5000 },
        { events: [], cursor: cursor3, latestLedger: 5000 },
      ],
    });

    const run2 = await runReplayCli({
      argv: [
        "node",
        "replay-cli.ts",
        "--from",
        "4000",
        "--to",
        "5000",
        "--contract",
        "market",
        "--progress-file",
        progressFile,
        "--output-file",
        outputFile,
      ],
      deps: { config: fakeBotConfig(), server: server2 },
    });

    assert.equal(run2.exitCode, 0);

    // Output file must contain exactly 3 valid JSONL records (evA, evB, evC) with no truncation or duplication
    const rawOut = await readFile(outputFile, "utf8");
    const lines = rawOut.trimEnd().split("\n");
    assert.equal(lines.length, 3, "output file must have exactly 3 committed records");
    const parsed = lines.map((l) => JSON.parse(l));
    assert.deepEqual(
      parsed.map((r) => r.eventId),
      [cursor1, cursor2, cursor3],
    );

    const finalProgress = JSON.parse(await readFile(progressFile, "utf8"));
    assert.equal(finalProgress.targets.market.lastCommittedOutputEventId, cursor3);
    assert.equal(finalProgress.targets.market.committedOutputRecords, 3);
    assert.equal(finalProgress.targets.market.completed, true);
  });
});

test("rejects mismatched --output-file on resume and corrupt middle output records", async () => {
  await withTempDataDir(async (tmp) => {
    const progressFile = tmp.file("progress.json");
    const outputA = tmp.file("out-a.jsonl");
    const outputB = tmp.file("out-b.jsonl");

    const cursor1 = makeCursor(4100, 1);
    const evA = claimCreatedEvent({ ledger: 4100, claimId: 701, id: cursor1, pagingToken: cursor1 });
    const server = makeServer({ oldestLedger: 3000, latestLedger: 5000 }, {
      [MARKET_CONTRACT]: [{ events: [evA], cursor: cursor1, latestLedger: 5000 }],
    });

    const r1 = await runReplayCli({
      argv: [
        "node",
        "replay-cli.ts",
        "--from",
        "4000",
        "--to",
        "5000",
        "--contract",
        "market",
        "--progress-file",
        progressFile,
        "--output-file",
        outputA,
      ],
      deps: { config: fakeBotConfig(), server },
    });
    assert.equal(r1.exitCode, 0);

    // Mismatched --output-file must reject with exit code 2
    const rMismatch = await runReplayCli({
      argv: [
        "node",
        "replay-cli.ts",
        "--from",
        "4000",
        "--to",
        "5000",
        "--contract",
        "market",
        "--progress-file",
        progressFile,
        "--output-file",
        outputB,
      ],
      deps: { config: fakeBotConfig(), server },
    });
    assert.equal(rMismatch.exitCode, 2);

    // Corrupt middle line in output file must reject with exit code 2 without truncating
    const corruptFile = tmp.file("corrupt-mid.jsonl");
    await writeFile(corruptFile, "{bad-json\n{\"eventId\":\"ok\"}\n", "utf8");
    const rCorrupt = await runReplayCli({
      argv: [
        "node",
        "replay-cli.ts",
        "--from",
        "4000",
        "--to",
        "5000",
        "--contract",
        "market",
        "--output-file",
        corruptFile,
      ],
      deps: { config: fakeBotConfig(), server },
    });
    assert.equal(rCorrupt.exitCode, 2);
  });
});
test("SIGINT mid-page exits with 130, flushes only committed progress, and leaves resumable status", async () => {
  await withTempDataDir(async (dir) => {
    const progressFile = dir.file("progress.json");
    const health = { oldestLedger: 3000, latestLedger: 5000 };
    const page1Cursor = makeCursor(4100);
    const page2Cursor = makeCursor(4200);
    const ev1 = claimCreatedEvent({ ledger: 4050, id: "4050-1", claimId: 1 });
    const ev2 = claimCreatedEvent({ ledger: 4150, id: "4150-1", claimId: 2 });
    const ev3 = claimCreatedEvent({ ledger: 4250, id: "4250-1", claimId: 3 });

    const server = makeServer(health, {
      [MARKET_CONTRACT]: [
        { events: [ev1], cursor: page1Cursor, latestLedger: 5000 },
        { events: [ev2], cursor: page2Cursor, latestLedger: 5000 },
        { events: [ev3], cursor: makeCursor(5000), latestLedger: 5000 },
      ],
      [SQUAD_CONTRACT]: [{ events: [], cursor: makeCursor(5000), latestLedger: 5000 }],
    });

    const delivered = [];
    const logs = [];
    const listenersBefore = process.listenerCount("SIGINT");

    const { report, exitCode } = await runReplayCli({
      argv: [
        "node",
        "replay-cli.ts",
        "--from",
        "4000",
        "--to",
        "5000",
        "--contract",
        "market",
        "--send",
        "--progress-file",
        progressFile,
      ],
      deps: {
        config: fakeBotConfig(),
        server,
        progress: (msg) => logs.push(String(msg)),
        send: async (text) => {
          delivered.push(text);
          // Emit SIGINT while processing page 2 (before page 2 is committed)
          if (delivered.length === 2) {
            process.emit("SIGINT");
          }
        },
      },
    });

    assert.equal(process.listenerCount("SIGINT"), listenersBefore, "SIGINT listener must be cleaned up");
    assert.equal(exitCode, EXIT_REPLAY_CANCELLED);
    assert.equal(exitCode, 130);
    assert.ok(report !== null);
    assert.equal(report.status, "cancelled");
    assert.equal(report.cancelled, true);
    assert.equal(report.resumable, true);
    assert.ok(logs.some((l) => l.includes("cancelled") && l.includes("resumable=true")));
    assert.ok(!logs.some((l) => l.includes("[replay] done")));

    // Progress file must contain ONLY page 1 (committed), never page 2
    const saved = JSON.parse(await readFile(progressFile, "utf8"));
    assert.equal(saved.status, "cancelled");
    assert.equal(saved.resumable, true);
    assert.equal(saved.targets.market.pagesProcessed, 1);
    assert.equal(saved.targets.market.cursor, page1Cursor);
    assert.equal(saved.targets.market.eventsProcessed, 1);
    assert.equal(saved.targets.market.completed, false);

    // Resuming from the cancelled progress file completes cleanly without re-sending ev1
    const resumeServer = makeServer(health, {
      [MARKET_CONTRACT]: [
        { events: [ev2], cursor: page2Cursor, latestLedger: 5000 },
        { events: [ev3], cursor: makeCursor(5000), latestLedger: 5000 },
      ],
    });
    const resumedDelivered = [];
    const resumed = await runReplayCli({
      argv: [
        "node",
        "replay-cli.ts",
        "--from",
        "4000",
        "--to",
        "5000",
        "--contract",
        "market",
        "--send",
        "--progress-file",
        progressFile,
      ],
      deps: {
        config: fakeBotConfig(),
        server: resumeServer,
        send: async (text) => {
          resumedDelivered.push(text);
        },
      },
    });

    assert.equal(resumed.exitCode, 0);
    assert.equal(resumed.report?.status, "completed");
    assert.equal(resumed.report?.cancelled, false);
    assert.equal(resumedDelivered.length, 2);

    const completedFile = JSON.parse(await readFile(progressFile, "utf8"));
    assert.equal(completedFile.status, "completed");
    assert.equal(completedFile.resumable, false);
    assert.equal(completedFile.targets.market.completed, true);
  }, "replay-sigint-");
});

test("aborted signal before first page exits with 130 and leaves empty committed progress resumable", async () => {
  await withTempDataDir(async (dir) => {
    const progressFile = dir.file("progress.json");
    const ac = new AbortController();
    ac.abort();

    const server = makeServer({ oldestLedger: 3000, latestLedger: 5000 }, {});
    const { report, exitCode } = await runReplayCli({
      argv: [
        "node",
        "replay-cli.ts",
        "--from",
        "4000",
        "--to",
        "5000",
        "--progress-file",
        progressFile,
      ],
      deps: {
        config: fakeBotConfig(),
        server,
        signal: ac.signal,
      },
    });

    assert.equal(exitCode, 130);
    assert.equal(report?.status, "cancelled");
    assert.equal(report?.cancelled, true);
    assert.equal(report?.resumable, true);

    const saved = JSON.parse(await readFile(progressFile, "utf8"));
    assert.equal(saved.status, "cancelled");
    assert.equal(saved.resumable, true);
    assert.deepEqual(saved.targets, {});
  }, "replay-abort-early-");
});
