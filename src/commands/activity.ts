/**
 * `/activity`: read-only summary of retained recent contract activity.
 *
 * Reuses the bounded in-memory retained event summaries that back `/events`,
 * converts them into the activity-summary builder's event shape, and renders
 * the counts and volume totals for the retained window. Never reads from the
 * filesystem or arbitrary user-supplied paths.
 */

import {
  activitySummaryMessage,
  buildActivitySummary,
  type ActivityEvent,
  type ActivityWindow,
} from "../notifications/activity-summary.js";
import { resolveRecentEvents, type CanonicalEventSummary } from "./events.js";
import { defineCommand, type CommandDeps } from "./registry.js";
import { replyMarkdown } from "./runtime.js";

const EVENT_NAME_TO_ACTIVITY_TYPE: Readonly<Record<string, string>> = {
  claim_created: "claim_created",
  claim_challenged: "claim_challenged",
  claim_resolved: "claim_resolved",
  deposited: "squad_deposit",
  squad_deposit: "squad_deposit",
  withdrawn: "squad_withdrawal",
  squad_withdrawal: "squad_withdrawal",
};

function toBigInt(value: unknown): bigint | undefined {
  if (typeof value === "bigint") return value;
  if (typeof value === "number" && Number.isSafeInteger(value)) return BigInt(value);
  if (typeof value === "string" && value.trim() !== "") {
    try {
      return BigInt(value);
    } catch {
      return undefined;
    }
  }
  return undefined;
}

/** Convert a retained summary (or pre-shaped activity event) to an ActivityEvent. */
export function toActivityEvent(
  entry: CanonicalEventSummary | ActivityEvent | Record<string, unknown>,
): ActivityEvent {
  const record = entry as unknown as Record<string, unknown>;
  const rawType =
    typeof record.type === "string"
      ? record.type
      : typeof record.eventName === "string"
        ? record.eventName
        : "unknown";
  const type = EVENT_NAME_TO_ACTIVITY_TYPE[rawType] ?? rawType;
  const at = typeof record.at === "number" && Number.isFinite(record.at) ? record.at : 0;
  const stake = toBigInt(record.stake);
  const amount = toBigInt(record.amount);
  const claimId =
    typeof record.claimId === "number" || typeof record.claimId === "string"
      ? record.claimId
      : undefined;
  return {
    type,
    at,
    ...(claimId !== undefined ? { claimId } : {}),
    ...(stake !== undefined ? { stake } : {}),
    ...(amount !== undefined ? { amount } : {}),
  };
}

/** Resolve retained events as activity-builder events from command deps. */
export function resolveActivityEvents(deps: CommandDeps): ActivityEvent[] {
  const retained = resolveRecentEvents(deps);
  return retained.map((entry) => toActivityEvent(entry));
}

/** Compute the inclusive retained window spanned by the supplied events. */
export function activityWindow(events: readonly ActivityEvent[]): ActivityWindow {
  let from: number | undefined;
  let to: number | undefined;
  for (const event of events) {
    if (typeof event.at !== "number" || !Number.isFinite(event.at)) continue;
    if (from === undefined || event.at < from) from = event.at;
    if (to === undefined || event.at > to) to = event.at;
  }
  if (from === undefined || to === undefined) {
    return { from: 0, to: 0 };
  }
  return { from, to };
}

export const activityCommand = defineCommand({
  command: "activity",
  chatAllowlist: true,
  handler: async (ctx, deps) => {
    const events = resolveActivityEvents(deps);
    const summary = buildActivitySummary(events, activityWindow(events));
    await replyMarkdown(ctx, activitySummaryMessage(summary));
  },
});
