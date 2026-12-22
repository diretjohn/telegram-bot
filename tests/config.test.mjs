/**
 * Config validation unit tests.
 *
 * Tests the loadConfig / loadStellarConfig fail-fast behaviour, including
 * the new INTER_SEND_DELAY_MS env var and boundary conditions.
 * No live network calls or real credentials needed.
 */

import assert from "node:assert/strict";
import test from "node:test";

import { ConfigError, loadConfig, loadStellarConfig, networkLabel } from "../dist/config.js";

// Valid minimal env for a full bot config.
const VALID_CONTRACT_A = "CAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAABSC4";
const VALID_CONTRACT_B = "CBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBQMF4";

function withEnv(vars, fn) {
  const saved = {};
  for (const [k, v] of Object.entries(vars)) {
    saved[k] = process.env[k];
    if (v === undefined) {
      delete process.env[k];
    } else {
      process.env[k] = v;
    }
  }
  try {
    return fn();
  } finally {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) {
        delete process.env[k];
      } else {
        process.env[k] = v;
      }
    }
  }
}

function validBotEnv(overrides = {}) {
  return {
    BOT_TOKEN: "123456789:" + "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA",
    TELEGRAM_CHAT_ID: "-1001234567890",
    MARKET_CONTRACT_ID: VALID_CONTRACT_A,
    SQUAD_CONTRACT_ID: VALID_CONTRACT_B,
    // Clear any values from the test environment that could interfere.
    POLL_INTERVAL_MS: undefined,
    CONSECUTIVE_FAILURE_EXIT_THRESHOLD: undefined,
    START_LOOKBACK_LEDGERS: undefined,
    CURSOR_FILE: undefined,
    MAX_NOTIFICATIONS_PER_CYCLE: undefined,
    INTER_SEND_DELAY_MS: undefined,
    STELLAR_RPC_URL: undefined,
    STELLAR_HORIZON_URL: undefined,
    STELLAR_NETWORK_PASSPHRASE: undefined,
    TELEGRAM_WEBHOOK_URL: undefined,
    ...overrides,
  };
}

// ── Required fields ───────────────────────────────────────────────────────────

test("loadConfig: throws ConfigError when BOT_TOKEN is missing", () => {
  withEnv(validBotEnv({ BOT_TOKEN: undefined }), () => {
    assert.throws(() => loadConfig(), (err) => {
      assert.ok(err instanceof ConfigError);
      assert.ok(err.problems.some((p) => p.includes("BOT_TOKEN")));
      return true;
    });
  });
});

test("loadConfig: throws ConfigError when TELEGRAM_CHAT_ID is missing", () => {
  withEnv(validBotEnv({ TELEGRAM_CHAT_ID: undefined }), () => {
    assert.throws(() => loadConfig(), (err) => {
      assert.ok(err instanceof ConfigError);
      assert.ok(err.problems.some((p) => p.includes("TELEGRAM_CHAT_ID")));
      return true;
    });
  });
});

test("loadConfig: throws ConfigError when MARKET_CONTRACT_ID is malformed", () => {
  withEnv(validBotEnv({ MARKET_CONTRACT_ID: "not-a-contract-id" }), () => {
    assert.throws(() => loadConfig(), (err) => {
      assert.ok(err instanceof ConfigError);
      assert.ok(err.problems.some((p) => p.includes("MARKET_CONTRACT_ID")));
      return true;
    });
  });
});

test("loadConfig: collects ALL problems in one error", () => {
  withEnv(
    validBotEnv({
      BOT_TOKEN: undefined,
      TELEGRAM_CHAT_ID: undefined,
      MARKET_CONTRACT_ID: "bad",
    }),
    () => {
      assert.throws(() => loadConfig(), (err) => {
        assert.ok(err instanceof ConfigError);
        assert.ok(err.problems.length >= 3, `Expected >= 3 problems, got ${err.problems.length}`);
        return true;
      });
    },
  );
});

// ── INTER_SEND_DELAY_MS ───────────────────────────────────────────────────────

test("loadConfig: INTER_SEND_DELAY_MS defaults to 1500", () => {
  withEnv(validBotEnv(), () => {
    const config = loadConfig();
    assert.equal(config.interSendDelayMs, 1500);
  });
});

