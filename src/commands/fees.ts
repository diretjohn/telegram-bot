/**
 * `/fees`: operator-only summary of fee events in the retained event window.
 *
 * Reads only the bounded in-memory retained summaries that back `/events`,
 * keeps the `fee_claimed` (market) and `fees_claimed` (squad) entries, and
 * renders the total and count with the existing fee-summary builder. The
 * covered ledger range of the whole retained window is always shown, so a
 * partial history is never mistaken for an all-time total.
 *
 * Authorisation is applied centrally from the module's `operatorOnly` gate.
 */

import { feeSummaryMessage, summarizeFees, type FeeEvent, type FeeSummary } from "../notifications/fee-summary.js";
import { escapeMd } from "../notifications/format.js";
import { resolveRecentEvents, type CanonicalEventSummary } from "./events.js";
import { defineCommand } from "./registry.js";
import { replyMarkdown } from "./runtime.js";

const FEE_EVENT_KINDS: Readonly<Record<string, FeeEvent["kind"]>> = {
  fee_claimed: "market",
  fees_claimed: "squad",
};

/** Fee events (with their retained stroop amount) from the retained summaries. */
export function feeEventsFromRetained(entries: readonly CanonicalEventSummary[]): FeeEvent[] {
  const events: FeeEvent[] = [];
  for (const entry of entries) {
    const kind = FEE_EVENT_KINDS[entry.eventName];
    if (kind === undefined || typeof entry.amount !== "bigint" || entry.amount < 0n) continue;
    events.push({ kind, amount: entry.amount });
  }
  return events;
}

/** Inclusive ledger range spanned by the retained window, or null when empty. */
export function retainedLedgerRange(
  entries: readonly CanonicalEventSummary[],
): { from: number; to: number } | null {
  const ledgers = entries.map((e) => e.ledger).filter((l) => Number.isSafeInteger(l) && l >= 0);
  if (ledgers.length === 0) return null;
  return { from: Math.min(...ledgers), to: Math.max(...ledgers) };
}

/** The `/fees` reply: fee summary plus the covered ledger range. */
export function feesMessage(
  summary: FeeSummary,
  range: { from: number; to: number } | null,
  retainedCount: number,
): string {
  const coverage =
    range === null
      ? "No retained events yet; fees are counted only from events observed since this process started."
      : `Covers ledgers ${range.from}–${range.to} (${retainedCount} retained events); older history is not included.`;
  return `${feeSummaryMessage(summary)}\n\n_${escapeMd(coverage)}_`;
}

export const feesCommand = defineCommand({
  command: "fees",
  operatorOnly: true,
  handler: async (ctx, deps) => {
    const retained = resolveRecentEvents(deps);
    const summary = summarizeFees(feeEventsFromRetained(retained));
    await replyMarkdown(ctx, feesMessage(summary, retainedLedgerRange(retained), retained.length));
  },
});
