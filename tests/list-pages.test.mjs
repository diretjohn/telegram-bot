import assert from "node:assert/strict";
import test from "node:test";

import {
  formatMarkdownListPages,
  TELEGRAM_MAX_MESSAGE_LENGTH,
} from "../dist/notifications/format.js";
import {
  closingSoonMessage,
  closingSoonMessages,
} from "../dist/notifications/closing-soon.js";
import {
  leaderboardMessage,
  leaderboardMessages,
} from "../dist/notifications/leaderboard.js";

const nowSec = 1_700_000_000;
const nowMs = nowSec * 1000;
const RESERVED = new Set("_*[]()~`>#+-=|{}.!\\");

/** Synthetic squad markets whose questions are dense with MarkdownV2 reserved characters. */
function markets(count, questionLength = 200) {
  const noisy = "Will *BTC* close > $100_000.00 (UTC) [Q4] on #stellar! ~ok? ";
  return Array.from({ length: count }, (_, i) => ({
    marketId: i + 1,
    deadline: nowSec + 60 * (i + 1),
    question: noisy.repeat(Math.ceil(questionLength / noisy.length)).slice(0, questionLength),
    captain: "GCAPTAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA",
    feeBps: 100,
  }));
}

function leaderboardRows(count) {
  return Array.from({ length: count }, (_, i) => {
    const address = `G${String(i).padStart(4, "0")}${"A".repeat(51)}`;
    return {
      challenger: address,
      address,
      net: BigInt(count - i) * 12_345_678n,
      stake: 10_000_000n,
      wins: i % 3,
    };
  });
}

/**
 * Structural MarkdownV2 check: every `\` escapes a reserved character (so no
 * escape is cut in half) and every `*`, `_` and `` ` `` entity opened on the
 * page is closed on the same page (so no entity is cut in half).
 */
function assertWellFormedMarkdownV2(page, label) {
  let inCode = false;
  let bold = false;
  let italic = false;
  for (let i = 0; i < page.length; i += 1) {
    const ch = page[i];
    if (ch === "\\") {
      const next = page[i + 1];
      assert.ok(next !== undefined, `${label}: page ends on a lone backslash`);
      assert.ok(RESERVED.has(next), `${label}: backslash escapes non-reserved ${JSON.stringify(next)}`);
      i += 1;
      continue;
    }
    if (ch === "`") inCode = !inCode;
    else if (!inCode && ch === "*") bold = !bold;
    else if (!inCode && ch === "_") italic = !italic;
  }
  assert.ok(!inCode, `${label}: unclosed code span`);
  assert.ok(!bold, `${label}: unclosed bold entity`);
  assert.ok(!italic, `${label}: unclosed italic entity`);
}

/** Rows of a rendered page: everything after the title and blank line. */
function pageRows(page) {
  return page.split("\n").slice(2);
}

test("closingSoonMessages: a list that fits is one page identical to closingSoonMessage", () => {
  const input = markets(3);
  assert.deepEqual(closingSoonMessages(input, nowMs), [closingSoonMessage(input, nowMs)]);
});

test("closingSoonMessages: empty input keeps the existing empty notice", () => {
  assert.deepEqual(closingSoonMessages([], nowMs), [closingSoonMessage([], nowMs)]);
  assert.deepEqual(closingSoonMessages(null, nowMs), [closingSoonMessage([], nowMs)]);
});

test("closingSoonMessages: an oversized list becomes bounded, titled, well-formed pages", () => {
  const input = markets(80);
  const unbounded = closingSoonMessage(input, nowMs);
  assert.ok(unbounded.length > TELEGRAM_MAX_MESSAGE_LENGTH, "fixture must exceed the limit");

  const pages = closingSoonMessages(input, nowMs);
  assert.ok(pages.length > 1);
  pages.forEach((page, index) => {
    const label = `page ${index + 1}`;
    assert.ok(page.length <= TELEGRAM_MAX_MESSAGE_LENGTH, `${label} is ${page.length} chars`);
    assert.ok(
      page.startsWith(`🔔 *Squad markets closing soon* \\(${index + 1}/${pages.length}\\)\n\n`),
      `${label} repeats the title with a page counter`,
    );
    assertWellFormedMarkdownV2(page, label);
  });

  // Every row survives exactly once, in order, and is never split across pages.
  assert.deepEqual(pages.flatMap(pageRows), pageRows(unbounded));
});

test("closingSoonMessages: no maxLength cuts an escape or entity in half", () => {
  const input = markets(6, 120);
  const rows = pageRows(closingSoonMessage(input, nowMs));
  const longestRow = Math.max(...rows.map((row) => row.length));
  const full = closingSoonMessage(input, nowMs).length;

  // Sweep every budget from the smallest that fits a header plus one row up to
  // the full length, so the split point lands on every possible offset.
  const minimum = longestRow + "🔔 *Squad markets closing soon* \\(6/6\\)\n\n".length;
  for (let maxLength = minimum; maxLength <= full; maxLength += 1) {
    const pages = closingSoonMessages(input, nowMs, { maxLength });
    for (const [index, page] of pages.entries()) {
      const label = `maxLength ${maxLength}, page ${index + 1}`;
      assert.ok(page.length <= maxLength, `${label} is ${page.length} chars`);
      assertWellFormedMarkdownV2(page, label);
    }
    assert.deepEqual(pages.flatMap(pageRows), rows, `maxLength ${maxLength} keeps every row whole`);
  }
});