test("loadConfig: INTER_SEND_DELAY_MS=0 is accepted (min is 0)", () => {
  withEnv(validBotEnv({ INTER_SEND_DELAY_MS: "0" }), () => {
    const config = loadConfig();
    assert.equal(config.interSendDelayMs, 0);
  });
});

test("loadConfig: INTER_SEND_DELAY_MS=500 is loaded correctly", () => {
  withEnv(validBotEnv({ INTER_SEND_DELAY_MS: "500" }), () => {
    const config = loadConfig();
    assert.equal(config.interSendDelayMs, 500);
  });
});

test("loadConfig: INTER_SEND_DELAY_MS with non-integer value is rejected", () => {
  withEnv(validBotEnv({ INTER_SEND_DELAY_MS: "1.5" }), () => {
    assert.throws(() => loadConfig(), (err) => {
      assert.ok(err instanceof ConfigError);
      assert.ok(
        err.problems.some((p) => p.includes("INTER_SEND_DELAY_MS")),
        `Expected problem about INTER_SEND_DELAY_MS; got: ${JSON.stringify(err.problems)}`,
      );
      return true;
    });
  });
});

test("loadConfig: INTER_SEND_DELAY_MS with negative value is rejected", () => {
  withEnv(validBotEnv({ INTER_SEND_DELAY_MS: "-1" }), () => {
    assert.throws(() => loadConfig(), (err) => {
      assert.ok(err instanceof ConfigError);
      assert.ok(
        err.problems.some((p) => p.includes("INTER_SEND_DELAY_MS")),
        `Expected problem about INTER_SEND_DELAY_MS; got: ${JSON.stringify(err.problems)}`,
      );
      return true;
    });
  });
});

// ── MAX_NOTIFICATIONS_PER_CYCLE ───────────────────────────────────────────────

test("loadConfig: MAX_NOTIFICATIONS_PER_CYCLE defaults to 20", () => {
  withEnv(validBotEnv(), () => {
    const config = loadConfig();
    assert.equal(config.maxNotificationsPerCycle, 20);
  });
});

test("loadConfig: MAX_NOTIFICATIONS_PER_CYCLE=1 is accepted (min is 1)", () => {
  withEnv(validBotEnv({ MAX_NOTIFICATIONS_PER_CYCLE: "1" }), () => {
    const config = loadConfig();
    assert.equal(config.maxNotificationsPerCycle, 1);
  });
});

test("loadConfig: MAX_NOTIFICATIONS_PER_CYCLE=0 is rejected (min is 1)", () => {
  withEnv(validBotEnv({ MAX_NOTIFICATIONS_PER_CYCLE: "0" }), () => {
    assert.throws(() => loadConfig(), (err) => {
      assert.ok(err instanceof ConfigError);
      assert.ok(err.problems.some((p) => p.includes("MAX_NOTIFICATIONS_PER_CYCLE")));
      return true;
    });
  });
});

// ── POLL_INTERVAL_MS ──────────────────────────────────────────────────────────

test("loadConfig: POLL_INTERVAL_MS below 5000 is rejected", () => {
  withEnv(validBotEnv({ POLL_INTERVAL_MS: "4999" }), () => {
    assert.throws(() => loadConfig(), (err) => {
      assert.ok(err instanceof ConfigError);
      assert.ok(err.problems.some((p) => p.includes("POLL_INTERVAL_MS")));
      return true;
    });
  });
});

test("loadConfig: POLL_INTERVAL_MS=5000 is accepted", () => {
  withEnv(validBotEnv({ POLL_INTERVAL_MS: "5000" }), () => {
    const config = loadConfig();
    assert.equal(config.pollIntervalMs, 5000);
  });
});

// ── CONSECUTIVE_FAILURE_EXIT_THRESHOLD ────────────────────────────────────────

test("loadConfig: consecutive RPC failure exit threshold defaults to 5", () => {
  withEnv(validBotEnv(), () => {
    assert.equal(loadConfig().consecutiveFailureExitThreshold, 5);
  });
});

