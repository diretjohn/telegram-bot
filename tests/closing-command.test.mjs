import assert from "node:assert/strict";
import test from "node:test";

import { createBot } from "../dist/bot.js";
import {
  CLOSING_USAGE_MESSAGE,
  DEFAULT_CLOSING_HORIZON_SEC,
  MAX_CLOSING_HORIZON_SEC,
  MAX_CLOSING_MARKETS,
  MIN_CLOSING_HORIZON_SEC,
  closingCommandMessage,
  parseClosingHorizon,
} from "../dist/commands/closing.js";
import { RecentEventStore } from "../dist/commands/events.js";
import { closingSoonMessage } from "../dist/notifications/closing-soon.js";

const NOW_SEC = 1_700_000_000;
const NOW_MS = NOW_SEC * 1000;
const SQUAD = "C".padEnd(56, "S");
const HOUR = 3600;

let ledger = 1000;
function squadEvent(payload, overrides = {}) {
  ledger += 1;
  return {
    source: "squad",
    contractId: SQUAD,
    version: "v1",
    ledger,
    txHash: String(ledger).padStart(64, "0"),
    at: NOW_SEC,
    eventId: `${ledger}-0`,
    eventType: "contract",
    transactionIndex: 0,
    operationIndex: 0,
    inSuccessfulContractCall: true,
    payload,
    ...overrides,
  };
}

function created(marketId, deadline, question = `Market ${marketId}?`) {
  return squadEvent({
    name: "market_created",
    marketId,
    captain: "G".padEnd(56, "A"),
    deadline,
    feeBps: 100,
    question,
  });
}

function resolved(marketId) {
  return squadEvent({ name: "resolved", marketId, result: 1, poolA: 0n, poolB: 0n });
}

// ── parseClosingHorizon ──────────────────────────────────────────────────────

test("parseClosingHorizon defaults to 24h with no argument", () => {
  for (const text of [undefined, null, "", "   ", "/closing", "/closing@mimir_test_bot", "/closing   "]) {
    assert.deepEqual(parseClosingHorizon(text), {
      ok: true,
      horizonSec: DEFAULT_CLOSING_HORIZON_SEC,
      label: "24h",
    });
  }
});

test("parseClosingHorizon accepts minutes, hours, days and bare hours", () => {
  const cases = [
    ["/closing 90m", 90 * 60, "90m"],
    ["/closing 6h", 6 * HOUR, "6h"],
    ["/closing 2d", 2 * 86400, "2d"],
    ["/closing 12", 12 * HOUR, "12h"],
    ["/closing@mimir_test_bot 3H", 3 * HOUR, "3h"],
    ["6h", 6 * HOUR, "6h"],
    ["/closing 006h", 6 * HOUR, "6h"],
  ];
  for (const [text, horizonSec, label] of cases) {
    assert.deepEqual(parseClosingHorizon(text), { ok: true, horizonSec, label }, text);
  }
});

test("parseClosingHorizon accepts the exact bounds", () => {
  assert.deepEqual(parseClosingHorizon("/closing 1m"), {
    ok: true,
    horizonSec: MIN_CLOSING_HORIZON_SEC,
    label: "1m",
  });
  assert.deepEqual(parseClosingHorizon("/closing 7d"), {
    ok: true,
    horizonSec: MAX_CLOSING_HORIZON_SEC,
    label: "7d",
  });
  assert.deepEqual(parseClosingHorizon("/closing 168h"), {
    ok: true,
    horizonSec: MAX_CLOSING_HORIZON_SEC,
    label: "168h",
  });
});

test("parseClosingHorizon rejects invalid and out-of-range horizons", () => {
  for (const text of [
    "/closing 0",
    "/closing 0m",
    "/closing 0d",
    "/closing -1h",
    "/closing 1.5h",
    "/closing 8d",
    "/closing 169h",
    "/closing 10081m",
    "/closing 999999d",
    "/closing 1234567h",
    "/closing 6 h",
    "/closing 6h 2d",
    "/closing 6s",
    "/closing 6w",
    "/closing h",
    "/closing abc",
    "/closing ../etc",
    "/closing ٣h",
  ]) {
    assert.deepEqual(parseClosingHorizon(text), { ok: false }, text);
  }
});

// ── closingCommandMessage ────────────────────────────────────────────────────

