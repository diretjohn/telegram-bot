/**
 * tests/golden-corpus-decoder-parity.test.mjs
 *
 * Differential test: the typed decoders (`decodeEvent`) and the generic
 * decoder (`decodeGenericEvent`) must agree on every shared field of every
 * golden-corpus fixture.
 *
 * Each fixture in tests/fixtures/golden/ is replayed through both paths:
 *
 *   1. The typed payload is rebuilt as the raw Soroban wire shape it documents
 *      (topic[0] = event name symbol, topic[1..] = indexed fields in
 *      declaration order, value = ScVal map of the remaining fields) and run
 *      through `decodeEvent`. The typed result must reproduce the fixture's
 *      committed payload and event meta exactly, and the fixture's committed
 *      `md` / `plain` rendering (address labels aside — see below).
 *   2. The same raw event is run through `decodeGenericEvent`. The generic
 *      result must agree with the typed result on every shared envelope field
 *      (source, contract, ledger, tx hash, close time, event id and type,
 *      ordering indexes), on the event name, on identifiers (u64 topic
 *      tokens), on addresses (`address:<strkey>` tokens) and on amounts
 *      (`i128:<decimal>` tokens), plus the tagged u32/u64 scalars each payload
 *      carries.
 *
 * The corpus stores display-safe addresses (`GABCDEFGHIJKLMNOPQRSTUVWXYZ…`)
 * rather than strkey-valid ones, so each fixture address is deterministically
 * mapped to a valid `G…` strkey before it is put on the wire; the same mapping
 * is applied to the expected payload, and rendered outputs are compared after
 * masking both the fixture and mapped address forms. Everything else must match
 * byte for byte.
 *
 * Every divergence between the two decoders that is intentional is recorded in
 * INTENTIONAL_DIFFERENCES below — one reviewed allowlist entry per difference,
 * with the fixture (or synthetic case) that exercises it. Any other divergence
 * fails the suite, so a decoder change that silently drops or rewrites a
 * shared field is caught before merge.
 *
 * Usage
 * ──────
 *   npm test                                        # runs as part of the suite
 *   node --test tests/golden-corpus-decoder-parity.test.mjs
 */

import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";

import { Address, Keypair, xdr } from "@stellar/stellar-sdk";

import { decodeEvent, shortAddress } from "../dist/stellar/decode.js";
import { decodeGenericEvent } from "../dist/stellar/generic-decode.js";
import { formatEvent, formatPlainTextEvent } from "../dist/notifications/format.js";

import { CAPTAIN, CREATOR } from "./fixtures/events.mjs";

// ── Paths & corpus loading (same conventions as tests/golden-corpus.test.mjs) ─

const here = path.dirname(fileURLToPath(import.meta.url));
const goldenDir = path.join(here, "fixtures", "golden");

const CONFIG = {
  chatIds: ["-1001234567890"],
  marketContractId: "CFIXTUREMARKET00000000000000000000000000000000000000000",
  squadContractId: "CFIXTURESQUAD0000000000000000000000000000000000000000000",
  rpcUrl: "https://example.invalid/rpc",
  horizonUrl: "https://example.invalid/horizon",
  networkPassphrase: "Test SDF Network ; September 2015",
};

/** Money keys stored as decimal strings in fixture JSON (mirrors the corpus suite). */
const MONEY_KEYS = new Set([
  "stake",
  "totalPaid",
  "totalFees",
  "owedToChallengers",
  "dust",
  "gross",
  "fee",
  "net",
  "amount",
  "shares",
  "poolA",
  "poolB",
]);

/** Fixture ids whose payloads never reach a notification template. */
const SKIP_RENDER_IDS = new Set([
  "admin__fee_accrued",
  "admin__oracle_changed",
  "admin__ownership_transferred",
  "unknown__malformed",
  "unknown__skip",
]);

/** Payload fields that hold a Stellar address, across every corpus event. */
const PAYLOAD_ADDRESS_FIELDS = [
  "creator",
  "challenger",
  "recipient",
  "to",
  "captain",
  "participant",
  "newOracle",
  "previousOwner",
  "newOwner",
];

