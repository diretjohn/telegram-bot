/**
 * Focused tests for `/fees`: operator-only summary of fee events in the
 * retained event window, including the covered ledger range.
 */

import assert from "node:assert/strict";
import test from "node:test";

import { COMMANDS, RecentEventStore, helpDetailMessage, registerCommandHandlers } from "../dist/bot.js";
import { commandModule } from "../dist/commands/index.js";
import { feeEventsFromRetained, retainedLedgerRange } from "../dist/commands/fees.js";
import { COMMAND_DESCRIPTIONS, messagesFor } from "../dist/i18n.js";

function baseConfig(overrides = {}) {
  return {
    marketContractId: "C" + "A".repeat(55),
    squadContractId: "C" + "B".repeat(55),
    rpcUrl: "https://example.invalid/rpc",
    horizonUrl: "https://example.invalid/horizon",
    networkPassphrase: "Test SDF Network ; September 2015",
    explorerBaseUrl: "https://example.invalid/explorer",
    botToken: "123456789:TEST-ONLY-TOKEN-NEVER-USE",
    chatId: "-1001234567890",
    allowedChatIds: [],
    operatorTelegramUserId: "42",
    pollIntervalMs: 30_000,
    startLookbackLedgers: 60,
    cursorFile: "/tmp/unused-cursor.json",
    maxNotificationsPerCycle: 20,
    healthHost: "127.0.0.1",
    healthPort: 0,
    healthStaleMs: 90_000,
    channelPreviewMode: false,
    ...overrides,
  };
}

function baseStatus(overrides = {}) {
  return {
    running: true,
    paused: false,
    stopping: false,
    startedAt: 1,
    cycles: 1,
    lastPollAt: 1000,
    lastSuccessAt: 1000,
    latestLedger: 5000,
    oldestLedger: 4000,
    notificationsSent: 0,
    notificationsFailed: 0,
    notificationsDropped: 0,
    eventsSkipped: 0,
    eventsDeduplicated: 0,
    pagesScanned: 1,
    emptyPages: 0,
    lastCyclePages: 1,
    lastCycleEmptyPages: 0,
    consecutiveFailures: 0,
    lastError: null,
    chainClockAt: null,
    cursorRewinds: 0,
    restartGaps: 0,
    lastRestartGap: null,
    targets: [],
    ...overrides,
  };
}

/** A bot-shaped recorder: captures commands and callback filters. */
function recorder() {
  const handlers = new Map();
  return {
    handlers,
    bot: {
      command: (name, handler) => handlers.set(name, handler),
      callbackQuery: () => {},
    },
  };
}

function commandCtx({ text = "/fees", chatId = -1001234567890, userId = 42 } = {}) {
  const replies = [];
  return {
    replies,
    ctx: {
      from: { id: userId },
      chat: { id: chatId },
      message: { text },
      update: { update_id: 1 },
      reply: async (...args) => replies.push(args),
    },
  };
}

function makeFeeClaimedEvent(ledger, amount, recipient) {
  return {
    source: "market",
    contractId: "C" + "A".repeat(55),
    version: "v1",
    ledger,
    txHash: `tx_${ledger}_fee`,
    at: 1_700_000_000 + ledger,
    eventId: `${String(ledger).padStart(7, "0")}-00000001`,
    eventType: "contract",
    transactionIndex: 0,
    operationIndex: 0,
    inSuccessfulContractCall: true,
    payload: {
      name: "fee_claimed",
      recipient,
      amount,
    },
  };
}

function makeSquadFeesClaimedEvent(ledger, amount, recipient) {
  return {
    source: "squad",
    contractId: "C" + "B".repeat(55),
    version: "v1",
    ledger,
    txHash: `tx_squad_${ledger}_fee`,
    at: 1_700_000_000 + ledger,
    eventId: `${String(ledger).padStart(7, "0")}-00000002`,
    eventType: "contract",
    transactionIndex: 0,
    operationIndex: 0,
    inSuccessfulContractCall: true,
    payload: {
      name: "fees_claimed",
      recipient,
      amount,
    },
  };
}


const RECIPIENT_A = "GA7QYNF7SOWQ3GLR2BGMZEHXAVIRZA4KVWLTJJFC7MGXUA74P7UJVAAA";
const RECIPIENT_B = "GB7QYNF7SOWQ3GLR2BGMZEHXAVIRZA4KVWLTJJFC7MGXUA74P7UJVBBB";

