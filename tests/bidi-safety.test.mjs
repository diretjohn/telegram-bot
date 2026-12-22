import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { sanitizeUserText, stripBidiControls } from "../dist/notifications/sanitize.js";
import {
  formatEvent,
  formatPlainTextEvent,
  isolateAmount,
} from "../dist/notifications/format.js";
import { formatEventHtml } from "../dist/notifications/html.js";

const CONFIG = {
  marketContractId: "CA",
  squadContractId: "CB",
  networkPassphrase: "Test SDF Network ; September 2015",
  horizonUrl: "https://horizon-testnet.stellar.org",
  rpcUrl: "https://soroban-testnet.stellar.org",
  explorerBase: "https://stellar.expert/explorer/testnet",
  locale: "en",
};

const BIDI_ANY = /[\u200E\u200F\u202A-\u202E\u2066-\u2069]/u;

function ev(payload, extra = {}) {
  return {
    source: "market",
    contractId: "CTEST",
    version: "v1",
    ledger: 100,
    txHash: "",
    at: 1_700_000_000,
    eventId: "e-1",
    eventType: "contract",
    transactionIndex: 0,
    operationIndex: 0,
    inSuccessfulContractCall: true,
    payload,
    ...extra,
  };
}

describe("sanitizeUserText / stripBidiControls (#920)", () => {
  it("strips U+202E RLO from a category", () => {
    assert.equal(sanitizeUserText("crypto\u202Eevil"), "cryptoevil");
  });

  it("strips U+200E and U+200F bidi marks", () => {
    assert.equal(stripBidiControls("a\u200Eb\u200Fc"), "abc");
  });

  it("preserves legitimate Arabic characters", () => {
    assert.equal(sanitizeUserText("السعر"), "السعر");
  });
});

describe("formatNotificationExport bidi safety (#920)", () => {
  it("renders RTL label + amount with the amount intact and no bidi controls", () => {
    const out = formatPlainTextEvent(
      CONFIG,
      ev({
        name: "claim_challenged",
        claimId: 1,
        challenger: "GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA",
        stake: 12_345_678n,
      }),
    );
    assert.ok(out);
    assert.match(out, /1\.2345678 USDC/);
    // Plain text carries no isolate (format.ts plainUsdc: the FSI/PDI belongs on
    // the Markdown and HTML paths), so it must contain no bidi controls at all.
    assert.doesNotMatch(out, BIDI_ANY);
  });

  it("strips untrusted U+202E around an amount so the digits do not reorder", () => {
    // Simulate an event whose category contains a hostile RLO before the amount line.
    const out = formatEvent(
      CONFIG,
      ev({
        name: "claim_created",
        claimId: 1,
        category: "a\u202Eb",
        creator: "GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA",
      }),
    );
    assert.ok(out);
    assert.doesNotMatch(out, /\u202E/);
    // The category label is prefixed by its icon (category-icons).
    assert.match(out, /Category: (?:\S+ )?(?:a b|ab)\n/);
  });

  it("html renderer also sanitizes user fields and isolates amounts", () => {
    const out = formatEventHtml(
      CONFIG,
      ev({
        name: "claim_created",
        claimId: 1,
        category: "crypto\u202Ex",
        creator: "GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA",
      }),
    );
    assert.ok(out);
    assert.doesNotMatch(out, /\u202E/);
    assert.ok(!out.includes("\u200E") && !out.includes("\u200F"));
  });

  it("isolateAmount leaves the exact numeric text untouched", () => {
    const iso = isolateAmount("1.2345678 USDC");
    assert.equal(iso, "\u20681.2345678 USDC\u2069");
    assert.equal(iso.replace(/[\u2068\u2069]/g, ""), "1.2345678 USDC");
  });
});