async function loadCorpus() {
  const entries = await readdir(goldenDir);
  const jsonFiles = entries.filter((f) => f.endsWith(".json")).sort();
  assert.ok(jsonFiles.length > 0, "golden corpus must not be empty");
  const corpus = [];
  for (const file of jsonFiles) {
    const raw = await readFile(path.join(goldenDir, file), "utf8");
    corpus.push({ id: path.basename(file, ".json"), fixture: JSON.parse(raw) });
  }
  return corpus;
}

function hydratePayload(payload) {
  const out = { ...payload };
  for (const key of MONEY_KEYS) {
    if (typeof out[key] === "string" && /^-?\d+$/.test(out[key])) {
      out[key] = BigInt(out[key]);
    }
  }
  return out;
}

// ── Deterministic fixture-address mapping to strkey-valid addresses ──────────

const addressMap = new Map();

/** Map a display-safe corpus address to a deterministic strkey-valid `G…` key. */
function validAddressFor(displayAddress) {
  const key = String(displayAddress);
  if (!addressMap.has(key)) {
    const seed = createHash("sha256").update(`parity:${key}`).digest();
    addressMap.set(key, Keypair.fromRawEd25519Seed(seed).publicKey());
  }
  return addressMap.get(key);
}

/** Apply the address mapping (and BigInt hydration) to a fixture payload. */
function wireReadyPayload(payload) {
  const out = hydratePayload(payload);
  for (const field of PAYLOAD_ADDRESS_FIELDS) {
    if (typeof out[field] === "string") {
      out[field] = validAddressFor(out[field]);
    }
  }
  return out;
}

/** Mask every address form (full and truncated) so renders compare structurally. */
function maskAddresses(text) {
  let out = String(text);
  for (const [display, mapped] of addressMap) {
    for (const value of [display, mapped]) {
      out = out.split(value).join("<ADDR>");
      out = out.split(shortAddress(value)).join("<ADDR>");
    }
  }
  return out;
}

// ── ScVal wire builders (same layout the fixtures document) ──────────────────

function sym(s) {
  return xdr.ScVal.scvSymbol(s);
}

function str(s) {
  return xdr.ScVal.scvString(s);
}

function u32(n) {
  return xdr.ScVal.scvU32(n);
}

function u64(n) {
  return xdr.ScVal.scvU64(xdr.Uint64.fromString(String(n)));
}

function i128(n) {
  const bn = BigInt(n);
  const lo = bn & 0xffff_ffff_ffff_ffffn;
  const hi = bn >> 64n;
  return xdr.ScVal.scvI128(
    new xdr.Int128Parts({
      hi: xdr.Int64.fromString(String(hi)),
      lo: xdr.Uint64.fromString(String(lo)),
    }),
  );
}

function addrVal(strkey) {
  return new Address(strkey).toScVal();
}

function bytesVal(hexStr) {
  return xdr.ScVal.scvBytes(Buffer.from(hexStr, "hex"));
}

function scMap(pairs) {
  return xdr.ScVal.scvMap(
    pairs.map(([k, v]) => new xdr.ScMapEntry({ key: sym(k), val: v })),
  );
}

// ── Raw event reconstruction from a golden fixture payload ───────────────────

