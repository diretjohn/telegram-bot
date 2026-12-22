/**
 * Windowed activity summary builder for claim and squad events.
 *
 * Stake accounting contract:
 * - Only `claim_challenged` ({@link CLAIM_STAKE_LIFECYCLE_EVENT}) contributes
 *   to `totalStake`, matching the decoded Soroban `MarketPayload` schema where
 *   `claim_challenged` is the sole lifecycle event carrying `stake: bigint`.
 *   Other lifecycle events (`claim_created`, `claim_resolved`) increment their
 *   event counts only and never add stake, preventing a single claim's stake
 *   from being counted multiple times across lifecycle transitions.
 * - When `claimId` is present on `claim_challenged` events, stake is counted
 *   at most once per `claimId` so replayed challenge events cannot double-count.
 * - `squad_deposit` events continue to accumulate `amount` into
 *   `totalDepositVolume` unchanged.
 */

import { escapeMd } from "./format.js";
import { formatUsdc } from "../stellar/decode.js";
import type { ActivitySummaryTemplates } from "../i18n.js";
import { ACTIVITY_SUMMARY } from "../i18n.js";

export interface ActivityEvent {
  type: string;
  at: number;
  /** Optional claim identifier used to deduplicate claim stake across replays. */
  claimId?: number | string;
  stake?: bigint;
  amount?: bigint;
  [key: string]: unknown;
}

export interface ActivityWindow {
  from: number;
  to: number;
}

export interface ActivitySummary {
  window: ActivityWindow;
  claimsCreated: number;
  claimsChallenged: number;
  claimsResolved: number;
  squadDeposits: number;
  squadWithdrawals: number;
  other: number;
  totalStake: bigint;
  totalDepositVolume: bigint;
}

const CLAIM_CREATED = "claim_created";
const CLAIM_CHALLENGED = "claim_challenged";
const CLAIM_RESOLVED = "claim_resolved";
const SQUAD_DEPOSIT = "squad_deposit";
const SQUAD_WITHDRAWAL = "squad_withdrawal";

/**
 * The single claim lifecycle event that contributes to `totalStake`.
 * Matches `MarketPayload` in `src/stellar/decode.ts`, where `claim_challenged`
 * carries the challenger `stake`. Created and resolved events increment counts
 * only so one claim's stake is never counted more than once.
 */
export const CLAIM_STAKE_LIFECYCLE_EVENT = CLAIM_CHALLENGED;

function claimStakeKey(claimId: ActivityEvent["claimId"]): string | null {
  if (typeof claimId === "number" && Number.isFinite(claimId)) {
    return String(claimId);
  }
  if (typeof claimId === "string" && claimId.trim().length > 0) {
    return claimId.trim();
  }
  return null;
}

/**
 * Aggregate counts and volumes for events whose `at` timestamp falls within
 * `[window.from, window.to]` (inclusive).
 *
 * Only `claim_challenged` events contribute `stake` to `totalStake` (at most
 * once per `claimId` when `claimId` is supplied). `claim_created` and
 * `claim_resolved` update their counts without adding to `totalStake`.
 * `squad_deposit` events add `amount` to `totalDepositVolume`.
 */
export function buildActivitySummary(
  events: readonly ActivityEvent[],
  window: ActivityWindow,
): ActivitySummary {
  const summary: ActivitySummary = {
    window: { from: window.from, to: window.to },
    claimsCreated: 0,
    claimsChallenged: 0,
    claimsResolved: 0,
    squadDeposits: 0,
    squadWithdrawals: 0,
    other: 0,
    totalStake: 0n,
    totalDepositVolume: 0n,
  };

  const countedClaimIds = new Set<string>();

  for (const event of events) {
    if (event.at < window.from || event.at > window.to) {
      continue;
    }

    switch (event.type) {
      case CLAIM_CREATED:
        summary.claimsCreated += 1;
        break;
      case CLAIM_CHALLENGED:
        summary.claimsChallenged += 1;
        if (typeof event.stake === "bigint" && event.stake >= 0n) {
          const key = claimStakeKey(event.claimId);
          if (key === null) {
            summary.totalStake += event.stake;
          } else if (!countedClaimIds.has(key)) {
            countedClaimIds.add(key);
            summary.totalStake += event.stake;
          }
        }
        break;
      case CLAIM_RESOLVED:
        summary.claimsResolved += 1;
        break;
      case SQUAD_DEPOSIT:
        summary.squadDeposits += 1;
        if (typeof event.amount === "bigint") {
          summary.totalDepositVolume += event.amount;
        }
        break;
      case SQUAD_WITHDRAWAL:
        summary.squadWithdrawals += 1;
        break;
      default:
        summary.other += 1;
        break;
    }
  }

  return summary;
}

export function activitySummaryMessage(summary: ActivitySummary, t: ActivitySummaryTemplates = ACTIVITY_SUMMARY): string {
  const lines: string[] = [
    `*${escapeMd(t.heading)}*`,
    `${escapeMd(t.windowLabel)}: ${escapeMd(String(summary.window.from))} — ${escapeMd(String(summary.window.to))}`,
    `\\- ${escapeMd(t.claimsCreatedLabel)}: ${escapeMd(String(summary.claimsCreated))}`,
    `\\- ${escapeMd(t.claimsChallengedLabel)}: ${escapeMd(String(summary.claimsChallenged))}`,
    `\\- ${escapeMd(t.claimsResolvedLabel)}: ${escapeMd(String(summary.claimsResolved))}`,
    `\\- ${escapeMd(t.squadDepositsLabel)}: ${escapeMd(String(summary.squadDeposits))}`,
    `\\- ${escapeMd(t.squadWithdrawalsLabel)}: ${escapeMd(String(summary.squadWithdrawals))}`,
    `\\- ${escapeMd(t.otherLabel)}: ${escapeMd(String(summary.other))}`,
    `\\- ${escapeMd(t.totalStakeLabel)}: ${escapeMd(formatUsdc(summary.totalStake))}`,
    `\\- ${escapeMd(t.totalDepositVolumeLabel)}: ${escapeMd(formatUsdc(summary.totalDepositVolume))}`,
  ];

  return lines.join("\n");
}
