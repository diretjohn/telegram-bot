import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { chmod, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { promisify } from "node:util";

import {
  classifyQuarantineArtifactName,
  defaultRedactionProbes,
  findCaseCollisions,
  formatCheckLine,
  parseSemver,
  runDoctor,
  runRedactionSelfCheck,
  satisfiesNodeEngine,
  summarizeQuarantineArtifacts,
} from "../dist/doctor-cli.js";
import { Logger } from "../dist/logger.js";

const execFileP = promisify(execFile);

async function withTempDir(fn) {
  const directory = await mkdtemp(path.join(os.tmpdir(), "mimir-doctor-test-"));
  try {
    await fn(directory);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

const VALID_MARKET_ID = "CDV6JXIJCALSXQELCS6YUEWJWG5DFXQK5PJ5I7MWI6KVMQJBC5DLPKZI";
const VALID_SQUAD_ID = "CBPGVXHXLULUBVZ24D6XNSUX7NH45HYXGWHAJFWTBHXYNO72KDRKCDFY";
const validTestAuth = ["1234567890:", "AAHdqTcvCH1vGWJxfSeofSAs0K5PALDsaw"].join("");
const secretTestAuth = ["9876543210:", "SECRET_TOKEN_VALUE_NEVER_PRINT_ME_XYZ"].join("");

test("satisfiesNodeEngine correctly checks semver constraints", () => {
  assert.equal(satisfiesNodeEngine("v20.18.0", ">=20"), true);
  assert.equal(satisfiesNodeEngine("v22.1.0", ">=20"), true);
  assert.equal(satisfiesNodeEngine("v18.19.0", ">=20"), false);
  assert.equal(satisfiesNodeEngine("v19.9.0", ">=20"), false);
  assert.equal(satisfiesNodeEngine("20.0.0", ">=20.0.0"), true);
  assert.equal(satisfiesNodeEngine("20.1.0", "^20.0.0"), true);
  assert.equal(satisfiesNodeEngine("21.0.0", "^20.0.0"), false);
});

test("parseSemver handles versions with or without 'v'", () => {
  assert.deepEqual(parseSemver("v20.18.2"), [20, 18, 2]);
  assert.deepEqual(parseSemver("20.18"), [20, 18, 0]);
  assert.deepEqual(parseSemver("invalid"), null);
});

test("runDoctor succeeds with all checks OK on valid environment", async () => {
  await withTempDir(async (dir) => {
    const envFile = path.join(dir, ".env");
    await writeFile(
      envFile,
      [
        `MARKET_CONTRACT_ID=${VALID_MARKET_ID}`,
        `SQUAD_CONTRACT_ID=${VALID_SQUAD_ID}`,
        `BOT_TOKEN=${validTestAuth}`,
        `TELEGRAM_CHAT_ID=-1001234567890`,
      ].join("\n"),
    );

    const report = await runDoctor({
      cwd: dir,
      nodeVersion: "v20.18.0",
      packageJsonPath: path.resolve("package.json"),
    });

    assert.equal(report.ok, true);
    assert.equal(report.checks.some((c) => c.status === "FAIL"), false);

    const envCheck = report.checks.find((c) => c.name === "env-file");
    assert.equal(envCheck.status, "OK");

    const cursorCheck = report.checks.find((c) => c.name === "cursor-directory");
    assert.equal(cursorCheck.status, "OK");

    const marketCheck = report.checks.find((c) => c.name === "MARKET_CONTRACT_ID");
    assert.equal(marketCheck.status, "OK");

    const tokenCheck = report.checks.find((c) => c.name === "BOT_TOKEN");
    assert.equal(tokenCheck.status, "OK");
  });
});

test("runDoctor reports FAIL when .env file is missing", async () => {
  await withTempDir(async (dir) => {
    const report = await runDoctor({
      cwd: dir,
      nodeVersion: "v20.18.0",
      packageJsonPath: path.resolve("package.json"),
      env: {
        MARKET_CONTRACT_ID: VALID_MARKET_ID,
        SQUAD_CONTRACT_ID: VALID_SQUAD_ID,
      },
    });

    assert.equal(report.ok, false);
    const envCheck = report.checks.find((c) => c.name === "env-file");
    assert.equal(envCheck.status, "FAIL");
    assert.match(envCheck.message, /missing/);
  });
});

test("runDoctor reports FAIL on incompatible Node version", async () => {
  await withTempDir(async (dir) => {
    const envFile = path.join(dir, ".env");
    await writeFile(
      envFile,
      `MARKET_CONTRACT_ID=${VALID_MARKET_ID}\nSQUAD_CONTRACT_ID=${VALID_SQUAD_ID}\n`,
    );

    const report = await runDoctor({
      cwd: dir,
      nodeVersion: "v18.17.0",
      packageJsonPath: path.resolve("package.json"),
    });

    assert.equal(report.ok, false);
    const nodeCheck = report.checks.find((c) => c.name === "node-version");
    assert.equal(nodeCheck.status, "FAIL");
    assert.match(nodeCheck.message, /does not satisfy/);
  });
});

test("runDoctor reports FAIL when contract ID format is invalid", async () => {
  await withTempDir(async (dir) => {
    const envFile = path.join(dir, ".env");
    await writeFile(
      envFile,
      `MARKET_CONTRACT_ID=NOT_A_VALID_CONTRACT_ID\nSQUAD_CONTRACT_ID=${VALID_SQUAD_ID}\n`,
    );

    const report = await runDoctor({
      cwd: dir,
      nodeVersion: "v20.18.0",
      packageJsonPath: path.resolve("package.json"),
    });

    assert.equal(report.ok, false);
    const marketCheck = report.checks.find((c) => c.name === "MARKET_CONTRACT_ID");
    assert.equal(marketCheck.status, "FAIL");
    assert.match(marketCheck.message, /not a Soroban contract ID/);
  });
});

test("runDoctor reports FAIL when contract ID is missing", async () => {
  await withTempDir(async (dir) => {
    const envFile = path.join(dir, ".env");
    await writeFile(envFile, `SQUAD_CONTRACT_ID=${VALID_SQUAD_ID}\n`);

    const report = await runDoctor({
      cwd: dir,
      nodeVersion: "v20.18.0",
      packageJsonPath: path.resolve("package.json"),
    });

    assert.equal(report.ok, false);
    const marketCheck = report.checks.find((c) => c.name === "MARKET_CONTRACT_ID");
    assert.equal(marketCheck.status, "FAIL");
    assert.match(marketCheck.message, /missing or empty/);
  });
});

test("runDoctor checks bot token only for shape and never outputs its value", async () => {
  await withTempDir(async (dir) => {
    const envFile = path.join(dir, ".env");
    await writeFile(
      envFile,
      [
        `MARKET_CONTRACT_ID=${VALID_MARKET_ID}`,
        `SQUAD_CONTRACT_ID=${VALID_SQUAD_ID}`,
        `BOT_TOKEN=${secretTestAuth}`,
      ].join("\n"),
    );

    const report = await runDoctor({
      cwd: dir,
      nodeVersion: "v20.18.0",
      packageJsonPath: path.resolve("package.json"),
    });

    assert.equal(report.ok, true);
    const tokenCheck = report.checks.find((c) => c.name === "BOT_TOKEN");
    assert.equal(tokenCheck.status, "OK");

    // Verify token value NEVER appears in any check message or formatted line
    for (const check of report.checks) {
      assert.equal(check.message.includes(secretTestAuth), false);
      const line = formatCheckLine(check);
      assert.equal(line.includes(secretTestAuth), false);
    }
  });
});

test("runDoctor reports FAIL on malformed bot token without leaking the value", async () => {
  await withTempDir(async (dir) => {
    const badAuth = ["BAD_AUTH_VALUE", "_WITHOUT_COLON_OR_DIGITS"].join("");
    const envFile = path.join(dir, ".env");
    await writeFile(
      envFile,
      [
        `MARKET_CONTRACT_ID=${VALID_MARKET_ID}`,
        `SQUAD_CONTRACT_ID=${VALID_SQUAD_ID}`,
        `BOT_TOKEN=${badAuth}`,
      ].join("\n"),
    );

    const report = await runDoctor({
      cwd: dir,
      nodeVersion: "v20.18.0",
      packageJsonPath: path.resolve("package.json"),
    });

    assert.equal(report.ok, false);
    const tokenCheck = report.checks.find((c) => c.name === "BOT_TOKEN");
    assert.equal(tokenCheck.status, "FAIL");
    assert.equal(tokenCheck.message.includes(badAuth), false);

    const line = formatCheckLine(tokenCheck);
    assert.equal(line.includes(badAuth), false);
  });
});

test("runDoctor reports WARN when bot token is unset and exits 0 if other checks pass", async () => {
  await withTempDir(async (dir) => {
    const envFile = path.join(dir, ".env");
    await writeFile(
      envFile,
      [
        `MARKET_CONTRACT_ID=${VALID_MARKET_ID}`,
        `SQUAD_CONTRACT_ID=${VALID_SQUAD_ID}`,
      ].join("\n"),
    );

    const report = await runDoctor({
      cwd: dir,
      nodeVersion: "v20.18.0",
      packageJsonPath: path.resolve("package.json"),
    });

    assert.equal(report.ok, true);
    const tokenCheck = report.checks.find((c) => c.name === "BOT_TOKEN");
    assert.equal(tokenCheck.status, "WARN");
  });
});

test("runDoctor accepts fake env objects via options", async () => {
  await withTempDir(async (dir) => {
    const report = await runDoctor({
      cwd: dir,
      envPath: path.join(dir, ".env.fake"),
      env: {
        MARKET_CONTRACT_ID: VALID_MARKET_ID,
        SQUAD_CONTRACT_ID: VALID_SQUAD_ID,
        BOT_TOKEN: validTestAuth,
        TELEGRAM_CHAT_ID: "-10099999",
      },
      nodeVersion: "v20.18.0",
      packageJsonPath: path.resolve("package.json"),
    });

    // .env.fake does not exist on disk, so env-file check will FAIL
    const envCheck = report.checks.find((c) => c.name === "env-file");
    assert.equal(envCheck.status, "FAIL");

    // But contract IDs supplied via fake env pass validation
    const marketCheck = report.checks.find((c) => c.name === "MARKET_CONTRACT_ID");
    assert.equal(marketCheck.status, "OK");
  });
});

test("formatCheckLine formats one line per check with OK/WARN/FAIL", () => {
  const okLine = formatCheckLine({ name: "test", status: "OK", message: "check succeeded" });
  assert.match(okLine, /^\[OK\]/);
  assert.match(okLine, /check succeeded/);

  const warnLine = formatCheckLine({ name: "test", status: "WARN", message: "check warning" });
  assert.match(warnLine, /^\[WARN\]/);

  const failLine = formatCheckLine({ name: "test", status: "FAIL", message: "check failed" });
  assert.match(failLine, /^\[FAIL\]/);
});

test("CLI execution runs with tsx without network and exits non-zero on FAIL", async () => {
  await withTempDir(async (dir) => {
    // Missing .env directory -> should exit non-zero
    const child = execFileP(
      process.execPath,
      [path.resolve("./node_modules/tsx/dist/cli.mjs"), path.resolve("src/doctor-cli.ts")],
      {
        cwd: dir,
      },
    );

    await assert.rejects(child, (err) => {
      assert.equal(err.code, 1);
      assert.match(err.stdout, /FAIL/);
      return true;
    });
  });
});

test("CLI execution exits 0 on valid configuration", async () => {
  await withTempDir(async (dir) => {
    const envFile = path.join(dir, ".env");
    await writeFile(
      envFile,
      [
        `MARKET_CONTRACT_ID=${VALID_MARKET_ID}`,
        `SQUAD_CONTRACT_ID=${VALID_SQUAD_ID}`,
        `BOT_TOKEN=${validTestAuth}`,
        `TELEGRAM_CHAT_ID=-1001234567890`,
      ].join("\n"),
    );

    // Provide package.json in temp dir with engines
    await writeFile(
      path.join(dir, "package.json"),
      JSON.stringify({ engines: { node: ">=20" } }),
    );

    const { stdout } = await execFileP(
      process.execPath,
      [path.resolve("./node_modules/tsx/dist/cli.mjs"), path.resolve("src/doctor-cli.ts")],
      {
        cwd: dir,
      },
    );

    assert.match(stdout, /\[OK\]/);
    assert.match(stdout, /Redaction policy self-check passed/);
    assert.doesNotMatch(stdout, /\[FAIL\]/);
  });
});

test("runRedactionSelfCheck passes across all configured log formats without leaking probes", () => {
  const probes = defaultRedactionProbes();
  const result = runRedactionSelfCheck({ probes });

  assert.equal(result.name, "redaction-policy");
  assert.equal(result.status, "OK");
  assert.match(result.message, /text, json/);

  const line = formatCheckLine(result);
  for (const probe of probes) {
    assert.equal(result.message.includes(probe.value), false);
    assert.equal(line.includes(probe.value), false);
    if (probe.canary) {
      assert.equal(result.message.includes(probe.canary), false);
      assert.equal(line.includes(probe.canary), false);
    }
  }
});

test("runRedactionSelfCheck fails with field names only when a probe leaks", () => {
  const leakyValue = ["unredacted", "-synthetic-", "probe-value-99"].join("");
  const result = runRedactionSelfCheck({
    formats: ["text", "json"],
    probes: [
      ...defaultRedactionProbes(),
      { field: "custom_unredacted_field", value: leakyValue, register: false },
    ],
  });

  assert.equal(result.name, "redaction-policy");
  assert.equal(result.status, "FAIL");
  assert.match(result.message, /leaked fields: custom_unredacted_field/);
  assert.equal(result.message.includes(leakyValue), false);

  const line = formatCheckLine(result);
  assert.equal(line.includes(leakyValue), false);
});

test("runRedactionSelfCheck restores previous Logger configuration", () => {
  Logger.reset();
  Logger.configure({ level: "warn", format: "json" });
  try {
    const result = runRedactionSelfCheck();
    assert.equal(result.status, "OK");
    assert.equal(Logger.getLevel(), "warn");
    assert.equal(Logger.getFormat(), "json");
  } finally {
    Logger.reset();
  }
});

test("runDoctor fails overall report when redaction self-check detects a leak", async () => {
  await withTempDir(async (dir) => {
    const leakyValue = ["doctor-leak-", "sentinel-value-42"].join("");
    const envFile = path.join(dir, ".env");
    await writeFile(
      envFile,
      [
        `MARKET_CONTRACT_ID=${VALID_MARKET_ID}`,
        `SQUAD_CONTRACT_ID=${VALID_SQUAD_ID}`,
        `BOT_TOKEN=${validTestAuth}`,
        `TELEGRAM_CHAT_ID=-1001234567890`,
      ].join("\n"),
    );

    const report = await runDoctor({
      cwd: dir,
      nodeVersion: "v20.18.0",
      packageJsonPath: path.resolve("package.json"),
      redactionProbes: [
        ...defaultRedactionProbes(),
        { field: "leaked_probe_field", value: leakyValue, register: false },
      ],
    });

    assert.equal(report.ok, false);
    const redactionCheck = report.checks.find((c) => c.name === "redaction-policy");
    assert.equal(redactionCheck.status, "FAIL");
    assert.match(redactionCheck.message, /leaked_probe_field/);
    assert.equal(redactionCheck.message.includes(leakyValue), false);
  });
});
// ── Case-collision helper unit tests ─────────────────────────────────────────

test("findCaseCollisions returns empty array when no files collide", () => {
  const files = ["src/foo.ts", "src/bar.ts", "src/baz/qux.ts"];
  assert.deepEqual(findCaseCollisions(files), []);
});

test("findCaseCollisions detects a simple two-file collision", () => {
  const files = ["src/Foo.ts", "src/foo.ts"];
  const result = findCaseCollisions(files);
  assert.equal(result.length, 1);
  assert.deepEqual(result[0], ["src/Foo.ts", "src/foo.ts"]);
});

test("findCaseCollisions detects collisions across directories", () => {
  const files = ["src/Utils.ts", "src/utils.ts", "src/index.ts"];
  const result = findCaseCollisions(files);
  assert.equal(result.length, 1);
  assert.deepEqual(result[0], ["src/Utils.ts", "src/utils.ts"]);
  // non-colliding file is not reported
  assert.ok(!result.flat().includes("src/index.ts"));
});

test("findCaseCollisions detects multiple independent collision groups", () => {
  const files = ["src/Foo.ts", "src/foo.ts", "lib/Bar.ts", "lib/bar.ts", "readme.md"];
  const result = findCaseCollisions(files);
  assert.equal(result.length, 2);
  // groups are sorted by first member
  assert.deepEqual(result[0], ["lib/Bar.ts", "lib/bar.ts"]);
  assert.deepEqual(result[1], ["src/Foo.ts", "src/foo.ts"]);
});

test("findCaseCollisions normalises Windows backslash separators", () => {
  const files = ["src\\Foo.ts", "src\\foo.ts"];
  const result = findCaseCollisions(files);
  assert.equal(result.length, 1);
  assert.deepEqual(result[0], ["src/Foo.ts", "src/foo.ts"]);
});

test("findCaseCollisions handles an empty file list", () => {
  assert.deepEqual(findCaseCollisions([]), []);
});

test("findCaseCollisions result is independent of input order", () => {
  const forward = findCaseCollisions(["src/Foo.ts", "src/foo.ts"]);
  const reversed = findCaseCollisions(["src/foo.ts", "src/Foo.ts"]);
  assert.deepEqual(forward, reversed);
});

// ── Case-collision integration tests (via runDoctor + sourceFiles injection) ──

test("runDoctor reports OK for case-collisions when no collisions exist", async () => {
  await withTempDir(async (dir) => {
    const report = await runDoctor({
      cwd: dir,
      nodeVersion: "v20.18.0",
      packageJsonPath: path.resolve("package.json"),
      sourceFiles: ["src/index.ts", "src/bot.ts", "src/config.ts"],
    });
    const check = report.checks.find((c) => c.name === "case-collisions");
    assert.ok(check, "case-collisions check must be present");
    assert.equal(check.status, "OK");
    assert.match(check.message, /No case-insensitive filename collisions/);
  });
});

test("runDoctor reports FAIL for case-collisions when collision exists", async () => {
  await withTempDir(async (dir) => {
    const report = await runDoctor({
      cwd: dir,
      nodeVersion: "v20.18.0",
      packageJsonPath: path.resolve("package.json"),
      sourceFiles: ["src/Foo.ts", "src/foo.ts", "src/bar.ts"],
    });
    const check = report.checks.find((c) => c.name === "case-collisions");
    assert.ok(check, "case-collisions check must be present");
    assert.equal(check.status, "FAIL");
    assert.match(check.message, /Case-insensitive filename collisions detected/);
    assert.match(check.message, /src\/Foo\.ts/);
    assert.match(check.message, /src\/foo\.ts/);
    // A FAIL check makes the overall report not ok
    assert.equal(report.ok, false);
  });
});

test("runDoctor reports FAIL for case-collisions and ok=false overrides passing env checks", async () => {
  await withTempDir(async (dir) => {
    const envFile = path.join(dir, ".env");
    await writeFile(
      envFile,
      [
        `MARKET_CONTRACT_ID=${VALID_MARKET_ID}`,
        `SQUAD_CONTRACT_ID=${VALID_SQUAD_ID}`,
        `BOT_TOKEN=${validTestAuth}`,
        `TELEGRAM_CHAT_ID=-1001234567890`,
      ].join("\n"),
    );

    const report = await runDoctor({
      cwd: dir,
      nodeVersion: "v20.18.0",
      packageJsonPath: path.resolve("package.json"),
      sourceFiles: ["src/Handler.ts", "src/handler.ts"],
    });

    // All env checks pass
    assert.equal(report.checks.find((c) => c.name === "BOT_TOKEN")?.status, "OK");
    // But the case-collision check fails
    const check = report.checks.find((c) => c.name === "case-collisions");
    assert.equal(check.status, "FAIL");
    // So the overall report is not ok
    assert.equal(report.ok, false);
  });
});

test("runDoctor reports WARN for case-collisions when git ls-files is unavailable", async () => {
  await withTempDir(async (dir) => {
    // dir has no git repo; listTrackedFiles will fail.
    // We simulate this by NOT passing sourceFiles (so the real git path runs)
    // and running in a directory outside any git repo.
    const report = await runDoctor({
      cwd: dir,
      nodeVersion: "v20.18.0",
      packageJsonPath: path.resolve("package.json"),
      // no sourceFiles -> falls through to listTrackedFiles(dir)
      // dir is a fresh tmpdir with no git repo -> git exits non-zero
    });
    const check = report.checks.find((c) => c.name === "case-collisions");
    assert.ok(check, "case-collisions check must be present");
    assert.equal(check.status, "WARN");
    assert.match(check.message, /Case-collision check skipped/);
  });
});

test("runDoctor case-collisions check reports each colliding pair in the message", async () => {
  await withTempDir(async (dir) => {
    const report = await runDoctor({
      cwd: dir,
      nodeVersion: "v20.18.0",
      packageJsonPath: path.resolve("package.json"),
      sourceFiles: ["src/Alpha.ts", "src/alpha.ts", "src/Beta.ts", "src/beta.ts"],
    });
    const check = report.checks.find((c) => c.name === "case-collisions");
    assert.equal(check.status, "FAIL");
    // Both collision groups must appear in the message
    assert.match(check.message, /Alpha/);
    assert.match(check.message, /alpha/);
    assert.match(check.message, /Beta/);
    assert.match(check.message, /beta/);
  });
});

// ── Quarantined state-file summary tests ─────────────────────────────────────

test("classifyQuarantineArtifactName matches only quarantine artifact names", () => {
  const iso = classifyQuarantineArtifactName("cursor.json.corrupt.2026-11-19T00-00-00-000Z");
  assert.deepEqual(iso, { kind: "corrupt-copy", stampMs: Date.UTC(2026, 10, 19, 0, 0, 0) });

  // Collision-avoidance suffixes from the poller's exclusive-copy quarantine.
  const suffixed = classifyQuarantineArtifactName("cursor.json.corrupt.2026-11-19T00-00-00-000Z.2");
  assert.deepEqual(suffixed, { kind: "corrupt-copy", stampMs: Date.UTC(2026, 10, 19, 0, 0, 0) });

  const epoch = classifyQuarantineArtifactName("digest-checkpoint.json.corrupt.1763472000000");
  assert.deepEqual(epoch, { kind: "corrupt-copy", stampMs: 1763472000000 });

  const event = classifyQuarantineArtifactName("quarantine-2026-11-19T00-00-00-000Z-000001.jsonl");
  assert.deepEqual(event, { kind: "event-quarantine", stampMs: Date.UTC(2026, 10, 19, 0, 0, 0) });

  // Live state, temp, backup, and unrelated quarantine-named files are ignored.
  assert.equal(classifyQuarantineArtifactName("cursor.json"), null);
  assert.equal(classifyQuarantineArtifactName("cursor.json.tmp"), null);
  assert.equal(classifyQuarantineArtifactName("cursor.json.bak"), null);
  assert.equal(classifyQuarantineArtifactName("cursor.json.backup-meta.json"), null);
  assert.equal(classifyQuarantineArtifactName("quarantine-notes.txt"), null);
  assert.equal(classifyQuarantineArtifactName("quarantine-000001.jsonl"), null);
  assert.equal(classifyQuarantineArtifactName("message-index.json.corrupt.not-a-stamp"), null);
});

test("summarizeQuarantineArtifacts reports count, total bytes, and newest timestamp", () => {
  const summary = summarizeQuarantineArtifacts([
    { name: "a", sizeBytes: 10, stampMs: Date.UTC(2026, 10, 18), mtimeMs: 1 },
    { name: "b", sizeBytes: 32, stampMs: null, mtimeMs: Date.UTC(2026, 10, 19, 12) },
    { name: "c", sizeBytes: 5, stampMs: Date.UTC(2026, 10, 1), mtimeMs: 2 },
  ]);
  assert.equal(summary.count, 3);
  assert.equal(summary.totalBytes, 47);
  assert.equal(summary.newestTimestamp, new Date(Date.UTC(2026, 10, 19, 12)).toISOString());
});

test("summarizeQuarantineArtifacts returns an empty summary for no artifacts", () => {
  const summary = summarizeQuarantineArtifacts([]);
  assert.deepEqual(summary, { count: 0, totalBytes: 0, newestTimestamp: null });
});

test("runDoctor reports OK quarantine summary when the state directory has no artifacts", async () => {
  await withTempDir(async (dir) => {
    const report = await runDoctor({
      cwd: dir,
      nodeVersion: "v20.18.0",
      packageJsonPath: path.resolve("package.json"),
      env: {
        CURSOR_FILE: path.join(dir, "state", "cursor.json"),
      },
    });
    const check = report.checks.find((c) => c.name === "quarantined-state-files");
    assert.ok(check, "quarantined-state-files check must be present");
    assert.equal(check.status, "OK");
    assert.match(check.message, /No quarantined state files/);
    assert.deepEqual(report.quarantine, { count: 0, totalBytes: 0, newestTimestamp: null });
  });
});

test("runDoctor reports quarantined count, newest timestamp and total size without reading contents", async () => {
  await withTempDir(async (dir) => {
    await writeFile(
      path.join(dir, ".env"),
      [
        `MARKET_CONTRACT_ID=${VALID_MARKET_ID}`,
        `SQUAD_CONTRACT_ID=${VALID_SQUAD_ID}`,
        `BOT_TOKEN=${validTestAuth}`,
        `TELEGRAM_CHAT_ID=-1001234567890`,
      ].join("\n"),
    );
    const stateDir = path.join(dir, "state");
    await mkdir(stateDir, { recursive: true });
    const canary = "SUPER_SECRET_QUARANTINE_PAYLOAD_NEVER_PRINT_ME";
    const older = path.join(stateDir, "cursor.json.corrupt.2026-11-18T00-00-00-000Z");
    const newer = path.join(stateDir, "message-index.json.corrupt.2026-11-19T01-02-03-004Z");
    const epoch = path.join(stateDir, "digest-checkpoint.json.corrupt.1763472000000");
    const eventRecord = path.join(stateDir, "quarantine-2026-11-17T00-00-00-000Z-000001.jsonl");
    await writeFile(older, canary.repeat(4));
    await writeFile(newer, canary);
    await writeFile(epoch, "x");
    await writeFile(eventRecord, canary.repeat(2));
    // Live and unrelated files must not be counted.
    await writeFile(path.join(stateDir, "cursor.json"), "{}");
    await writeFile(path.join(stateDir, "cursor.json.tmp"), "{}");
    await writeFile(path.join(stateDir, "cursor.json.bak"), "{}");
    await writeFile(path.join(stateDir, "quarantine-notes.txt"), "not an artifact");

    const report = await runDoctor({
      cwd: dir,
      nodeVersion: "v20.18.0",
      packageJsonPath: path.resolve("package.json"),
      env: {
        CURSOR_FILE: path.join(stateDir, "cursor.json"),
        MESSAGE_INDEX_FILE: path.join(stateDir, "message-index.json"),
        DIGEST_CHECKPOINT_FILE: path.join(stateDir, "digest-checkpoint.json"),
      },
    });

    const check = report.checks.find((c) => c.name === "quarantined-state-files");
    assert.ok(check, "quarantined-state-files check must be present");
    assert.equal(check.status, "WARN");
    assert.match(check.message, /4 file\(s\)/);
    assert.match(check.message, /newest 2026-11-19T01:02:03\.004Z/);
    const expectedBytes =
      4 * canary.length + canary.length + 1 + 2 * canary.length;
    assert.match(check.message, new RegExp(`${expectedBytes} bytes total`));
    assert.equal(report.ok, true);
    assert.equal(report.quarantine.count, 4);
    assert.equal(report.quarantine.totalBytes, expectedBytes);
    assert.equal(report.quarantine.newestTimestamp, "2026-11-19T01:02:03.004Z");

    // Quarantined file contents are never surfaced in any check line.
    for (const entry of report.checks) {
      assert.equal(entry.message.includes(canary), false);
      assert.equal(formatCheckLine(entry).includes(canary), false);
    }
    assert.equal(report.quarantine.newestTimestamp.includes(canary), false);
  });
});

test("runDoctor scans additional state directories such as the follow store directory", async () => {
  await withTempDir(async (dir) => {
    const stateDir = path.join(dir, "state");
    const followDir = path.join(dir, "follow-state");
    await mkdir(stateDir, { recursive: true });
    await mkdir(followDir, { recursive: true });
    await writeFile(
      path.join(followDir, "follow-store.json.corrupt.2026-11-16T00-00-00-000Z"),
      "zz",
    );

    const report = await runDoctor({
      cwd: dir,
      nodeVersion: "v20.18.0",
      packageJsonPath: path.resolve("package.json"),
      env: {
        CURSOR_FILE: path.join(stateDir, "cursor.json"),
        FOLLOW_FILE: path.join(followDir, "follow-store.json"),
      },
    });

    const check = report.checks.find((c) => c.name === "quarantined-state-files");
    assert.equal(check.status, "WARN");
    assert.equal(report.quarantine.count, 1);
    assert.equal(report.quarantine.totalBytes, 2);
    assert.equal(report.quarantine.newestTimestamp, "2026-11-16T00:00:00.000Z");
  });
});
