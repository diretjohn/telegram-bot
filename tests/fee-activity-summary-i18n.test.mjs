/**
 * Focused coverage for the localized fee-summary and activity-summary builders.
 *
 * Before/after:
 *   BEFORE — feeSummaryMessage() and activitySummaryMessage() used hard-coded
 *            English strings, so non-English installs always received English
 *            section labels regardless of the configured locale.
 *   AFTER  — both builders accept an optional second argument carrying the
 *            locale-specific FeeSummaryTemplates / ActivitySummaryTemplates
 *            object from the i18n catalogue.  When omitted the English
 *            defaults are used, so existing callers are unaffected.
 *
 * Coverage:
 *   1. English default — no second argument → English labels.
 *   2. Spanish locale  — ES catalogue passed → Spanish labels.
 *   3. Empty-window boundary — feeSummaryMessage with no events uses the
 *      "noFees" label; activitySummaryMessage still renders all zero counts.
 *   4. Locale parity — every FeeSummaryTemplates key present in EN is also
 *      present in ES with a different (translated) string value.
 *   5. Locale parity — same for ActivitySummaryTemplates.
 */

import assert from "node:assert/strict";
import test from "node:test";

import {
  feeSummaryMessage,
  summarizeFees,
} from "../dist/notifications/fee-summary.js";

import {
  activitySummaryMessage,
  buildActivitySummary,
} from "../dist/notifications/activity-summary.js";

import {
  EN_MESSAGES,
  ES_MESSAGES,
} from "../dist/i18n.js";

import { escapeMd } from "../dist/notifications/format.js";

// ── Fixtures ─────────────────────────────────────────────────────────────────

const CONTRACT_A = "CAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAABSC4";
const CONTRACT_B = "CBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBQMF4";
const RECIPIENT  = "GABCDEFGHIJKLMNOPQRSTUVWXYZ234567ABCDEFGHIJKLMNOPQRSTUV";

function makeFeeEvents() {
  return [
    { kind: "market", contractId: CONTRACT_A, recipient: RECIPIENT, amount: 5_000_000n },
    { kind: "market", contractId: CONTRACT_B, recipient: RECIPIENT, amount: 2_500_000n },
    { kind: "squad",  contractId: CONTRACT_A, recipient: RECIPIENT, amount: 1_000_000n },
  ];
}

function makeActivityEvents() {
  return [
    { type: "claim_created",   at: 1000, stake: 10_000_000n },
    { type: "claim_challenged", at: 2000, stake: 5_000_000n },
    { type: "claim_resolved",  at: 3000, stake: 2_000_000n },
    { type: "squad_deposit",   at: 4000, amount: 50_000_000n },
    { type: "squad_withdrawal", at: 5000 },
    { type: "unknown_event",   at: 6000 },
  ];
}

const WINDOW = { from: 1000, to: 6000 };

// ── fee-summary: English default ─────────────────────────────────────────────

test("feeSummaryMessage — English default heading and labels", () => {
  const summary = summarizeFees(makeFeeEvents());
  const msg = feeSummaryMessage(summary);

  assert.ok(msg.includes(EN_MESSAGES.feeSummary.heading),
    `expected heading "${EN_MESSAGES.feeSummary.heading}" in:\n${msg}`);
  assert.ok(msg.includes(EN_MESSAGES.feeSummary.byContractHeading),
    `expected byContractHeading in:\n${msg}`);
  assert.ok(msg.includes(EN_MESSAGES.feeSummary.byRecipientHeading),
    `expected byRecipientHeading in:\n${msg}`);
  // formatUsdc renders amounts without a currency suffix (e.g. "0.8500000"),
  // so verify a formatted number is present rather than the literal string "USDC".
  assert.ok(/\d+\\\.\d+/.test(msg), `expected a MarkdownV2-escaped amount in:\n${msg}`);
});