test("loadConfig: consecutive RPC failure exit threshold accepts a positive integer", () => {
  withEnv(validBotEnv({ CONSECUTIVE_FAILURE_EXIT_THRESHOLD: "2" }), () => {
    assert.equal(loadConfig().consecutiveFailureExitThreshold, 2);
  });
});

test("loadConfig: consecutive RPC failure exit threshold rejects zero", () => {
  withEnv(validBotEnv({ CONSECUTIVE_FAILURE_EXIT_THRESHOLD: "0" }), () => {
    assert.throws(() => loadConfig(), (err) => {
      assert.ok(err instanceof ConfigError);
      assert.ok(
        err.problems.some((p) => p.includes("CONSECUTIVE_FAILURE_EXIT_THRESHOLD")),
      );
      return true;
    });
  });
});

// ── Chat ID ───────────────────────────────────────────────────────────────────

test("loadConfig: numeric negative chat id is accepted", () => {
  withEnv(validBotEnv({ TELEGRAM_CHAT_ID: "-1001234567890" }), () => {
    const config = loadConfig();
    assert.equal(config.chatId, "-1001234567890");
  });
});

test("loadConfig: @channelusername is accepted", () => {
  withEnv(validBotEnv({ TELEGRAM_CHAT_ID: "@mychannelname" }), () => {
    const config = loadConfig();
    assert.equal(config.chatId, "@mychannelname");
  });
});

test("loadConfig: invalid chat id format is rejected", () => {
  withEnv(validBotEnv({ TELEGRAM_CHAT_ID: "not-valid" }), () => {
    assert.throws(() => loadConfig(), (err) => {
      assert.ok(err instanceof ConfigError);
      assert.ok(err.problems.some((p) => p.includes("TELEGRAM_CHAT_ID")));
      return true;
    });
  });
});

// ── networkLabel ──────────────────────────────────────────────────────────────

test("networkLabel: returns testnet for the Testnet passphrase", () => {
  const config = {
    networkPassphrase: "Test SDF Network ; September 2015",
    rpcUrl: "https://soroban-testnet.stellar.org",
    horizonUrl: "https://horizon-testnet.stellar.org",
    marketContractId: VALID_CONTRACT_A,
    squadContractId: VALID_CONTRACT_B,
  };
  assert.equal(networkLabel(config), "testnet");
});

test("networkLabel: returns public for the Mainnet passphrase", () => {
  const config = {
    networkPassphrase: "Public Global Stellar Network ; September 2015",
    rpcUrl: "https://soroban-testnet.stellar.org",
    horizonUrl: "https://horizon-testnet.stellar.org",
    marketContractId: VALID_CONTRACT_A,
    squadContractId: VALID_CONTRACT_B,
  };
  assert.equal(networkLabel(config), "public");
});

test("networkLabel: returns custom for an unknown passphrase", () => {
  const config = {
    networkPassphrase: "My Custom Network ; 2025",
    rpcUrl: "http://localhost:8000",
    horizonUrl: "http://localhost:8000",
    marketContractId: VALID_CONTRACT_A,
    squadContractId: VALID_CONTRACT_B,
  };
  assert.equal(networkLabel(config), "custom");
});

// ── loadStellarConfig ─────────────────────────────────────────────────────────

test("loadStellarConfig: succeeds without BOT_TOKEN or TELEGRAM_CHAT_ID", () => {
  withEnv(
    {
      MARKET_CONTRACT_ID: VALID_CONTRACT_A,
      SQUAD_CONTRACT_ID: VALID_CONTRACT_B,
      BOT_TOKEN: undefined,
      TELEGRAM_CHAT_ID: undefined,
      STELLAR_RPC_URL: undefined,
      STELLAR_HORIZON_URL: undefined,
      STELLAR_NETWORK_PASSPHRASE: undefined,
    },
    () => {
      const config = loadStellarConfig();
      assert.equal(config.marketContractId, VALID_CONTRACT_A);
      assert.equal(config.squadContractId, VALID_CONTRACT_B);
    },
  );
});

// ── ConfigError ───────────────────────────────────────────────────────────────

