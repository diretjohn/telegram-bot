/**
 * Focused tests for bounded Soroban decode outcome counters and metrics exposition.
 *
 * No live network calls, no Testnet RPC, no Telegram credentials.
 */

import assert from "node:assert/strict";
import test from "node:test";

import {
  DECODE_OUTCOMES,
  DECODE_SOURCES,
  DecodeOutcomeStats,
  getDecodeOutcomeStats,
  recordDecodeOutcome,
  renderDecodeOutcomePrometheusLines,
  resetDecodeOutcomeStats,
} from "../dist/stellar/decode-stats.js";
import {
  DECODE_OUTCOMES as METRICS_DECODE_OUTCOMES,
  DECODE_SOURCES as METRICS_DECODE_SOURCES,
  getDecodeOutcomeStats as metricsGetDecodeOutcomeStats,
  renderDecodeOutcomePrometheusLines as metricsRenderDecodeOutcomePrometheusLines,
} from "../dist/metrics.js";

test("recordDecodeOutcome: records decoded, admin, unknown, and malformed outcomes", () => {
  resetDecodeOutcomeStats();

  recordDecodeOutcome("market", "market_created", "decoded");
  recordDecodeOutcome("market", "market_created", "decoded");
  recordDecodeOutcome("market", "admin_paused", "admin");
  recordDecodeOutcome("squad", "future_event_v9", "unknown");
  recordDecodeOutcome("squad", "", "malformed");

  const snap = getDecodeOutcomeStats();
  assert.equal(snap.total, 5);
  assert.deepEqual(snap.byOutcome, {
    decoded: 2,
    admin: 1,
    unknown: 1,
    malformed: 1,
  });
  assert.deepEqual(snap.bySource.market, {
    decoded: 2,
    admin: 1,
    unknown: 0,
    malformed: 0,
  });
  assert.deepEqual(snap.bySource.squad, {
    decoded: 0,
    admin: 0,
    unknown: 1,
    malformed: 1,
  });
  assert.deepEqual(snap.bySource.other, {
    decoded: 0,
    admin: 0,
    unknown: 0,
    malformed: 0,
  });
});

test("bounded cardinality: unknown sources fold into 'other' and eventName is never a label", () => {
  resetDecodeOutcomeStats();

  const hostileEventName = 'evil_event",injected="1\n# HELP fake';
  recordDecodeOutcome("custom_contract_abc123", hostileEventName, "unknown");
  recordDecodeOutcome("another_unbounded_source", "random_name_999", "malformed");

  const snap = getDecodeOutcomeStats();
  assert.equal(snap.total, 2);
  assert.equal(snap.bySource.other.unknown, 1);
  assert.equal(snap.bySource.other.malformed, 1);

  const lines = renderDecodeOutcomePrometheusLines();
  const output = lines.join("\n");

  // Unbounded values must never appear in Prometheus output
  assert.ok(!output.includes("custom_contract_abc123"));
  assert.ok(!output.includes("another_unbounded_source"));
  assert.ok(!output.includes("evil_event"));
  assert.ok(!output.includes("random_name_999"));

  // Exactly 2 header lines + (DECODE_SOURCES.length * DECODE_OUTCOMES.length) series
  assert.equal(lines.length, 2 + DECODE_SOURCES.length * DECODE_OUTCOMES.length);
  assert.ok(output.includes('mimir_bot_decode_outcomes_total{source="other",outcome="unknown"} 1'));
  assert.ok(output.includes('mimir_bot_decode_outcomes_total{source="other",outcome="malformed"} 1'));
});

test("boundary: invalid runtime outcome folds safely into 'unknown'", () => {
  const stats = new DecodeOutcomeStats();
  // @ts-expect-error testing runtime boundary with invalid outcome
  stats.record("market", "ev", "unexpected_outcome");

  const snap = stats.snapshot();
  assert.equal(snap.total, 1);
  assert.equal(snap.byOutcome.unknown, 1);
  assert.equal(snap.bySource.market.unknown, 1);
});

test("snapshot returns a defensive copy and reset clears all counters", () => {
  resetDecodeOutcomeStats();
  recordDecodeOutcome("market", "bet_placed", "decoded");

  const snap = getDecodeOutcomeStats();
  snap.byOutcome.decoded = 999;
  snap.bySource.market.decoded = 999;

  const fresh = getDecodeOutcomeStats();
  assert.equal(fresh.byOutcome.decoded, 1);
  assert.equal(fresh.bySource.market.decoded, 1);

  resetDecodeOutcomeStats();
  const cleared = getDecodeOutcomeStats();
  assert.equal(cleared.total, 0);
  assert.deepEqual(cleared.byOutcome, {
    decoded: 0,
    admin: 0,
    unknown: 0,
    malformed: 0,
  });
});

test("metrics module re-exports decode outcome helpers and Prometheus renderer", () => {
  resetDecodeOutcomeStats();
  assert.deepEqual(METRICS_DECODE_OUTCOMES, DECODE_OUTCOMES);
  assert.deepEqual(METRICS_DECODE_SOURCES, DECODE_SOURCES);

  recordDecodeOutcome("squad", "squad_created", "decoded");

  const snap = metricsGetDecodeOutcomeStats();
  assert.equal(snap.total, 1);
  assert.equal(snap.bySource.squad.decoded, 1);

  const lines = metricsRenderDecodeOutcomePrometheusLines();
  assert.equal(lines[0], "# HELP mimir_bot_decode_outcomes_total Total Soroban event decode outcomes by bounded source and outcome.");
  assert.equal(lines[1], "# TYPE mimir_bot_decode_outcomes_total counter");
  assert.ok(lines.includes('mimir_bot_decode_outcomes_total{source="squad",outcome="decoded"} 1'));
});