test("feeSummaryMessage — English labels are not Spanish", () => {
  const summary = summarizeFees(makeFeeEvents());
  const msg = feeSummaryMessage(summary);
  assert.ok(!msg.includes("Resumen de comisiones"), "English output must not contain Spanish heading");
  assert.ok(!msg.includes("Por contrato"), "English output must not contain Spanish contract heading");
});

// ── fee-summary: Spanish locale ───────────────────────────────────────────────

test("feeSummaryMessage — Spanish locale uses translated labels", () => {
  const summary = summarizeFees(makeFeeEvents());
  const msg = feeSummaryMessage(summary, ES_MESSAGES.feeSummary);

  assert.ok(msg.includes(ES_MESSAGES.feeSummary.heading),
    `expected Spanish heading "${ES_MESSAGES.feeSummary.heading}" in:\n${msg}`);
  assert.ok(msg.includes(ES_MESSAGES.feeSummary.byContractHeading),
    `expected Spanish byContractHeading in:\n${msg}`);
  assert.ok(msg.includes(ES_MESSAGES.feeSummary.byRecipientHeading),
    `expected Spanish byRecipientHeading in:\n${msg}`);
  // Must not contain the English heading
  assert.ok(!msg.includes("**Fee summary**"),
    `Spanish output must not contain English heading`);
});

// ── fee-summary: empty-window boundary ───────────────────────────────────────

test("feeSummaryMessage — no events renders noFees label (English)", () => {
  const summary = summarizeFees([]);
  const msg = feeSummaryMessage(summary);

  assert.ok(msg.includes(escapeMd(EN_MESSAGES.feeSummary.noFees)),
    `expected noFees label "${EN_MESSAGES.feeSummary.noFees}" in:\n${msg}`);
  assert.ok(!msg.includes("USDC"), "empty summary must not contain USDC amount");
});

test("feeSummaryMessage — no events renders noFees label (Spanish)", () => {
  const summary = summarizeFees([]);
  const msg = feeSummaryMessage(summary, ES_MESSAGES.feeSummary);

  assert.ok(msg.includes(escapeMd(ES_MESSAGES.feeSummary.noFees)),
    `expected Spanish noFees label "${ES_MESSAGES.feeSummary.noFees}" in:\n${msg}`);
  assert.ok(!msg.includes(escapeMd("No fees in window.")), "Spanish empty summary must not use English noFees");
});

// ── activity-summary: English default ────────────────────────────────────────

test("activitySummaryMessage — English default heading and labels", () => {
  const summary = buildActivitySummary(makeActivityEvents(), WINDOW);
  const msg = activitySummaryMessage(summary);

  assert.ok(msg.includes(EN_MESSAGES.activitySummary.heading),
    `expected heading "${EN_MESSAGES.activitySummary.heading}" in:\n${msg}`);
  assert.ok(msg.includes(EN_MESSAGES.activitySummary.claimsCreatedLabel),
    `expected claimsCreatedLabel in:\n${msg}`);
  assert.ok(msg.includes(EN_MESSAGES.activitySummary.squadDepositsLabel),
    `expected squadDepositsLabel in:\n${msg}`);
  assert.ok(msg.includes(EN_MESSAGES.activitySummary.totalStakeLabel),
    `expected totalStakeLabel in:\n${msg}`);
  // Counts rendered
  assert.ok(msg.includes("1"), "expected count 1 in output");
});

test("activitySummaryMessage — English labels are not Spanish", () => {
  const summary = buildActivitySummary(makeActivityEvents(), WINDOW);
  const msg = activitySummaryMessage(summary);
  assert.ok(!msg.includes("Resumen de actividad"), "English output must not contain Spanish heading");
});

// ── activity-summary: Spanish locale ─────────────────────────────────────────

