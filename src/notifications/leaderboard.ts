/**
 * Leaderboard notification message formatting.
 *
 * Formats a ranking of challengers by net winnings for Telegram in MarkdownV2.
 * `leaderboardMessages` bounds the output to Telegram's 4096-character limit
 * by paging whole rows through `formatMarkdownListPages`.
 */

import { formatUsdc, shortAddress } from "../stellar/decode.js";
import {
  escapeMd,
  formatMarkdownListPages,
  singleLine,
  type MarkdownListPagesOptions,
} from "./format.js";
import type { LeaderboardRow } from "../stellar/leaderboard.js";

type LeaderboardInputRow =
  | LeaderboardRow
  | { challenger?: string; address?: string; stake?: bigint; net?: bigint; wins?: number };

const LEADERBOARD_TITLE = "🏆 *Challenger Leaderboard*";
const LEADERBOARD_EMPTY = `${LEADERBOARD_TITLE}\n\nNo settlements recorded\\.`;

function leaderboardRows(rows: readonly LeaderboardInputRow[]): string[] {
  return rows.map((row, index) => {
    const address = row.address ?? row.challenger ?? "unknown";
    const shortAddr = escapeMd(singleLine(shortAddress(address)));
    const net = escapeMd(`${formatUsdc(BigInt(row.net ?? 0n))} USDC`);
    const stake = escapeMd(`${formatUsdc(BigInt(row.stake ?? 0n))} USDC`);
    const wins = Number(row.wins ?? 0);
    const winsLabel = `${wins} win${wins === 1 ? "" : "s"}`;
    return `${index + 1}\\. \`${shortAddr}\` — net *${net}* · ${escapeMd(winsLabel)} · staked ${stake}`;
  });
}

/**
 * Format a ranking of challengers into a single MarkdownV2 Telegram message.
 *
 * Uses `shortAddress` for readable account identities and `formatUsdc` for
 * 7-decimal USDC amounts. All dynamic values are safely escaped with `escapeMd`.
 * The result is not bounded; use {@link leaderboardMessages} to send.
 */
export function leaderboardMessage(rows?: readonly LeaderboardInputRow[] | null): string {
  if (!rows || rows.length === 0) return LEADERBOARD_EMPTY;
  return [LEADERBOARD_TITLE, "", ...leaderboardRows(rows)].join("\n");
}

/**
 * The ranking as one or more Telegram-bounded MarkdownV2 pages, sent in order.
 *
 * Returns `[leaderboardMessage(rows)]` unchanged when it fits. Otherwise each
 * page repeats the title with a `(page/total)` counter and holds whole rows;
 * ranks keep counting across pages. `options.maxRows` caps the ranking with an
 * `…and N more` line instead.
 */
export function leaderboardMessages(
  rows?: readonly LeaderboardInputRow[] | null,
  options: MarkdownListPagesOptions = {},
): string[] {
  if (!rows || rows.length === 0) return [LEADERBOARD_EMPTY];
  return formatMarkdownListPages(LEADERBOARD_TITLE, leaderboardRows(rows), options);
}