/** Rebuild the raw Soroban event a fixture payload documents. */
export function rawEventForFixture(fixture, id = fixture.id) {
  const event = fixture.event;
  const p = wireReadyPayload(event.payload);
  const wireName = p.name === "unknown" ? p.eventName : p.name;
  const source = event.source;
  const base = {
    id: event.eventId,
    type: "contract",
    ledger: event.ledger,
    ledgerClosedAt: new Date(event.at * 1000).toISOString(),
    txHash: event.txHash,
    contractId: event.contractId,
  };

  // The corpus records the malformed-amount failure as an `unknown` payload;
  // replay it as the known event whose stake field carries the wrong ScVal type.
  if (id === "unknown__malformed") {
    return {
      ...base,
      topic: [sym("claim_challenged"), u64(1), addrVal(CHALL_OR_CAPTAIN())],
      value: scMap([["stake", str("not-a-number")]]),
    };
  }

  // The skip fixture records only the admin event name; replay it with a
  // placeholder oracle address so both decoders see a well-formed admin event.
  if (id === "unknown__skip") {
    return { ...base, topic: [sym(p.eventName), addrVal(CHALL_OR_CAPTAIN())], value: scMap([]) };
  }

  const cases = {
    market: {
      claim_created: () => ({
        topic: [sym(wireName), u64(p.claimId), addrVal(p.creator)],
        value: scMap([["category", str(p.category)]]),
      }),
      claim_challenged: () => ({
        topic: [sym(wireName), u64(p.claimId), addrVal(p.challenger)],
        value: scMap([["stake", i128(p.stake)]]),
      }),
      claim_resolved: () => ({
        topic: [sym(wireName), u64(p.claimId)],
        value: scMap([
          ["winner_side", u32(p.winnerSide)],
          ["summary", str(p.summary)],
          ["confidence", u32(p.confidence)],
          ["evidence_hash", bytesVal(p.evidenceHash)],
        ]),
      }),
      claim_cancelled: () => ({
        topic: [sym(wireName), u64(p.claimId)],
        value: scMap([]),
      }),
      market_settled: () => ({
        topic: [sym(wireName), u64(p.claimId)],
        value: scMap([
          ["total_paid", i128(p.totalPaid)],
          ["total_fees", i128(p.totalFees)],
          ["owed_to_challengers", i128(p.owedToChallengers)],
          ["dust", i128(p.dust)],
        ]),
      }),
      challenger_paid: () => ({
        topic: [sym(wireName), u64(p.claimId), addrVal(p.challenger)],
        value: scMap([
          ["stake", i128(p.stake)],
          ["gross", i128(p.gross)],
          ["fee", i128(p.fee)],
          ["net", i128(p.net)],
        ]),
      }),
      fee_claimed: () => ({
        topic: [sym(wireName), addrVal(p.recipient)],
        value: scMap([["amount", i128(p.amount)]]),
      }),
      withdrawal: () => ({
        topic: [sym(wireName), addrVal(p.to)],
        value: scMap([["amount", i128(p.amount)]]),
      }),
      withdrawal_pending: () => ({
        topic: [sym(wireName), addrVal(p.to)],
        value: scMap([["amount", i128(p.amount)]]),
      }),
      oracle_changed: () => ({
        topic: [sym(wireName), addrVal(p.newOracle)],
        value: scMap([]),
      }),
      ownership_transferred: () => ({
        topic: [sym(wireName), addrVal(p.newOwner)],
        value: scMap([
          ["previous_owner", addrVal(p.previousOwner)],
          ["new_owner", addrVal(p.newOwner)],
        ]),
      }),
      fee_accrued: () => ({
        topic: [sym(wireName), addrVal(p.recipient)],
        value: scMap([["amount", i128(p.amount)]]),
      }),
    },
    squad: {
      market_created: () => ({
        topic: [sym(wireName), u64(p.marketId), addrVal(p.captain)],
        value: scMap([
          ["deadline", u64(p.deadline)],
          ["fee_bps", u32(p.feeBps)],
          ["question", str(p.question)],
        ]),
      }),
      deposited: () => ({
        topic: [sym(wireName), u64(p.marketId), u32(p.side), addrVal(p.participant)],
        value: scMap([
          ["amount", i128(p.amount)],
          ["shares", i128(p.shares)],
        ]),
      }),
      withdrawn: () => ({
        topic: [sym(wireName), u64(p.marketId), u32(p.side), addrVal(p.participant)],
        value: scMap([["amount", i128(p.amount)]]),
      }),
      resolved: () => ({
        topic: [sym(wireName), u64(p.marketId)],
        value: scMap([
          ["result", u32(p.result)],
          ["pool_a", i128(p.poolA)],
          ["pool_b", i128(p.poolB)],
        ]),
      }),
      claimed: () => ({
        topic: [sym(wireName), u64(p.marketId), addrVal(p.participant)],
        value: scMap([
          ["gross", i128(p.gross)],
          ["fee", i128(p.fee)],
          ["net", i128(p.net)],
        ]),
      }),
      fees_claimed: () => ({
        topic: [sym(wireName), addrVal(p.recipient)],
        value: scMap([["amount", i128(p.amount)]]),
      }),
    },
  };

  const build = cases[source]?.[wireName];
  assert.ok(
    build,
    `no wire reconstruction for fixture "${fixture.id}" (source ${source}, event ${wireName})`,
  );
  const { topic, value } = build();
  return { ...base, topic, value };
}

/** Valid strkey used where a synthetic case needs a second party. */
function CHALL_OR_CAPTAIN() {
  return CAPTAIN;
}

// ── Field maps used for typed-vs-generic value parity ───────────────────────

