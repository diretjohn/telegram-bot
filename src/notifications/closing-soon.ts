/**
 * "Squad markets closing soon" notification message.
 *
 * Pure, time-injected: `nowMs` is a parameter, never wall clock. Questions are
 * clipped, flattened to one line and MarkdownV2-escaped before interpolation
 * so a crafted remote string cannot break Telegram's parser or the row layout.
 *
 * `closingSoonMessages` bounds the output to Telegram's 4096-character limit:
 * it pages whole rows through `formatMarkdownListPages` (which uses the shared
 * `splitTelegramMessage`), so no escape or entity is ever cut in half.
 */

import {
  clip,
  escapeMd,
  formatMarkdownListPages,
  singleLine,
  type MarkdownListPagesOptions,
} from "./format.js";
import { formatDeadline } from "./time.js";
import type { ClosingSoonMarket } from "../stellar/closing-soon.js";

export interface ClosingSoonMessageOptions {
  /**
   * Horizon label such as "24h". When set, the heading reads
   * "Squad markets closing within <label>" instead of "closing soon".
   */
  horizonLabel?: string;
}

function closingSoonTitle(options: ClosingSoonMessageOptions): string {
  return options.horizonLabel
    ? `🔔 *Squad markets closing within ${escapeMd(options.horizonLabel)}*`
    : "🔔 *Squad markets closing soon*";
}

function closingSoonEmpty(title: string): string {
  return `${title}\n\nNo markets closing in this window\\.`;
}

function closingSoonRows(markets: readonly ClosingSoonMarket[], nowMs: number): string[] {
  return markets.map((market) => {
    const deadline = escapeMd(formatDeadline(market.deadline, nowMs));
    const question = escapeMd(singleLine(clip(market.question)));
    return `*\\#${escapeMd(String(market.marketId))}* — ${question} · closes ${deadline}`;
  });
}

/**
 * The whole list as one MarkdownV2 string. It is not bounded: a long list can
 * exceed Telegram's 4096-character limit. Use {@link closingSoonMessages} to send.
 */
export function closingSoonMessage(
  markets: readonly ClosingSoonMarket[],
  nowMs: number,
  options: ClosingSoonMessageOptions = {},
): string {
  const title = closingSoonTitle(options);
  if (!markets || markets.length === 0) return closingSoonEmpty(title);
  return [title, "", ...closingSoonRows(markets, nowMs)].join("\n");
}

/**
 * The list as one or more Telegram-bounded MarkdownV2 pages, sent in order.
 *
 * Returns `[closingSoonMessage(...)]` unchanged when it fits. Otherwise each
 * page repeats the title with a `(page/total)` counter and holds whole rows
 * only. `options.maxRows` caps the list with an `…and N more` line instead.
 */
export function closingSoonMessages(
  markets: readonly ClosingSoonMarket[],
  nowMs: number,
  options: MarkdownListPagesOptions & ClosingSoonMessageOptions = {},
): string[] {
  const title = closingSoonTitle(options);
  if (!markets || markets.length === 0) return [closingSoonEmpty(title)];
  return formatMarkdownListPages(title, closingSoonRows(markets, nowMs), options);
}
