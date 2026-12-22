/**
 * check-npm-scripts-docs.mjs
 *
 * Verifies that every script in package.json has a corresponding row in
 * docs/npm-scripts.md and vice-versa.  Exits 0 when both sets match exactly,
 * exits 1 with a human-readable report listing any missing names.
 *
 * Usage
 *   node scripts/check-npm-scripts-docs.mjs [--docs <path>] [--pkg <path>]
 *
 * Both flags are optional and default to the repository root files.
 *
 * The file is designed to be imported by tests as well as run directly:
 *
 *   import { checkNpmScriptsDocs, parseDocScriptNames } from
 *     '../scripts/check-npm-scripts-docs.mjs';
 */

import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import path from "node:path";

const here = path.dirname(fileURLToPath(import.meta.url));
export const DEFAULT_PKG_PATH = path.resolve(here, "..", "package.json");
export const DEFAULT_DOCS_PATH = path.resolve(
  here,
  "..",
  "docs",
  "npm-scripts.md",
);

// ---------------------------------------------------------------------------
// Parsing helpers
// ---------------------------------------------------------------------------

/**
 * Returns the set of script names defined in a package.json object.
 *
 * @param {Record<string, unknown>} pkg  Parsed package.json
 * @returns {Set<string>}
 */
export function pkgScriptNames(pkg) {
  if (!pkg || typeof pkg.scripts !== "object" || pkg.scripts === null) {
    return new Set();
  }
  return new Set(Object.keys(pkg.scripts));
}

/**
 * Extracts script names from the markdown table rows in docs/npm-scripts.md.
 *
 * The table format is:
 *   | `<name>` | <command> | … |
 *
 * Only table rows where the first cell contains a backtick-quoted value are
 * treated as script entries.  Header rows, separator rows, and prose lines are
 * ignored.
 *
 * @param {string} markdown  Raw markdown text
 * @returns {Set<string>}
 */
export function parseDocScriptNames(markdown) {
  const names = new Set();

  for (const line of markdown.split(/\r?\n/)) {
    // Must look like a table row
    if (!line.trim().startsWith("|")) continue;

    // Split on | and grab the first real cell (index 1 after leading |)
    const cells = line.split("|");
    if (cells.length < 3) continue;

    const firstCell = cells[1].trim();

    // The first cell must be exactly `<name>` (backtick-quoted)
    const match = /^`([^`]+)`$/.exec(firstCell);
    if (!match) continue;

    names.add(match[1]);
  }

  return names;
}

// ---------------------------------------------------------------------------
// Core checker
// ---------------------------------------------------------------------------

/**
 * @typedef {Object} CheckResult
 * @property {boolean} ok                  True when every script has a docs row and vice-versa.
 * @property {string[]} missingFromDocs    Scripts in package.json but absent from the docs table.
 * @property {string[]} missingFromPkg     Rows in the docs table that name no package.json script.
 */

/**
 * Checks that the script names in a package.json exactly match the script
 * names documented in docs/npm-scripts.md.
 *
 * @param {Record<string, unknown>} pkg   Parsed package.json
 * @param {string}                  docs  Raw markdown text of npm-scripts.md
 * @returns {CheckResult}
 */
export function checkNpmScriptsDocs(pkg, docs) {
  const pkgNames = pkgScriptNames(pkg);
  const docNames = parseDocScriptNames(docs);

  const missingFromDocs = [...pkgNames]
    .filter((n) => !docNames.has(n))
    .sort();
  const missingFromPkg = [...docNames]
    .filter((n) => !pkgNames.has(n))
    .sort();

  return {
    ok: missingFromDocs.length === 0 && missingFromPkg.length === 0,
    missingFromDocs,
    missingFromPkg,
  };
}

// ---------------------------------------------------------------------------
// Formatting
// ---------------------------------------------------------------------------

/**
 * Returns a human-readable summary of a CheckResult.
 *
 * @param {CheckResult} result
 * @returns {string}
 */
export function formatResult(result) {
  if (result.ok) {
    return "docs/npm-scripts.md is up to date with package.json scripts.";
  }

  const lines = ["docs/npm-scripts.md is out of sync with package.json:"];

  if (result.missingFromDocs.length > 0) {
    lines.push(
      "",
      "  Scripts in package.json missing from docs/npm-scripts.md:",
    );
    for (const name of result.missingFromDocs) {
      lines.push(`    - ${name}`);
    }
  }

  if (result.missingFromPkg.length > 0) {
    lines.push(
      "",
      "  Rows in docs/npm-scripts.md that name no package.json script:",
    );
    for (const name of result.missingFromPkg) {
      lines.push(`    - ${name}`);
    }
  }

  return lines.join("\n");
}

// ---------------------------------------------------------------------------
// CLI entry point
// ---------------------------------------------------------------------------

function parseArgs(argv) {
  const args = { pkg: DEFAULT_PKG_PATH, docs: DEFAULT_DOCS_PATH };
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === "--pkg" && argv[i + 1]) args.pkg = argv[++i];
    if (argv[i] === "--docs" && argv[i + 1]) args.docs = argv[++i];
  }
  return args;
}

// Guard: only run as a CLI, not when imported by tests.
if (
  process.argv[1] &&
  path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url))
) {
  const { pkg: pkgPath, docs: docsPath } = parseArgs(process.argv.slice(2));

  let pkg, docs;
  try {
    pkg = JSON.parse(readFileSync(pkgPath, "utf8"));
  } catch (err) {
    console.error(`Cannot read package.json at ${pkgPath}: ${err.message}`);
    process.exit(2);
  }
  try {
    docs = readFileSync(docsPath, "utf8");
  } catch (err) {
    console.error(
      `Cannot read docs/npm-scripts.md at ${docsPath}: ${err.message}`,
    );
    process.exit(2);
  }

  const result = checkNpmScriptsDocs(pkg, docs);
  console.log(formatResult(result));
  process.exit(result.ok ? 0 : 1);
}
