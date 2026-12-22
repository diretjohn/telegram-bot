/**
 * `/closing [horizon]` — squad markets whose deadline is near.
 *
 * Read-only: it renders retained decoded squad events (`market_created` /
 * `resolved`) from the same bounded in-memory window as `/events` and
 * `/claim`, so a restart clears it and a market created before the window
 * may be missing. The clock is injected through `deps.now`, never read from
 * the wall inside the pure builders below.
 */

import { closingSoon } from "../stellar/closing-soon.js";
import { closingSoonMessage } from "../notifications/closing-soon.js";
import { escapeMd } from "../notifications/format.js";
import type { DecodedEvent } from "../stellar/decode.js";
import { defineCommand } from "./registry.js";
import { replyMarkdown } from "./runtime.js";

/** Horizon used when `/closing` has no argument. */
export const DEFAULT_CLOSING_HORIZON_SEC = 24 * 60 * 60;
/** Shortest accepted horizon: one minute. */
export const MIN_CLOSING_HORIZON_SEC = 60;
/** Longest accepted horizon: seven days. */
export const MAX_CLOSING_HORIZON_SEC = 7 * 24 * 60 * 60;
/** Most markets listed in one reply; the rest are counted, not listed. */
export const MAX_CLOSING_MARKETS = 20;

const UNIT_SECONDS: Readonly<Record<string, number>> = { m: 60, h: 3600, d: 86400 };

/** Reply for a horizon that is malformed or out of range. */
export const CLOSING_USAGE_MESSAGE =
  "*Usage:* `/closing [horizon]`\n" +
  "Horizon is a whole number of minutes, hours or days, e.g\\. `90m`, `6h` or `2d` " +
  "\\(a bare number means hours\\), from `1m` up to `7d`\\. Default: `24h`\\.";

export type ParseClosingHorizonResult =
  | { ok: true; horizonSec: number; label: string }
  | { ok: false };

/**
 * Parse the optional horizon argument of `/closing`.
 *
 * Accepts the raw message text (`/closing 6h`, `/closing@bot 6h`) or just the
 * argument. No argument selects {@link DEFAULT_CLOSING_HORIZON_SEC}. A value
 * is `<n>`, `<n>m`, `<n>h` or `<n>d` with `n` a positive integer, and the
 * result must lie within [{@link MIN_CLOSING_HORIZON_SEC},
 * {@link MAX_CLOSING_HORIZON_SEC}]. Anything else, including extra
 * arguments, is rejected.
 */
export function parseClosingHorizon(text?: string | null): ParseClosingHorizonResult {
  let arg = typeof text === "string" ? text.trim() : "";
  if (arg.startsWith("/")) {
    const spaceIndex = arg.search(/\s/);
    arg = spaceIndex === -1 ? "" : arg.slice(spaceIndex).trim();
  }
  if (arg === "") {
    return { ok: true, horizonSec: DEFAULT_CLOSING_HORIZON_SEC, label: "24h" };
  }

  const match = /^(\d{1,6})([mhd]?)$/i.exec(arg);
  if (!match) return { ok: false };
  const amount = Number(match[1]);
  const unit = (match[2] || "h").toLowerCase();
  const horizonSec = amount * UNIT_SECONDS[unit]!;
  if (
    !Number.isSafeInteger(horizonSec) ||
    horizonSec < MIN_CLOSING_HORIZON_SEC ||
    horizonSec > MAX_CLOSING_HORIZON_SEC
  ) {
    return { ok: false };
  }
  return { ok: true, horizonSec, label: `${amount}${unit}` };
}

/**
 * Build the `/closing` reply for already-retained squad events.
 *
 * Pure: `nowMs` is the injected clock. Markets are those
 * {@link closingSoon} selects (open, deadline in the future and within the
 * horizon), soonest first, capped at {@link MAX_CLOSING_MARKETS} with a
 * trailing count of the rest.
 */
export function closingCommandMessage(
  events: readonly DecodedEvent[],
  nowMs: number,
  horizonSec: number,
  label: string,
): string {
  const nowSec = Math.floor(nowMs / 1000);
  const markets = closingSoon(events ?? [], nowSec, horizonSec);
  const shown = markets.slice(0, MAX_CLOSING_MARKETS);
  const message = closingSoonMessage(shown, nowMs, { horizonLabel: label });
  const hidden = markets.length - shown.length;
  if (hidden <= 0) return message;
  return `${message}\n${escapeMd(`…and ${hidden} more.`)}`;
}

export const closingCommand = defineCommand({
  command: "closing",
  chatAllowlist: true,
  handler: async (ctx, deps) => {
    const parsed = parseClosingHorizon(ctx.message?.text);
    if (!parsed.ok) {
      await replyMarkdown(ctx, CLOSING_USAGE_MESSAGE);
      return;
    }
    const nowMs = deps.now?.() ?? Date.now();
    const events = deps.recentSquadEvents?.() ?? [];
    await replyMarkdown(
      ctx,
      closingCommandMessage(events, nowMs, parsed.horizonSec, parsed.label),
    );
  },
});