test("ConfigError: message lists all problems and includes copy hint", () => {
  const err = new ConfigError(["problem one", "problem two"]);
  assert.match(err.message, /problem one/);
  assert.match(err.message, /problem two/);
  assert.match(err.message, /\.env/);
  assert.equal(err.name, "ConfigError");
  assert.deepEqual(err.problems, ["problem one", "problem two"]);
});

// ── METRICS_PORT ──────────────────────────────────────────────────────────────

test("loadConfig: METRICS_PORT absent defaults to null (server disabled)", () => {
  withEnv(validBotEnv({ METRICS_PORT: undefined }), () => {
    const config = loadConfig();
    assert.equal(config.metricsPort, null);
  });
});

test("loadConfig: METRICS_PORT empty string defaults to null (server disabled)", () => {
  withEnv(validBotEnv({ METRICS_PORT: "" }), () => {
    const config = loadConfig();
    assert.equal(config.metricsPort, null);
  });
});

test("loadConfig: METRICS_PORT=9090 is accepted and parsed as a number", () => {
  withEnv(validBotEnv({ METRICS_PORT: "9090" }), () => {
    const config = loadConfig();
    assert.equal(config.metricsPort, 9090);
  });
});

test("loadConfig: METRICS_PORT=1 is accepted (minimum valid port)", () => {
  withEnv(validBotEnv({ METRICS_PORT: "1" }), () => {
    const config = loadConfig();
    assert.equal(config.metricsPort, 1);
  });
});

test("loadConfig: METRICS_PORT=65535 is accepted (maximum valid port)", () => {
  withEnv(validBotEnv({ METRICS_PORT: "65535" }), () => {
    const config = loadConfig();
    assert.equal(config.metricsPort, 65535);
  });
});

test("loadConfig: METRICS_PORT=0 is rejected (below minimum)", () => {
  withEnv(validBotEnv({ METRICS_PORT: "0" }), () => {
    assert.throws(() => loadConfig(), (err) => {
      assert.ok(err instanceof ConfigError);
      assert.ok(
        err.problems.some((p) => p.includes("METRICS_PORT")),
        `Expected METRICS_PORT problem; got: ${JSON.stringify(err.problems)}`,
      );
      return true;
    });
  });
});

test("loadConfig: METRICS_PORT=65536 is rejected (above maximum)", () => {
  withEnv(validBotEnv({ METRICS_PORT: "65536" }), () => {
    assert.throws(() => loadConfig(), (err) => {
      assert.ok(err instanceof ConfigError);
      assert.ok(
        err.problems.some((p) => p.includes("METRICS_PORT")),
        `Expected METRICS_PORT problem; got: ${JSON.stringify(err.problems)}`,
      );
      return true;
    });
  });
});

test("loadConfig: METRICS_PORT=-1 is rejected (negative)", () => {
  withEnv(validBotEnv({ METRICS_PORT: "-1" }), () => {
    assert.throws(() => loadConfig(), (err) => {
      assert.ok(err instanceof ConfigError);
      assert.ok(
        err.problems.some((p) => p.includes("METRICS_PORT")),
        `Expected METRICS_PORT problem; got: ${JSON.stringify(err.problems)}`,
      );
      return true;
    });
  });
});

test("loadConfig: METRICS_PORT=9090.5 is rejected (non-integer)", () => {
  withEnv(validBotEnv({ METRICS_PORT: "9090.5" }), () => {
    assert.throws(() => loadConfig(), (err) => {
      assert.ok(err instanceof ConfigError);
      assert.ok(
        err.problems.some((p) => p.includes("METRICS_PORT")),
        `Expected METRICS_PORT problem; got: ${JSON.stringify(err.problems)}`,
      );
      return true;
    });
  });
});

test("loadConfig: METRICS_PORT=notanumber is rejected", () => {
  withEnv(validBotEnv({ METRICS_PORT: "notanumber" }), () => {
    assert.throws(() => loadConfig(), (err) => {
      assert.ok(err instanceof ConfigError);
      assert.ok(
        err.problems.some((p) => p.includes("METRICS_PORT")),
        `Expected METRICS_PORT problem; got: ${JSON.stringify(err.problems)}`,
      );
      return true;
    });
  });
});

