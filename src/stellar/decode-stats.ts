/**
 * Bounded in-process counters for Soroban event decode outcomes.
 *
 * Cardinality safety:
 *  - `outcome` is restricted to the fixed 4-value union {@link DECODE_OUTCOMES}.
 *  - `source` is restricted to {@link DECODE_SOURCES} (`market`, `squad`, `other`);
 *    any unrecognized source string is folded into `other`.
 *  - `eventName` is intentionally NOT used as a Prometheus label so hostile or
 *    unrecognized on-chain event names can never cause unbounded label cardinality.
 */

export const DECODE_OUTCOMES = [
  "decoded",
  "admin",
  "unknown",
  "malformed",
] as const;

export type DecodeOutcome = (typeof DECODE_OUTCOMES)[number];

export const DECODE_SOURCES = ["market", "squad", "other"] as const;

export type DecodeSource = (typeof DECODE_SOURCES)[number];

export type DecodeOutcomeCounts = Record<DecodeOutcome, number>;

export interface DecodeOutcomeSnapshot {
  /** Total decode outcomes recorded across all sources and outcomes. */
  total: number;
  /** Counts aggregated by bounded outcome. */
  byOutcome: DecodeOutcomeCounts;
  /** Counts broken down by bounded source and bounded outcome. */
  bySource: Record<DecodeSource, DecodeOutcomeCounts>;
}

const KNOWN_OUTCOMES = new Set<string>(DECODE_OUTCOMES);

function makeEmptyOutcomeCounts(): DecodeOutcomeCounts {
  return {
    decoded: 0,
    admin: 0,
    unknown: 0,
    malformed: 0,
  };
}

function makeEmptySourceMap(): Record<DecodeSource, DecodeOutcomeCounts> {
  return {
    market: makeEmptyOutcomeCounts(),
    squad: makeEmptyOutcomeCounts(),
    other: makeEmptyOutcomeCounts(),
  };
}

function normalizeSource(source: unknown): DecodeSource {
  if (source === "market" || source === "squad") {
    return source;
  }
  return "other";
}

function normalizeOutcome(outcome: unknown): DecodeOutcome {
  if (typeof outcome === "string" && KNOWN_OUTCOMES.has(outcome)) {
    return outcome as DecodeOutcome;
  }
  return "unknown";
}

export class DecodeOutcomeStats {
  private bySource: Record<DecodeSource, DecodeOutcomeCounts> = makeEmptySourceMap();

  /**
   * Record one decode outcome into bounded counters.
   * `_eventName` is accepted for call-site compatibility and is never stored
   * as a metric label to preserve bounded cardinality.
   */
  record(source: string, _eventName: string, outcome: DecodeOutcome): void {
    const normSource = normalizeSource(source);
    const normOutcome = normalizeOutcome(outcome);
    this.bySource[normSource][normOutcome] += 1;
  }

  /** Return a defensive snapshot of all bounded decode outcome counters. */
  snapshot(): DecodeOutcomeSnapshot {
    const byOutcome = makeEmptyOutcomeCounts();
    const bySource = makeEmptySourceMap();
    let total = 0;

    for (const source of DECODE_SOURCES) {
      for (const outcome of DECODE_OUTCOMES) {
        const count = this.bySource[source][outcome];
        bySource[source][outcome] = count;
        byOutcome[outcome] += count;
        total += count;
      }
    }

    return { total, byOutcome, bySource };
  }

  /** Reset all counters to zero (intended for deterministic tests). */
  reset(): void {
    this.bySource = makeEmptySourceMap();
  }

  /**
   * Render Prometheus text exposition v0.0.4 lines for this counter family.
   * Only bounded `source` and `outcome` labels are emitted.
   */
  renderPrometheusLines(
    metricName = "mimir_bot_decode_outcomes_total",
    help = "Total Soroban event decode outcomes by bounded source and outcome.",
  ): string[] {
    const lines: string[] = [
      `# HELP ${metricName} ${help}`,
      `# TYPE ${metricName} counter`,
    ];

    for (const source of DECODE_SOURCES) {
      for (const outcome of DECODE_OUTCOMES) {
        const count = this.bySource[source][outcome];
        lines.push(`${metricName}{source="${source}",outcome="${outcome}"} ${count}`);
      }
    }

    return lines;
  }
}

const defaultDecodeOutcomeStats = new DecodeOutcomeStats();

export function recordDecodeOutcome(
  source: string,
  eventName: string,
  outcome: DecodeOutcome,
): void {
  defaultDecodeOutcomeStats.record(source, eventName, outcome);
}

export function getDecodeOutcomeStats(): DecodeOutcomeSnapshot {
  return defaultDecodeOutcomeStats.snapshot();
}

export function resetDecodeOutcomeStats(): void {
  defaultDecodeOutcomeStats.reset();
}

export function renderDecodeOutcomePrometheusLines(
  metricName = "mimir_bot_decode_outcomes_total",
  help = "Total Soroban event decode outcomes by bounded source and outcome.",
): string[] {
  return defaultDecodeOutcomeStats.renderPrometheusLines(metricName, help);
}
