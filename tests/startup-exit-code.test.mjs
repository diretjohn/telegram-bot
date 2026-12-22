import assert from "node:assert/strict";
import test from "node:test";

import { GrammyError } from "grammy";

import {
  EXIT_BAD_TOKEN,
  EXIT_ERROR,
  isTelegramAuthenticationError,
  telegramStartExitCode,
} from "../dist/exitCodes.js";

function grammy(errorCode, description, method = "getMe") {
  return new GrammyError(
    `Call to '${method}' failed!`,
    { ok: false, error_code: errorCode, description },
    method,
    {},
  );
}

test("Telegram 401 authentication failures classify as EXIT_BAD_TOKEN (2)", () => {
  assert.equal(EXIT_BAD_TOKEN, 2);
  assert.equal(EXIT_ERROR, 1);
  assert.equal(telegramStartExitCode(grammy(401, "Unauthorized")), EXIT_BAD_TOKEN);
  assert.equal(telegramStartExitCode(grammy(401, "Unauthorized", "getUpdates")), EXIT_BAD_TOKEN);
  assert.equal(telegramStartExitCode(grammy(401, "Unauthorized", "setWebhook")), EXIT_BAD_TOKEN);
  assert.equal(isTelegramAuthenticationError(grammy(401, "Unauthorized")), true);
});

test("duck-typed 401 errors classify as EXIT_BAD_TOKEN", () => {
  for (const err of [
    { error_code: 401, description: "Unauthorized" },
    { status: 401, message: "Unauthorized" },
    { statusCode: 401 },
    { code: 401 },
    { code: "401", message: "Unauthorized" },
    new Error("Call to 'getMe' failed! (401: Unauthorized)"),
    "401: Unauthorized",
  ]) {
    assert.equal(telegramStartExitCode(err), EXIT_BAD_TOKEN, JSON.stringify(err));
    assert.equal(isTelegramAuthenticationError(err), true, JSON.stringify(err));
  }
});

test("other Telegram startup failures remain EXIT_ERROR", () => {
  for (const err of [
    grammy(403, "Forbidden: bot was blocked by the user"),
    grammy(409, "Conflict: terminated by other getUpdates request", "getUpdates"),
    grammy(429, "Too Many Requests: retry after 5", "getMe"),
    grammy(400, "Bad Request: chat not found", "setWebhook"),
    grammy(500, "Internal Server Error"),
    new Error("Network request for 'getMe' failed!"),
    new Error("connect ECONNREFUSED 127.0.0.1:443"),
    new Error("Unauthorized database access"),
    { error_code: 500, description: "Unauthorized" },
    null,
    undefined,
    "boom",
    {},
  ]) {
    assert.equal(telegramStartExitCode(err), EXIT_ERROR, JSON.stringify(err));
    assert.equal(isTelegramAuthenticationError(err), false, JSON.stringify(err));
  }
});