/** Money fields per event name — must appear as `i128:<decimal>` tokens. */
const AMOUNT_FIELDS = {
  claim_challenged: ["stake"],
  market_settled: ["totalPaid", "totalFees", "owedToChallengers", "dust"],
  challenger_paid: ["stake", "gross", "fee", "net"],
  fee_claimed: ["amount"],
  withdrawal: ["amount"],
  withdrawal_pending: ["amount"],
  deposited: ["amount", "shares"],
  withdrawn: ["amount"],
  resolved: ["poolA", "poolB"],
  claimed: ["gross", "fee", "net"],
  fees_claimed: ["amount"],
};

/** Address-valued fields per event name — must appear as `address:<strkey>` tokens. */
const ADDRESS_FIELDS = {
  claim_created: ["creator"],
  claim_challenged: ["challenger"],
  challenger_paid: ["challenger"],
  fee_claimed: ["recipient"],
  withdrawal: ["to"],
  withdrawal_pending: ["to"],
  market_created: ["captain"],
  deposited: ["participant"],
  withdrawn: ["participant"],
  claimed: ["participant"],
  fees_claimed: ["recipient"],
};

/** Tagged scalar fields per event name — must appear as `<tag>:<value>` tokens. */
const SCALAR_FIELDS = {
  claim_resolved: [["winnerSide", "u32"], ["confidence", "u32"]],
  market_created: [["feeBps", "u32"], ["deadline", "u64"]],
  deposited: [["side", "u32"]],
  withdrawn: [["side", "u32"]],
  resolved: [["result", "u32"]],
};

/** String fields per event name — parity holds up to the generic clipping bound. */
const STRING_FIELDS = {
  claim_created: ["category"],
  claim_resolved: ["summary"],
  market_created: ["question"],
};

const GENERIC_STRING_CLIP = 120;
const GENERIC_BYTES_CLIP = 64;

/** Sanitize + clip exactly as the generic string renderer does. */
function clippedString(s, max) {
  const sanitized = String(s).replace(/[\r\n\t\x00-\x1f\x7f]+/g, " ").trim();
  const chars = Array.from(sanitized);
  return chars.length <= max ? sanitized : `${chars.slice(0, max - 1).join("")}…`;
}

/** Clip exactly as the generic bytes renderer does (plain hex slicing). */
function clippedHex(hex, max) {
  const h = String(hex);
  return h.length <= max ? h : `${h.slice(0, max)}…`;
}

// ── The one reviewed allowlist of intentional decoder differences ────────────

/**
 * Every divergence between `decodeEvent` and `decodeGenericEvent` that is by
 * design. Keys are stable identifiers asserted by the suite; each entry lists
 * the corpus fixture ids (or the synthetic boundary case) that exercise it.
 * Add an entry only with a reviewer-approved reason; anything not listed here
 * must show up as shared-field parity in the tests below.
 */
export const INTENTIONAL_DIFFERENCES = Object.freeze({
  "payload.representation": {
    reason:
      "typed payloads are validated camelCase objects per event schema; the generic decoder always emits a `payload.name: \"generic\"` record whose fields are tagged text (`symbol:`, `u64:`, `i128:`, `string:\"…\"`)",
    fixtures: ["claim_created__typical"],
  },
  "meta.version": {
    reason:
      "only the typed path carries the configured contract decoder version; the generic decoder is version-agnostic",
    fixtures: ["claim_challenged__typical"],
  },
  "schema-validation-typed-only": {
    reason:
      "field-type and topic-schema validation (num/addr/amount helpers) exists only in the typed path: a known event with a wrong-typed field decodes to `unknown` with a reason, while the generic decoder still renders the raw tagged text with status `ok`",
    fixtures: ["unknown__malformed"],
    synthetic: "wrong-typed stake field on a claim_challenged wire event",
  },
  "admin-and-unknown-naming": {
    reason:
      "the typed path recognizes admin event names (oracle_changed, ownership_transferred, fee_accrued) and yields admin payloads that the formatter skips; the corpus records those fixtures as payload.name `unknown` for the null-rendering path, while the generic decoder reports the raw eventName with status `ok`",
    fixtures: [
      "admin__fee_accrued",
      "admin__oracle_changed",
      "admin__ownership_transferred",
      "unknown__skip",
    ],
  },
  "string-field-clipping": {
    reason:
      `the generic renderer clips any string/symbol to ${GENERIC_STRING_CLIP} characters; the typed path keeps strings up to its own 2048-character cap, so over-long categories, summaries and questions differ in length only`,
    fixtures: [
      "claim_created__long_category",
      "claim_resolved__long_summary",
      "squad_market_created__long_question",
    ],
  },
  "bytes-field-clipping": {
    reason:
      `the generic renderer clips byte fields to ${GENERIC_BYTES_CLIP} hex characters; the typed claim_resolved decoder keeps the full evidence hash`,
    fixtures: [],
    synthetic: "claim_resolved with a 160-hex-character evidence hash",
  },
});