function claimCreatedEvent(ledger) {
  return {
    source: "market",
    contractId: "C" + "A".repeat(55),
    version: "v1",
    ledger,
    txHash: `tx_${ledger}_001`,
    at: 1_700_000_000 + ledger,
    eventId: `${ledger}-00000001`,
    eventType: "contract",
    transactionIndex: 0,
    operationIndex: 0,
    inSuccessfulContractCall: true,
    payload: { name: "claim_created", claimId: 1, creator: "G" + "C".repeat(55), category: "crypto" },
  };
}

async function runFees(store, { userId = 42 } = {}) {
  const { handlers, bot } = recorder();
  registerCommandHandlers(bot, {
    config: baseConfig(),
    status: () => baseStatus(),
    recentEvents: () => store.list(),
    pause: () => "paused",
    resume: () => "resumed",
  });
  const handler = handlers.get("fees");
  assert.ok(handler, "/fees handler should exist");
  const ctx = commandCtx({ text: "/fees", userId });
  await handler(ctx.ctx);
  return ctx.replies;
}

test("fees command is registered and operator-only", () => {
  const mod = commandModule("fees");
  assert.ok(mod, "/fees is registered");
  assert.equal(mod.command, "fees");
  assert.equal(mod.operatorOnly, true);
  assert.ok(COMMANDS.some((c) => c.command === "fees"));
});

test("feeEventsFromRetained keeps only fee_claimed and fees_claimed with their stroop amounts", () => {
  const store = new RecentEventStore(100);
  store.record([
    claimCreatedEvent(900),
    makeFeeClaimedEvent(1000, 12_500_000n, RECIPIENT_A),
    makeSquadFeesClaimedEvent(2000, 8_000_000n, RECIPIENT_B),
  ]);
  const events = feeEventsFromRetained(store.list());
  assert.deepEqual(
    events.map((e) => [e.kind, e.amount]).sort((a, b) => Number(a[1] - b[1])),
    [["squad", 8_000_000n], ["market", 12_500_000n]],
  );
});

test("retainedLedgerRange spans the whole retained window, or null when empty", () => {
  const store = new RecentEventStore(100);
  assert.equal(retainedLedgerRange(store.list()), null);
  store.record([claimCreatedEvent(900), makeFeeClaimedEvent(3000, 1n, RECIPIENT_A)]);
  assert.deepEqual(retainedLedgerRange(store.list()), { from: 900, to: 3000 });
});

test("/fees with fee events shows totals, count and the covered ledger range", async () => {
  const store = new RecentEventStore(100);
  store.record([
    makeFeeClaimedEvent(1000, 12_500_000n, RECIPIENT_A),
    makeSquadFeesClaimedEvent(2000, 8_000_000n, RECIPIENT_B),
    makeFeeClaimedEvent(3000, 5_000_000n, RECIPIENT_A),
  ]);
  const replies = await runFees(store);
  assert.equal(replies.length, 1);
  const [text, options] = replies[0];
  assert.equal(options?.parse_mode, "MarkdownV2");
  assert.match(text, /\*Fee summary\*/);
  assert.match(text, /\*Total:\* 2\\\.5500000/, "2.55 USDC total, escaped");
  assert.match(text, /\*Events:\* 3/);
  assert.match(text, /Covers ledgers 1000–3000 \\\(3 retained events\\\)/);
});

test("/fees with no fee events still reports the covered range (boundary)", async () => {
  const store = new RecentEventStore(20);
  store.record([claimCreatedEvent(5000)]);
  const [[text]] = await runFees(store);
  assert.match(text, /No fees in window\\\./);
  assert.match(text, /Covers ledgers 5000–5000 \\\(1 retained events\\\)/);
});

test("/fees with an empty retained window says nothing has been observed", async () => {
  const [[text]] = await runFees(new RecentEventStore(20));
  assert.match(text, /No retained events yet/);
});

test("/fees silences non-operators", async () => {
  const store = new RecentEventStore(20);
  store.record([claimCreatedEvent(5000)]);
  assert.equal((await runFees(store, { userId: 99 })).length, 0, "non-operator gets no reply");
  assert.equal((await runFees(store, { userId: 42 })).length, 1, "operator gets a reply");
});

test("fees has help detail and EN/ES descriptions", () => {
  const detail = helpDetailMessage("fees");
  assert.ok(detail.includes("/fees"));
  assert.ok(typeof COMMAND_DESCRIPTIONS.fees === "string" && COMMAND_DESCRIPTIONS.fees.length > 0);
  const es = messagesFor("es").commandDescriptions?.fees;
  assert.ok(typeof es === "string" && es.length > 0);
});