test("closingSoonMessages: exact-fit boundary stays one page; one char less pages", () => {
  const input = markets(4);
  const single = closingSoonMessage(input, nowMs);
  assert.deepEqual(closingSoonMessages(input, nowMs, { maxLength: single.length }), [single]);
  const paged = closingSoonMessages(input, nowMs, { maxLength: single.length - 1 });
  assert.ok(paged.length > 1);
  for (const page of paged) assert.ok(page.length <= single.length - 1);
});

test("closingSoonMessages: a budget too small for one whole row throws instead of cutting it", () => {
  const input = markets(4);
  const longestRow = Math.max(...pageRows(closingSoonMessage(input, nowMs)).map((r) => r.length));
  const header = "🔔 *Squad markets closing soon* \\(4/4\\)\n\n".length;
  assert.ok(closingSoonMessages(input, nowMs, { maxLength: header + longestRow }).length > 1);
  assert.throws(
    () => closingSoonMessages(input, nowMs, { maxLength: header + longestRow - 1 }),
    /cannot fit the page header and a complete row/,
  );
  assert.throws(() => closingSoonMessages(input, nowMs, { maxLength: 0 }), RangeError);
});

test("closingSoonMessage: line breaks in a question stay on the market's row", () => {
  const [market] = markets(1);
  const message = closingSoonMessage(
    [{ ...market, question: "First line\n*2.* fake row\r\nthird" }],
    nowMs,
  );
  const rows = pageRows(message);
  assert.equal(rows.length, 1);
  assert.match(rows[0], /First line \\\*2\\\.\\\* fake row third/);
});

test("closingSoonMessages: maxRows caps the list with an overflow line", () => {
  const input = markets(30);
  const [page, ...rest] = closingSoonMessages(input, nowMs, { maxRows: 5 });
  assert.equal(rest.length, 0);
  const rows = pageRows(page);
  assert.equal(rows.length, 6);
  assert.match(rows[0], /^\*\\#1\*/);
  assert.match(rows[4], /^\*\\#5\*/);
  assert.equal(rows[5], "_…and 25 more_");
  assertWellFormedMarkdownV2(page, "capped page");

  // A cap at or above the row count adds nothing.
  assert.deepEqual(closingSoonMessages(input, nowMs, { maxRows: 30 }), closingSoonMessages(input, nowMs));
  assert.throws(() => closingSoonMessages(input, nowMs, { maxRows: -1 }), RangeError);
  assert.throws(() => closingSoonMessages(input, nowMs, { maxRows: 1.5 }), RangeError);
});

test("leaderboardMessages: a short ranking is unchanged; empty keeps the notice", () => {
  const rows = leaderboardRows(3);
  assert.deepEqual(leaderboardMessages(rows), [leaderboardMessage(rows)]);
  assert.deepEqual(leaderboardMessages([]), [leaderboardMessage([])]);
  assert.deepEqual(leaderboardMessages(null), [leaderboardMessage(null)]);
});

test("leaderboardMessages: an oversized ranking pages whole rows and keeps rank numbers", () => {
  const rows = leaderboardRows(120);
  const unbounded = leaderboardMessage(rows);
  assert.ok(unbounded.length > TELEGRAM_MAX_MESSAGE_LENGTH, "fixture must exceed the limit");

  const pages = leaderboardMessages(rows);
  assert.ok(pages.length > 1);
  let expectedRank = 1;
  pages.forEach((page, index) => {
    const label = `page ${index + 1}`;
    assert.ok(page.length <= TELEGRAM_MAX_MESSAGE_LENGTH, `${label} is ${page.length} chars`);
    assert.ok(page.startsWith(`🏆 *Challenger Leaderboard* \\(${index + 1}/${pages.length}\\)\n\n`));
    assertWellFormedMarkdownV2(page, label);
    for (const row of pageRows(page)) {
      assert.ok(row.startsWith(`${expectedRank}\\. \``), `${label}: rank ${expectedRank} in order`);
      expectedRank += 1;
    }
  });
  assert.equal(expectedRank, 121);
  assert.deepEqual(pages.flatMap(pageRows), pageRows(unbounded));
});

test("leaderboardMessages: maxRows shows the top N and counts the rest", () => {
  const pages = leaderboardMessages(leaderboardRows(50), { maxRows: 10 });
  assert.equal(pages.length, 1);
  const rows = pageRows(pages[0]);
  assert.equal(rows.length, 11);
  assert.match(rows[9], /^10\\\. /);
  assert.equal(rows[10], "_…and 40 more_");
});

test("formatMarkdownListPages: rejects multi-line rows rather than splitting one", () => {
  assert.throws(() => formatMarkdownListPages("*T*", ["ok", "two\nlines"]), /single lines/);
});