// ── Diff collection ──────────────────────────────────────────────────────────

/** Collect the allowlisted differences the two decoders show for one event. */
function intentionalDiffKeys({ typedPayload, stringFields, bytesHex }) {
  const keys = ["payload.representation", "meta.version"];
  if (typedPayload.name === "unknown") keys.push("schema-validation-typed-only");
  if (
    typedPayload.name === "unknown" ||
    /^(oracle_changed|ownership_transferred|fee_accrued|fee_policy_)/.test(String(typedPayload.name ?? ""))
  ) {
    keys.push("admin-and-unknown-naming");
  }
  for (const s of stringFields) {
    if (Array.from(String(s)).length > GENERIC_STRING_CLIP) keys.push("string-field-clipping");
  }
  if (typeof bytesHex === "string" && bytesHex.length > GENERIC_BYTES_CLIP) {
    keys.push("bytes-field-clipping");
  }
  return keys;
}

/** Diff keys for one corpus entry, after replaying it through the typed decoder. */
function diffKeysForCorpusEntry(entry) {
  const raw = rawEventForFixture(entry.fixture, entry.id);
  const typed = decodeEvent(
    entry.fixture.event.source,
    raw,
    entry.fixture.event.version || "v1",
  );
  return intentionalDiffKeys({
    typedPayload: typed.payload,
    stringFields: (STRING_FIELDS[typed.payload.name] ?? []).map((k) => typed.payload[k]),
    bytesHex: typed.payload.name === "claim_resolved" ? typed.payload.evidenceHash : undefined,
  });
}

// ── Tests ────────────────────────────────────────────────────────────────────

