/**
 * npm-scripts-docs.test.mjs  —  devx
 *
 * Verifies that docs/npm-scripts.md documents every script in package.json
 * and contains no rows that name a script absent from package.json.
 *
 * ── Coverage ──────────────────────────────────────────────────────────────
 *
 *  positive  committed files are in sync → check passes
 *  negative  script added to package.json without a docs row → check fails
 *  negative  row added to docs without a matching script → check fails
 *  negative  script renamed leaves a stale docs row and a missing one
 *  boundary  package.json with no scripts section → empty set, no crash
 *  boundary  docs table with no script rows (prose-only) → empty set, no crash
 *  boundary  script names containing colons and hyphens are matched exactly
 */

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import {
  checkNpmScriptsDocs,
  formatResult,
  parseDocScriptNames,
  pkgScriptNames,
  DEFAULT_DOCS_PATH,
  DEFAULT_PKG_PATH,
} from "../scripts/check-npm-scripts-docs.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, "..");
const scriptPath = path.join(root, "scripts", "check-npm-scripts-docs.mjs");

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function tempDir() {
  return mkdtempSync(path.join(os.tmpdir(), "npm-scripts-docs-test-"));
}

function withTemp(fn) {
  const dir = tempDir();
  try {
    fn(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function runCli(extraArgs = []) {
  return execFileSync(process.execPath, [scriptPath, ...extraArgs], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  });
}

function runCliExpectFailure(extraArgs = []) {
  try {
    execFileSync(process.execPath, [scriptPath, ...extraArgs], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    });
    assert.fail("Expected non-zero exit but the CLI succeeded");
  } catch (err) {
    assert.ok(err.status !== 0, "CLI must exit non-zero");
    return { stdout: err.stdout ?? "", stderr: err.stderr ?? "" };
  }
}

// A minimal docs table with one script row.
function minimalDocs(names) {
  const header =
    "| Script | Command | Purpose | Required environment variables | Network access | Build required |\n" +
    "|---|---|---|---|---|---|\n";
  const rows = names
    .map((n) => `| \`${n}\` | some-cmd | Some purpose. | None | No | No |\n`)
    .join("");
  return header + rows;
}

// A minimal package.json scripts section.
function minimalPkg(names) {
  const scripts = Object.fromEntries(names.map((n) => [n, `echo ${n}`]));
  return { name: "@test/pkg", version: "0.0.1", scripts };
}

// ---------------------------------------------------------------------------
// Unit: pkgScriptNames
// ---------------------------------------------------------------------------

test("pkgScriptNames returns all script keys", () => {
  const pkg = { scripts: { build: "tsc", test: "node --test", dev: "tsx" } };
  assert.deepStrictEqual(pkgScriptNames(pkg), new Set(["build", "test", "dev"]));
});

test("pkgScriptNames handles missing scripts field gracefully", () => {
  assert.deepStrictEqual(pkgScriptNames({}), new Set());
  assert.deepStrictEqual(pkgScriptNames({ scripts: null }), new Set());
});

// ---------------------------------------------------------------------------
// Unit: parseDocScriptNames
// ---------------------------------------------------------------------------

test("parseDocScriptNames extracts backtick-quoted names from table rows", () => {
  const md = minimalDocs(["build", "test", "scan:secrets", "mock:rpc"]);
  assert.deepStrictEqual(
    parseDocScriptNames(md),
    new Set(["build", "test", "scan:secrets", "mock:rpc"]),
  );
});

test("parseDocScriptNames ignores header rows and prose", () => {
  const md = [
    "# npm scripts",
    "",
    "Some prose with `code` that is not a row.",
    "",
    "| Script | Command | Purpose |",
    "|---|---|---|",
    "| `real-script` | cmd | Does a thing. |",
  ].join("\n");
  assert.deepStrictEqual(parseDocScriptNames(md), new Set(["real-script"]));
});

test("parseDocScriptNames ignores separator rows and rows without backtick name", () => {
  const md = [
    "| `keep` | cmd | ok |",
    "| plain-text | cmd | no backticks |",
    "|---|---|---|",
    "| Script | Command | Purpose |",
  ].join("\n");
  assert.deepStrictEqual(parseDocScriptNames(md), new Set(["keep"]));
});

test("parseDocScriptNames returns empty set for prose-only markdown", () => {
  const md = "# Title\n\nSome prose.\n\nNo table here.";
  assert.deepStrictEqual(parseDocScriptNames(md), new Set());
});

test("parseDocScriptNames handles names with colons and hyphens correctly", () => {
  const md = minimalDocs([
    "lockfile:check",
    "lockfile:reproduce",
    "mock:stack:down",
    "analytics:export",
  ]);
  assert.deepStrictEqual(
    parseDocScriptNames(md),
    new Set([
      "lockfile:check",
      "lockfile:reproduce",
      "mock:stack:down",
      "analytics:export",
    ]),
  );
});

// ---------------------------------------------------------------------------
// Unit: checkNpmScriptsDocs
// ---------------------------------------------------------------------------

test("checkNpmScriptsDocs returns ok when sets match exactly", () => {
  const names = ["build", "test", "scan:secrets"];
  const result = checkNpmScriptsDocs(minimalPkg(names), minimalDocs(names));
  assert.equal(result.ok, true);
  assert.deepStrictEqual(result.missingFromDocs, []);
  assert.deepStrictEqual(result.missingFromPkg, []);
});

test("checkNpmScriptsDocs reports scripts missing from docs", () => {
  const pkg = minimalPkg(["build", "test", "new-script"]);
  const docs = minimalDocs(["build", "test"]);
  const result = checkNpmScriptsDocs(pkg, docs);
  assert.equal(result.ok, false);
  assert.deepStrictEqual(result.missingFromDocs, ["new-script"]);
  assert.deepStrictEqual(result.missingFromPkg, []);
});

test("checkNpmScriptsDocs reports docs rows missing from package.json", () => {
  const pkg = minimalPkg(["build", "test"]);
  const docs = minimalDocs(["build", "test", "ghost-script"]);
  const result = checkNpmScriptsDocs(pkg, docs);
  assert.equal(result.ok, false);
  assert.deepStrictEqual(result.missingFromDocs, []);
  assert.deepStrictEqual(result.missingFromPkg, ["ghost-script"]);
});

test("checkNpmScriptsDocs reports both sides when a script is renamed", () => {
  // "scan" renamed to "scan:chain" in pkg but docs still shows "scan"
  const pkg = minimalPkg(["build", "scan:chain"]);
  const docs = minimalDocs(["build", "scan"]);
  const result = checkNpmScriptsDocs(pkg, docs);
  assert.equal(result.ok, false);
  assert.deepStrictEqual(result.missingFromDocs, ["scan:chain"]);
  assert.deepStrictEqual(result.missingFromPkg, ["scan"]);
});

test("checkNpmScriptsDocs ok on empty-on-both-sides", () => {
  const result = checkNpmScriptsDocs({}, "# No table here");
  assert.equal(result.ok, true);
});

// ---------------------------------------------------------------------------
// Unit: formatResult
// ---------------------------------------------------------------------------

test("formatResult confirms success message on ok result", () => {
  const msg = formatResult({ ok: true, missingFromDocs: [], missingFromPkg: [] });
  assert.match(msg, /up to date/);
});

test("formatResult lists missing-from-docs names", () => {
  const msg = formatResult({
    ok: false,
    missingFromDocs: ["new-cmd"],
    missingFromPkg: [],
  });
  assert.match(msg, /new-cmd/);
  assert.match(msg, /missing from docs/i);
});

test("formatResult lists missing-from-pkg names", () => {
  const msg = formatResult({
    ok: false,
    missingFromDocs: [],
    missingFromPkg: ["ghost"],
  });
  assert.match(msg, /ghost/);
  assert.match(msg, /name.*no package\.json script/i);
});

// ---------------------------------------------------------------------------
// Integration: committed files
// ---------------------------------------------------------------------------

test("committed docs/npm-scripts.md documents every package.json script", () => {
  const pkg = JSON.parse(readFileSync(DEFAULT_PKG_PATH, "utf8"));
  const docs = readFileSync(DEFAULT_DOCS_PATH, "utf8");
  const result = checkNpmScriptsDocs(pkg, docs);

  if (!result.ok) {
    assert.fail(formatResult(result));
  }
});

// ---------------------------------------------------------------------------
// CLI integration tests
// ---------------------------------------------------------------------------

test("CLI exits 0 and prints success on committed files", () => {
  const stdout = runCli();
  assert.match(stdout, /up to date/);
});

test("CLI exits 1 when a script is added to a temp package.json without a docs row", () => {
  withTemp((dir) => {
    const pkg = JSON.parse(readFileSync(DEFAULT_PKG_PATH, "utf8"));
    pkg.scripts["__undocumented__"] = "echo undocumented";
    const tmpPkg = path.join(dir, "package.json");
    writeFileSync(tmpPkg, JSON.stringify(pkg, null, 2), "utf8");

    const { stdout } = runCliExpectFailure([
      "--pkg",
      tmpPkg,
      "--docs",
      DEFAULT_DOCS_PATH,
    ]);
    assert.match(stdout, /__undocumented__/);
    assert.match(stdout, /missing from docs/i);
  });
});

test("CLI exits 1 when a docs row names a script absent from package.json", () => {
  withTemp((dir) => {
    const realDocs = readFileSync(DEFAULT_DOCS_PATH, "utf8");
    // Append a spurious row to the table
    const patchedDocs =
      realDocs.trimEnd() +
      "\n| `__ghost-script__` | echo ghost | Ghost. | None | No | No |\n";
    const tmpDocs = path.join(dir, "npm-scripts.md");
    writeFileSync(tmpDocs, patchedDocs, "utf8");

    const { stdout } = runCliExpectFailure([
      "--pkg",
      DEFAULT_PKG_PATH,
      "--docs",
      tmpDocs,
    ]);
    assert.match(stdout, /__ghost-script__/);
    assert.match(stdout, /name.*no package\.json script/i);
  });
});

test("CLI exits 2 when package.json path does not exist", () => {
  try {
    execFileSync(
      process.execPath,
      [scriptPath, "--pkg", "/nonexistent/package.json"],
      { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] },
    );
    assert.fail("Expected exit code 2");
  } catch (err) {
    assert.equal(err.status, 2);
  }
});

test("CLI exits 2 when docs path does not exist", () => {
  try {
    execFileSync(
      process.execPath,
      [scriptPath, "--docs", "/nonexistent/npm-scripts.md"],
      { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] },
    );
    assert.fail("Expected exit code 2");
  } catch (err) {
    assert.equal(err.status, 2);
  }
});

// ---------------------------------------------------------------------------
// Wiring: docs:check-scripts is defined in package.json
// ---------------------------------------------------------------------------

test("package.json defines docs:check-scripts wired to this checker", () => {
  const pkg = JSON.parse(readFileSync(DEFAULT_PKG_PATH, "utf8"));
  assert.equal(
    pkg.scripts["docs:check-scripts"],
    "node scripts/check-npm-scripts-docs.mjs",
    "docs:check-scripts must run check-npm-scripts-docs.mjs",
  );
});