test("closingCommandMessage lists open markets inside the horizon, soonest first", () => {
  const events = [
    created(1, NOW_SEC + 5 * HOUR, "Later one"),
    created(2, NOW_SEC + 30 * 60, "Sooner one"),
    created(3, NOW_SEC + 30 * HOUR, "Outside 24h"),
    created(4, NOW_SEC - 60, "Already ended"),
    created(5, NOW_SEC + HOUR, "Resolved early"),
    resolved(5),
  ];
  const text = closingCommandMessage(events, NOW_MS, DEFAULT_CLOSING_HORIZON_SEC, "24h");
  assert.equal(
    text,
    "🔔 *Squad markets closing within 24h*\n\n" +
      "*\\#2* — Sooner one · closes in 30m \\(2023\\-11\\-14T22:43:20\\.000Z\\)\n" +
      "*\\#1* — Later one · closes in 5h \\(2023\\-11\\-15T03:13:20\\.000Z\\)",
  );
});

test("closingCommandMessage uses the injected clock and the selected horizon", () => {
  const events = [created(7, NOW_SEC + 3 * HOUR), created(8, NOW_SEC + 26 * HOUR)];

  assert.match(closingCommandMessage(events, NOW_MS, 2 * HOUR, "2h"), /No markets closing in this window/);
  assert.match(closingCommandMessage(events, NOW_MS, 3 * HOUR, "3h"), /\\#7/);

  const week = closingCommandMessage(events, NOW_MS, MAX_CLOSING_HORIZON_SEC, "7d");
  assert.match(week, /\\#7.*closes in 3h .*\n.*\\#8.*closes in 1d 2h /s);

  // Moving the clock forward changes the countdown and drops passed deadlines.
  const later = closingCommandMessage(events, NOW_MS + 4 * HOUR * 1000, MAX_CLOSING_HORIZON_SEC, "7d");
  assert.doesNotMatch(later, /\\#7/);
  assert.match(later, /\\#8.*closes in 22h/);
});

test("closingCommandMessage boundary: deadline exactly at the horizon is included, one second past is not", () => {
  const events = [created(1, NOW_SEC + HOUR), created(2, NOW_SEC + HOUR + 1), created(3, NOW_SEC)];
  const text = closingCommandMessage(events, NOW_MS, HOUR, "1h");
  assert.match(text, /\\#1/);
  assert.doesNotMatch(text, /\\#2/);
  assert.doesNotMatch(text, /\\#3/);
});

test("closingCommandMessage reports an empty window", () => {
  assert.equal(
    closingCommandMessage([], NOW_MS, 6 * HOUR, "6h"),
    "🔔 *Squad markets closing within 6h*\n\nNo markets closing in this window\\.",
  );
});

test("closingCommandMessage caps the list and counts the rest", () => {
  const events = Array.from({ length: MAX_CLOSING_MARKETS + 3 }, (_, i) =>
    created(i + 1, NOW_SEC + (i + 1) * 60),
  );
  const text = closingCommandMessage(events, NOW_MS, DEFAULT_CLOSING_HORIZON_SEC, "24h");
  const marketLines = text.split("\n").filter((line) => line.startsWith("*\\#"));
  assert.equal(marketLines.length, MAX_CLOSING_MARKETS);
  assert.ok(text.endsWith("\n…and 3 more\\."), text);
});

test("closingCommandMessage escapes crafted questions", () => {
  const text = closingCommandMessage(
    [created(9, NOW_SEC + HOUR, "*bold* [x](https://evil.example) _y_")],
    NOW_MS,
    DEFAULT_CLOSING_HORIZON_SEC,
    "24h",
  );
  assert.match(text, /\\\*bold\\\* \\\[x\\\]\\\(https:\/\/evil\\\.example\\\) \\_y\\_/);
});

test("closingSoonMessage keeps its original heading without a horizon label", () => {
  assert.equal(
    closingSoonMessage([], NOW_MS),
    "🔔 *Squad markets closing soon*\n\nNo markets closing in this window\\.",
  );
});

// ── RecentEventStore retention ───────────────────────────────────────────────

test("RecentEventStore retains squad market lifecycle events for /closing", () => {
  const store = new RecentEventStore(10);
  const other = squadEvent({ name: "bet_placed", marketId: 1, bettor: "G".padEnd(56, "B"), side: 0, amount: 5n });
  const a = created(1, NOW_SEC + HOUR);
  const b = resolved(1);
  store.record([a, other, b]);
  assert.deepEqual(store.squadMarketEvents(), [a, b]);
  assert.deepEqual(store.claimEvents(), []);

  store.clear();
  assert.deepEqual(store.squadMarketEvents(), []);
});

test("RecentEventStore evicts squad events with the shared window", () => {
  const store = new RecentEventStore(2);
  const first = created(1, NOW_SEC + HOUR);
  const second = created(2, NOW_SEC + HOUR);
  const third = created(3, NOW_SEC + HOUR);
  store.record([first, second, third]);
  assert.deepEqual(store.squadMarketEvents(), [second, third]);
});

// ── Registered /closing command ──────────────────────────────────────────────

const BOT_INFO = {
  id: 1,
  is_bot: true,
  first_name: "Mimir",
  username: "mimir_test_bot",
  can_join_groups: true,
  can_read_all_group_messages: false,
  supports_inline_queries: false,
};
const CHAT_ID = -1001234567890;

function fakeConfig(overrides = {}) {
  return {
    botToken: "123456789:TEST-ONLY-TOKEN-NEVER-USE",
    chatId: String(CHAT_ID),
    chatIds: [String(CHAT_ID)],
    allowedChatIds: [],
    marketContractId: "C".padEnd(56, "M"),
    squadContractId: SQUAD,
    rpcUrl: "https://example.invalid/rpc",
    horizonUrl: "https://example.invalid/horizon",
    networkPassphrase: "Test SDF Network ; September 2015",
    pollIntervalMs: 30_000,
    startLookbackLedgers: 60,
    cursorFile: "/tmp/unused-cursor.json",
    maxNotificationsPerCycle: 20,
    ...overrides,
  };
}

function commandUpdate(text, { updateId = 1, chatId = CHAT_ID } = {}) {
  const spaceIndex = text.indexOf(" ");
  return {
    update_id: updateId,
    message: {
      message_id: updateId,
      date: 0,
      chat: { id: chatId, type: "supergroup" },
      from: { id: 99, is_bot: false, first_name: "Reader" },
      text,
      entities: [{ type: "bot_command", offset: 0, length: spaceIndex === -1 ? text.length : spaceIndex }],
    },
  };
}

function harness({ config = fakeConfig(), events = [], now = () => NOW_MS, withSquadEvents = true } = {}) {
  const bot = createBot({
    config,
    status: () => ({ targets: [] }),
    pause: () => "paused",
    resume: () => "resumed",
    botInfo: BOT_INFO,
    now,
    ...(withSquadEvents ? { recentSquadEvents: () => events } : {}),
  });
  const sent = [];
  bot.api.config.use((prev, method, payload, signal) => {
    if (method === "sendMessage") {
      sent.push(payload);
      return Promise.resolve({ ok: true, result: { message_id: sent.length } });
    }
    if (method === "setMyCommands") return Promise.resolve({ ok: true, result: true });
    return prev(method, payload, signal);
  });
  return { bot, sent };
}

test("/closing replies with retained markets using the injected clock", async () => {
  const { bot, sent } = harness({
    events: [created(4, NOW_SEC + 2 * HOUR, "Rain tomorrow?"), created(5, NOW_SEC + 3 * 86400)],
  });
  await bot.handleUpdate(commandUpdate("/closing 6h"));
  assert.equal(sent.length, 1);
  assert.equal(sent[0].parse_mode, "MarkdownV2");
  assert.equal(
    sent[0].text,
    "🔔 *Squad markets closing within 6h*\n\n*\\#4* — Rain tomorrow? · closes in 2h \\(2023\\-11\\-15T00:13:20\\.000Z\\)",
  );

  await bot.handleUpdate(commandUpdate("/closing 4d", { updateId: 2 }));
  assert.match(sent[1].text, /\\#4[\s\S]*\\#5\* — Market 5\? · closes in 3d/);
});

test("/closing replies with usage for an invalid horizon", async () => {
  const { bot, sent } = harness({ events: [created(4, NOW_SEC + HOUR)] });
  await bot.handleUpdate(commandUpdate("/closing 30d"));
  await bot.handleUpdate(commandUpdate("/closing soon", { updateId: 2 }));
  assert.equal(sent.length, 2);
  assert.equal(sent[0].text, CLOSING_USAGE_MESSAGE);
  assert.equal(sent[1].text, CLOSING_USAGE_MESSAGE);
  assert.match(CLOSING_USAGE_MESSAGE, /\/closing \[horizon\]/);
});

test("/closing without a squad event source reports an empty window", async () => {
  const { bot, sent } = harness({ withSquadEvents: false });
  await bot.handleUpdate(commandUpdate("/closing"));
  assert.equal(
    sent[0].text,
    "🔔 *Squad markets closing within 24h*\n\nNo markets closing in this window\\.",
  );
});

test("/closing is gated by the chat allowlist", async () => {
  const { bot, sent } = harness({
    config: fakeConfig({ allowedChatIds: [String(CHAT_ID)] }),
    events: [created(4, NOW_SEC + HOUR)],
  });
  await bot.handleUpdate(commandUpdate("/closing", { chatId: -100777 }));
  assert.ok(sent.every((m) => !/closing within/.test(m.text)));
  await bot.handleUpdate(commandUpdate("/closing", { updateId: 2 }));
  assert.match(sent.at(-1).text, /closing within 24h/);
});