test("parity corpus: typed decoder reproduces every committed payload, meta and rendering", async () => {
  const corpus = await loadCorpus();
  assert.ok(corpus.length >= 60, `expected the full golden corpus, found ${corpus.length}`);

  for (const { id, fixture } of corpus) {
    const raw = rawEventForFixture(fixture, id);
    const typed = decodeEvent(fixture.event.source, raw, fixture.event.version || "v1");

    // Meta parity with the committed fixture envelope.
    assert.equal(typed.source, fixture.event.source, `${id}: source`);
    assert.equal(typed.contractId, fixture.event.contractId, `${id}: contractId`);
    assert.equal(typed.ledger, fixture.event.ledger, `${id}: ledger`);
    assert.equal(typed.txHash, fixture.event.txHash, `${id}: txHash`);
    assert.equal(typed.at, fixture.event.at, `${id}: at`);
    assert.equal(typed.eventId, fixture.event.eventId, `${id}: eventId`);
    assert.equal(typed.eventType, fixture.event.type ?? "contract", `${id}: eventType`);
    assert.equal(typed.transactionIndex, fixture.event.transactionIndex ?? null, `${id}: transactionIndex`);
    assert.equal(typed.operationIndex, fixture.event.operationIndex ?? null, `${id}: operationIndex`);
    assert.equal(typed.inSuccessfulContractCall, fixture.event.inSuccessfulContractCall ?? null, `${id}: inSuccessfulContractCall`);
    assert.equal(typed.version, fixture.event.version ?? "v1", `${id}: version`);

    // Rendering parity with the committed fixture output (addresses masked).
    const typedMd = formatEvent(CONFIG, typed);
    const typedPlain = formatPlainTextEvent(CONFIG, typed);
    if (fixture.md === null) {
      assert.equal(typedMd, null, `${id}: md rendering must be null`);
      assert.equal(typedPlain, null, `${id}: plain rendering must be null`);
    } else {
      assert.equal(
        maskAddresses(typedMd),
        maskAddresses(fixture.md),
        `${id}: md rendering must match the golden fixture`,
      );
      assert.equal(
        maskAddresses(typedPlain),
        maskAddresses(fixture.plain),
        `${id}: plain rendering must match the golden fixture`,
      );
    }

    // Typed payload parity: identical for notifiable events; admin fixtures are
    // compared on their name, addresses and amounts (their `details` map is a
    // generic echo of the wire fields), and the corpus' unknown fixtures must
    // decode to `unknown` with a reason exactly where a failure is recorded.
    const expected = wireReadyPayload(fixture.event.payload);
    if (SKIP_RENDER_IDS.has(id)) {
      const expectedName = id.startsWith("unknown__") ? "unknown" : expected.name;
      const acceptableNames = id === "unknown__skip" ? [expectedName, expected.eventName] : [expectedName];
      assert.ok(
        acceptableNames.includes(typed.payload.name),
        `${id}: expected payload name ${JSON.stringify(acceptableNames)}, got "${typed.payload.name}"`,
      );
      if (id === "unknown__malformed") {
        assert.equal(typeof typed.payload.reason, "string", `${id}: reason must be a string`);
        assert.match(typed.payload.reason, /claim_challenged\.stake/, `${id}: reason must name the offending field`);
      }
      for (const field of PAYLOAD_ADDRESS_FIELDS) {
        if (typeof expected[field] !== "string") continue;
        const typedValue = typed.payload[field] ?? typed.payload.details?.[field];
        assert.equal(
          typedValue,
          expected[field],
          `${id}: typed admin payload must preserve address field "${field}"`,
        );
      }
      if (typeof expected.amount === "bigint") {
        const typedAmount = typed.payload.amount ?? typed.payload.details?.amount;
        assert.equal(
          typeof typedAmount === "string" ? BigInt(typedAmount) : typedAmount,
          expected.amount,
          `${id}: typed admin payload must preserve the amount`,
        );
      }
      continue;
    }

    assert.deepEqual(
      Object.keys(typed.payload).sort(),
      Object.keys(expected).sort(),
      `${id}: typed payload keys must match the fixture`,
    );
    for (const [key, value] of Object.entries(expected)) {
      assert.deepEqual(
        typed.payload[key],
        value,
        `${id}: typed payload field "${key}" must match the fixture`,
      );
    }
  }
});

test("parity corpus: generic decoder agrees with the typed decoder on shared meta fields", async () => {
  const corpus = await loadCorpus();

  for (const { id, fixture } of corpus) {
    const raw = rawEventForFixture(fixture, id);
    const typed = decodeEvent(fixture.event.source, raw, fixture.event.version || "v1");
    const generic = decodeGenericEvent(raw, fixture.event.source);

    assert.equal(generic.source, typed.source, `${id}: source`);
    assert.equal(generic.contractId, typed.contractId, `${id}: contractId`);
    assert.equal(generic.ledger, typed.ledger, `${id}: ledger`);
    assert.equal(generic.txHash, typed.txHash, `${id}: txHash`);
    assert.equal(generic.at, typed.at, `${id}: at`);
    assert.equal(generic.eventId, typed.eventId, `${id}: eventId`);
    assert.equal(generic.eventType, typed.eventType, `${id}: eventType`);
    assert.equal(generic.transactionIndex, typed.transactionIndex, `${id}: transactionIndex`);
    assert.equal(generic.operationIndex, typed.operationIndex, `${id}: operationIndex`);
    assert.equal(generic.inSuccessfulContractCall, typed.inSuccessfulContractCall, `${id}: inSuccessfulContractCall`);

    if (typed.payload.name !== "unknown") {
      assert.equal(generic.eventName, typed.payload.name, `${id}: eventName`);
      assert.equal(generic.status, "ok", `${id}: a decodable event must render with status ok`);
      assert.equal(generic.topics[0], `symbol:${typed.payload.name}`, `${id}: topic[0] token`);
    }

    // Every intentional divergence observed for this fixture must be listed;
    // the shared-field parity above covers everything else.
    for (const key of diffKeysForCorpusEntry({ id, fixture })) {
      assert.ok(
        Object.hasOwn(INTENTIONAL_DIFFERENCES, key),
        `${id}: unlisted decoder difference "${key}" — add it to INTENTIONAL_DIFFERENCES or restore shared-field parity`,
      );
    }
  }
});