test("loadConfig: METRICS_PORT problem is collected alongside other problems", () => {
  // METRICS_PORT=0 is invalid AND BOT_TOKEN is missing — both should appear.
  withEnv(validBotEnv({ BOT_TOKEN: undefined, METRICS_PORT: "0" }), () => {
    assert.throws(() => loadConfig(), (err) => {
      assert.ok(err instanceof ConfigError);
      assert.ok(
        err.problems.some((p) => p.includes("BOT_TOKEN")),
        `Expected BOT_TOKEN problem; got: ${JSON.stringify(err.problems)}`,
      );
      assert.ok(
        err.problems.some((p) => p.includes("METRICS_PORT")),
        `Expected METRICS_PORT problem; got: ${JSON.stringify(err.problems)}`,
      );
      return true;
    });
  });
});

// ── Atom feed ─────────────────────────────────────────────────────────────────

test("loadConfig: Atom feed is disabled by default with a bounded retention cap", () => {
  withEnv(
    validBotEnv({
      ATOM_FEED_ENABLED: undefined,
      ATOM_FEED_MAX_ENTRIES: undefined,
      ATOM_FEED_SELF_URL: undefined,
    }),
    () => {
      const config = loadConfig();
      assert.equal(config.atomFeedEnabled, false);
      assert.equal(config.atomFeedMaxEntries, 50);
      assert.equal(config.atomFeedSelfUrl, null);
    },
  );
});

test("loadConfig: ATOM_FEED_ENABLED=true enables the read-only feed", () => {
  withEnv(validBotEnv({ ATOM_FEED_ENABLED: "true" }), () => {
    assert.equal(loadConfig().atomFeedEnabled, true);
  });
});

test("loadConfig: ATOM_FEED_MAX_ENTRIES=1 is the minimum accepted cap", () => {
  withEnv(validBotEnv({ ATOM_FEED_MAX_ENTRIES: "1" }), () => {
    assert.equal(loadConfig().atomFeedMaxEntries, 1);
  });
});

test("loadConfig: ATOM_FEED_MAX_ENTRIES=0 is rejected", () => {
  withEnv(validBotEnv({ ATOM_FEED_MAX_ENTRIES: "0" }), () => {
    assert.throws(() => loadConfig(), (err) => {
      assert.ok(err instanceof ConfigError);
      assert.ok(err.problems.some((p) => p.includes("ATOM_FEED_MAX_ENTRIES")));
      return true;
    });
  });
});

test("loadConfig: ATOM_FEED_SELF_URL accepts https and rejects http", () => {
  withEnv(validBotEnv({ ATOM_FEED_SELF_URL: "https://example.invalid/atom" }), () => {
    assert.equal(loadConfig().atomFeedSelfUrl, "https://example.invalid/atom");
  });
  withEnv(validBotEnv({ ATOM_FEED_SELF_URL: "http://example.invalid/atom" }), () => {
    assert.throws(() => loadConfig(), (err) => {
      assert.ok(err instanceof ConfigError);
      assert.ok(err.problems.some((p) => p.includes("ATOM_FEED_SELF_URL")));
      return true;
    });
  });
});

// ── Strict plain decimal integer & port validation (#1339) ────────────────────

test("loadConfig: int() rejects hex, octal, binary, exponent, plus-prefixed, decimal, and unsafe integer spellings", () => {
  const badSpellings = [
    "0x2710",
    "0o23420",
    "0b10011100010000",
    "1e4",
    "1E4",
    "+10000",
    "10000.0",
    "9007199254740992", // Number.MAX_SAFE_INTEGER + 1
    "999999999999999999999",
  ];
  for (const raw of badSpellings) {
    withEnv(validBotEnv({ POLL_INTERVAL_MS: raw }), () => {
      assert.throws(
        () => loadConfig(),
        (err) => {
          assert.ok(err instanceof ConfigError);
          assert.ok(
            err.problems.some((p) => p.includes("POLL_INTERVAL_MS")),
            `Expected POLL_INTERVAL_MS rejection for "${raw}", got: ${JSON.stringify(err.problems)}`,
          );
          return true;
        },
      );
    });
  }
});