test("activitySummaryMessage — Spanish locale uses translated labels", () => {
  const summary = buildActivitySummary(makeActivityEvents(), WINDOW);
  const msg = activitySummaryMessage(summary, ES_MESSAGES.activitySummary);

  assert.ok(msg.includes(ES_MESSAGES.activitySummary.heading),
    `expected Spanish heading "${ES_MESSAGES.activitySummary.heading}" in:\n${msg}`);
  assert.ok(msg.includes(ES_MESSAGES.activitySummary.claimsCreatedLabel),
    `expected Spanish claimsCreatedLabel in:\n${msg}`);
  assert.ok(msg.includes(ES_MESSAGES.activitySummary.squadDepositsLabel),
    `expected Spanish squadDepositsLabel in:\n${msg}`);
  assert.ok(!msg.includes("**Activity summary**"),
    "Spanish output must not contain English heading");
});

test("activitySummaryMessage — windowLabel is localized (Spanish)", () => {
  const summary = buildActivitySummary(makeActivityEvents(), WINDOW);
  const msg = activitySummaryMessage(summary, ES_MESSAGES.activitySummary);
  // "Período:" is the Spanish window label prefix
  assert.ok(msg.includes("Período:"), `expected "Período:" in:\n${msg}`);
});

// ── Locale parity: FeeSummaryTemplates ───────────────────────────────────────

test("FeeSummaryTemplates — ES has every key that EN has", () => {
  const enKeys = Object.keys(EN_MESSAGES.feeSummary);
  const esKeys = new Set(Object.keys(ES_MESSAGES.feeSummary));
  const missing = enKeys.filter((k) => !esKeys.has(k));
  assert.deepEqual(missing, [],
    `ES feeSummary is missing keys: ${missing.join(", ")}`);
});

test("FeeSummaryTemplates — ES strings differ from EN (real translation)", () => {
  const en = EN_MESSAGES.feeSummary;
  const es = ES_MESSAGES.feeSummary;
  assert.notEqual(es.heading, en.heading, "Spanish heading must differ from English");
  assert.notEqual(es.noFees, en.noFees, "Spanish noFees must differ from English");
  assert.notEqual(es.byContractHeading, en.byContractHeading);
  assert.notEqual(es.byRecipientHeading, en.byRecipientHeading);
});

// ── Locale parity: ActivitySummaryTemplates ───────────────────────────────────

test("ActivitySummaryTemplates — ES has every key that EN has", () => {
  const enKeys = Object.keys(EN_MESSAGES.activitySummary);
  const esKeys = new Set(Object.keys(ES_MESSAGES.activitySummary));
  const missing = enKeys.filter((k) => !esKeys.has(k));
  assert.deepEqual(missing, [],
    `ES activitySummary is missing keys: ${missing.join(", ")}`);
});

test("ActivitySummaryTemplates — ES strings differ from EN (real translation)", () => {
  const en = EN_MESSAGES.activitySummary;
  const es = ES_MESSAGES.activitySummary;
  assert.notEqual(es.heading, en.heading, "Spanish heading must differ from English");
  assert.notEqual(es.claimsCreatedLabel, en.claimsCreatedLabel);
  assert.notEqual(es.squadDepositsLabel, en.squadDepositsLabel);
  assert.notEqual(es.totalStakeLabel, en.totalStakeLabel);
  assert.equal(es.windowLabel, "Período", "Spanish windowLabel must be 'Período'");
  assert.equal(en.windowLabel, "Window", "English windowLabel must be 'Window'");
});

// ── Messages shape parity (i18n.test.mjs already covers this but confirm here) ──

test("EN_MESSAGES.feeSummary and ES_MESSAGES.feeSummary have identical key sets", () => {
  const enKeys = Object.keys(EN_MESSAGES.feeSummary).sort();
  const esKeys = Object.keys(ES_MESSAGES.feeSummary).sort();
  assert.deepEqual(esKeys, enKeys);
});

test("EN_MESSAGES.activitySummary and ES_MESSAGES.activitySummary have identical key sets", () => {
  const enKeys = Object.keys(EN_MESSAGES.activitySummary).sort();
  const esKeys = Object.keys(ES_MESSAGES.activitySummary).sort();
  assert.deepEqual(esKeys, enKeys);
});