test("parity corpus: identifiers, addresses, amounts and tagged scalars agree across both decoders", async () => {
  const corpus = await loadCorpus();
  const notifiable = corpus.filter(({ id }) => !SKIP_RENDER_IDS.has(id));
  assert.ok(notifiable.length > 0, "corpus must contain notifiable fixtures");

  for (const { id, fixture } of notifiable) {
    const raw = rawEventForFixture(fixture, id);
    const typed = decodeEvent(fixture.event.source, raw, fixture.event.version || "v1");
    const generic = decodeGenericEvent(raw, fixture.event.source);
    const p = typed.payload;
    const valueText = generic.valueSummary;
    const topicText = generic.topics.join(" | ");

    // Identifier parity: topic[1] is the u64 claim/market id on every schema.
    const numericId = p.claimId ?? p.marketId;
    if (numericId !== undefined) {
      assert.equal(
        generic.topics[1],
        `u64:${numericId}`,
        `${id}: generic topic[1] must equal the typed identifier`,
      );
    }

    // Address parity: every typed address appears as an `address:` token.
    for (const field of ADDRESS_FIELDS[p.name] ?? []) {
      const expected = `address:${p[field]}`;
      assert.ok(
        topicText.includes(expected) || valueText.includes(expected),
        `${id}: generic rendering missing address token for "${field}"`,
      );
    }

    // Amount parity: every typed bigint amount appears as an `i128:` token.
    for (const field of AMOUNT_FIELDS[p.name] ?? []) {
      const expected = `i128:${p[field].toString()}`;
      assert.ok(valueText.includes(expected), `${id}: generic rendering missing amount token for "${field}"`);
    }

    // Tagged scalar parity: u32 / u64 fields appear with their typed value.
    for (const [field, tag] of SCALAR_FIELDS[p.name] ?? []) {
      const token = `${tag}:${p[field]}`;
      assert.ok(
        topicText.includes(token) || valueText.includes(token),
        `${id}: generic rendering missing ${tag} token for "${field}"`,
      );
    }

    // String parity up to the generic clipping bound.
    for (const field of STRING_FIELDS[p.name] ?? []) {
      const token = `string:"${clippedString(p[field], GENERIC_STRING_CLIP)}`;
      assert.ok(valueText.includes(token), `${id}: generic rendering missing string token for "${field}"`);
    }

    // Bytes parity up to the generic clipping bound.
    if (p.name === "claim_resolved") {
      assert.ok(
        valueText.includes(`bytes:${clippedHex(p.evidenceHash, GENERIC_BYTES_CLIP)}`),
        `${id}: generic rendering missing evidence-hash token`,
      );
    }
  }
});

test("parity boundary: long strings and long evidence hashes clip only in the generic decoder", () => {
  // String clipping boundary: exactly at and one past the generic bound.
  for (const [category, expectClip] of [
    ["c".repeat(GENERIC_STRING_CLIP), false],
    ["c".repeat(GENERIC_STRING_CLIP + 1), true],
  ]) {
    const raw = {
      id: "boundary-1",
      type: "contract",
      ledger: 9_000,
      ledgerClosedAt: new Date(1_724_009_000 * 1000).toISOString(),
      txHash: "",
      contractId: CONFIG.marketContractId,
      topic: [sym("claim_created"), u64(77), addrVal(CREATOR)],
      value: scMap([["category", str(category)]]),
    };
    const typed = decodeEvent("market", raw, "v1");
    const generic = decodeGenericEvent(raw, "market");
    assert.equal(typed.payload.category, category, "typed decoder keeps the full category");
    assert.ok(
      generic.valueSummary.includes(`string:"${clippedString(category, GENERIC_STRING_CLIP)}`),
      "generic decoder clips the category at the documented bound",
    );
    const diffKeys = intentionalDiffKeys({
      typedPayload: typed.payload,
      stringFields: [typed.payload.category],
      bytesHex: undefined,
    });
    assert.equal(
      diffKeys.includes("string-field-clipping"),
      expectClip,
      "the string-field-clipping allowlist entry must fire exactly past the bound",
    );
  }

  // Bytes clipping boundary: a 160-hex evidence hash clips in the generic path only.
  const longEvidence = "ab".repeat(80); // 160 hex chars > GENERIC_BYTES_CLIP
  const raw = {
    id: "boundary-2",
    type: "contract",
    ledger: 9_001,
    ledgerClosedAt: new Date(1_724_009_001 * 1000).toISOString(),
    txHash: "",
    contractId: CONFIG.marketContractId,
    topic: [sym("claim_resolved"), u64(78)],
    value: scMap([
      ["winner_side", u32(1)],
      ["summary", str("boundary")],
      ["confidence", u32(100)],
      ["evidence_hash", bytesVal(longEvidence)],
    ]),
  };
  const typed = decodeEvent("market", raw, "v1");
  const generic = decodeGenericEvent(raw, "market");
  assert.equal(typed.payload.evidenceHash, longEvidence, "typed decoder keeps the full evidence hash");
  assert.ok(
    generic.valueSummary.includes(`bytes:${clippedHex(longEvidence, GENERIC_BYTES_CLIP)}`),
    "generic decoder clips the evidence hash at the documented bound",
  );
  assert.ok(
    intentionalDiffKeys({
      typedPayload: typed.payload,
      stringFields: [],
      bytesHex: typed.payload.evidenceHash,
    }).includes("bytes-field-clipping"),
    "the bytes-field-clipping allowlist entry must fire for this boundary",
  );
});