test("loadConfig: optionalPort() (METRICS_PORT) and optionalPositiveInt() reject hex, exponent, and out-of-range spellings", () => {
  for (const raw of ["0x1f90", "8e3", "+8080", "8080.0", "65536", "9007199254740993"]) {
    withEnv(validBotEnv({ METRICS_PORT: raw }), () => {
      assert.throws(() => loadConfig(), (err) => {
        assert.ok(err instanceof ConfigError);
        assert.ok(
          err.problems.some((p) => p.includes("METRICS_PORT")),
          `Expected METRICS_PORT rejection for "${raw}", got: ${JSON.stringify(err.problems)}`,
        );
        return true;
      });
    });
  }

  for (const raw of ["0x10", "1e2", "+42", "42.0", "9007199254740993"]) {
    withEnv(validBotEnv({ TELEGRAM_MARKET_MESSAGE_THREAD_ID: raw }), () => {
      assert.throws(() => loadConfig(), (err) => {
        assert.ok(err instanceof ConfigError);
        assert.ok(
          err.problems.some((p) => p.includes("TELEGRAM_MARKET_MESSAGE_THREAD_ID")),
          `Expected TELEGRAM_MARKET_MESSAGE_THREAD_ID rejection for "${raw}", got: ${JSON.stringify(err.problems)}`,
        );
        return true;
      });
    });
  }
});

test("loadConfig: HEALTH_PORT and PORT fallback reject hex, exponent, and ports > 65535", () => {
  for (const raw of ["0x1f90", "8e3", "+8080", "65536", "9007199254740993"]) {
    withEnv(validBotEnv({ HEALTH_PORT: raw }), () => {
      assert.throws(() => loadConfig(), (err) => {
        assert.ok(err instanceof ConfigError);
        assert.ok(
          err.problems.some((p) => p.includes("HEALTH_PORT")),
          `Expected HEALTH_PORT rejection for "${raw}", got: ${JSON.stringify(err.problems)}`,
        );
        return true;
      });
    });

    // When HEALTH_PORT is unset, invalid PORT spellings must never override the default 8787.
    withEnv(validBotEnv({ HEALTH_PORT: undefined, PORT: raw }), () => {
      assert.equal(loadConfig().healthPort, 8787);
    });
  }

  // Plain decimal 65535 is accepted for both HEALTH_PORT and PORT fallback.
  withEnv(validBotEnv({ HEALTH_PORT: "65535" }), () => {
    assert.equal(loadConfig().healthPort, 65535);
  });
  withEnv(validBotEnv({ HEALTH_PORT: undefined, PORT: "65535" }), () => {
    assert.equal(loadConfig().healthPort, 65535);
  });
});

// ── Webhook URL ───────────────────────────────────────────────────────────────

test("loadConfig: TELEGRAM_WEBHOOK_URL with http:// is rejected", () => {
  withEnv(validBotEnv({ TELEGRAM_WEBHOOK_URL: "http://bot.example.invalid/hook" }), () => {
    assert.throws(() => loadConfig(), (err) => {
      assert.ok(err instanceof ConfigError);
      assert.ok(
        err.problems.some((p) => p.includes("TELEGRAM_WEBHOOK_URL") && p.includes("https://")),
      );
      return true;
    });
  });
});

test("loadConfig: TELEGRAM_WEBHOOK_URL with https:// is accepted", () => {
  withEnv(validBotEnv({ TELEGRAM_WEBHOOK_URL: "https://bot.example.invalid/hook" }), () => {
    assert.equal(loadConfig().telegramWebhookUrl, "https://bot.example.invalid/hook");
  });
});

test("loadConfig: TELEGRAM_WEBHOOK_URL that is not a URL is rejected", () => {
  withEnv(validBotEnv({ TELEGRAM_WEBHOOK_URL: "not a url" }), () => {
    assert.throws(() => loadConfig(), (err) => {
      assert.ok(err instanceof ConfigError);
      assert.ok(err.problems.some((p) => p.includes("TELEGRAM_WEBHOOK_URL")));
      return true;
    });
  });
});

test("loadConfig: long polling without TELEGRAM_WEBHOOK_URL is unaffected", () => {
  withEnv(validBotEnv(), () => {
    assert.equal(loadConfig().telegramWebhookUrl, null);
  });
});