test("parity failure case: a wrong-typed amount is unknown for the typed decoder and tagged text for the generic decoder", () => {
  const raw = {
    id: "failure-1",
    type: "contract",
    ledger: 9_002,
    ledgerClosedAt: new Date(1_724_009_002 * 1000).toISOString(),
    txHash: "",
    contractId: CONFIG.marketContractId,
    topic: [sym("claim_challenged"), u64(9), addrVal(CAPTAIN)],
    value: scMap([["stake", str("not-a-number")]]),
  };
  const typed = decodeEvent("market", raw, "v1");
  const generic = decodeGenericEvent(raw, "market");

  assert.equal(typed.payload.name, "unknown");
  assert.match(typed.payload.reason, /claim_challenged\.stake/);
  assert.equal(formatEvent(CONFIG, typed), null, "a malformed event never notifies");

  assert.equal(generic.eventName, "claim_challenged");
  assert.equal(generic.status, "ok");
  assert.ok(
    generic.valueSummary.includes('string:"not-a-number"'),
    "generic decoder still renders the raw tagged value",
  );
  assert.ok(
    intentionalDiffKeys({ typedPayload: typed.payload, stringFields: [], bytesHex: undefined })
      .includes("schema-validation-typed-only"),
    "the schema-validation allowlist entry must fire for this failure case",
  );
});

test("parity allowlist: every entry is reviewed, exercised and points at real fixtures", async () => {
  const corpus = await loadCorpus();
  const ids = new Set(corpus.map((c) => c.id));

  // Every cited corpus fixture must exist and must actually produce its key.
  for (const [key, entry] of Object.entries(INTENTIONAL_DIFFERENCES)) {
    assert.ok(typeof entry.reason === "string" && entry.reason.length > 40, `${key}: reason must be descriptive`);
    const exercised =
      entry.fixtures.some((fixtureId) => ids.has(fixtureId)) || typeof entry.synthetic === "string";
    assert.ok(exercised, `${key}: allowlist entry must cite a corpus fixture or a synthetic case`);

    for (const fixtureId of entry.fixtures) {
      assert.ok(ids.has(fixtureId), `${key}: cited fixture "${fixtureId}" does not exist`);
      const cited = corpus.find((c) => c.id === fixtureId);
      assert.ok(
        diffKeysForCorpusEntry(cited).includes(key),
        `${key}: cited fixture "${fixtureId}" does not exhibit the difference`,
      );
    }
  }

  // No allowlist key may go unexercised by the corpus plus the boundary and
  // failure cases asserted above.
  const observed = new Set([
    "payload.representation",
    "meta.version",
    "string-field-clipping",
    "bytes-field-clipping",
    "schema-validation-typed-only",
  ]);
  for (const entry of corpus) {
    for (const key of diffKeysForCorpusEntry(entry)) observed.add(key);
  }
  for (const key of Object.keys(INTENTIONAL_DIFFERENCES)) {
    assert.ok(observed.has(key), `${key}: allowlist entry is never exercised — remove it or add coverage`);
  }
  assert.equal(
    observed.size,
    Object.keys(INTENTIONAL_DIFFERENCES).length,
    "observed differences must exactly match the allowlist",
  );
});
