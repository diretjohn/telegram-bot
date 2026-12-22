#!/usr/bin/env node
/**
 * Container image content guard (issue #1344).
 *
 * The notifier image is built from the repository `Dockerfile` and shipped to
 * operators who mount a volume at `/app/data` and inject configuration through
 * the environment. Nothing that carries a credential or runtime state may be
 * baked into the image itself: a `.env` copied into a layer leaks the token to
 * anyone who can pull the image, and a committed `data/cursor.json` would make
 * a fresh container resume from someone else's ledger position.
 *
 * This module is the pure, offline half of that guard:
 *
 *   1. `parseDockerignore` / `isIgnored` — evaluate `.dockerignore` patterns the
 *      way the Docker CLI does (last match wins, `!` re-includes, `**` spans
 *      directories) so we can prove the build context never carries a dotenv or
 *      state file.
 *   2. `findForbiddenPaths` — scan a list of image paths (as printed by
 *      `docker run --rm <image> find /app ...`) for forbidden dotenv and state
 *      files. `.env.example` is explicitly allowed: it is a documented,
 *      credential-free template that ships with the repo.
 *   3. `checkImageContents` — combine both into a single report.
 *
 * The CI job `.github/workflows/ci.yml` builds the image locally (no registry
 * credentials, no push) and pipes the container's file listing into this
 * script. Everything here is deterministic and needs no Docker daemon, so the
 * behaviour and its failure cases are covered by
 * `tests/image-contents.test.mjs`.
 *
 * Usage:
 *   node scripts/check-image-contents.mjs --list <file> [--json]
 *   node scripts/check-image-contents.mjs --context <dir> [--json]
 *
 * Exit code 0 when the image/context is clean, 1 when a forbidden path is
 * found, 2 on usage or I/O errors.
 */

import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

export const DEFAULT_DOCKERIGNORE_PATH = path.resolve(__dirname, "../.dockerignore");

/** Directory inside the image that holds the application. */
export const IMAGE_APP_ROOT = "/app";

/**
 * Paths that must never appear in the built image.
 *
 * Each entry is `{ pattern, reason }`; `pattern` is matched against the
 * basename of the path (case-insensitively) unless it contains a `/`, in which
 * case it is matched against the whole normalized path.
 */
export const FORBIDDEN_PATTERNS = [
  { pattern: ".env", reason: "dotenv file (may hold TELEGRAM_BOT_TOKEN)" },
  { pattern: ".env.*", reason: "dotenv variant (may hold TELEGRAM_BOT_TOKEN)" },
  { pattern: "*.env", reason: "dotenv variant (may hold TELEGRAM_BOT_TOKEN)" },
  { pattern: "*.env.*", reason: "dotenv variant (may hold TELEGRAM_BOT_TOKEN)" },
  { pattern: "data/*", reason: "runtime state (cursor, dead-letter, journals)" },
  { pattern: "*.cursor.json", reason: "runtime state (cursor)" },
  { pattern: "cursor.json", reason: "runtime state (cursor)" },
  { pattern: "cursor.json.*", reason: "runtime state (cursor backup/quarantine)" },
  { pattern: "*.bak", reason: "runtime state backup" },
  { pattern: "*.corrupt.*", reason: "quarantined runtime state" },
  { pattern: "*.sqlite", reason: "runtime state database" },
  { pattern: "*.sqlite3", reason: "runtime state database" },
  { pattern: "*.db", reason: "runtime state database" },
  { pattern: "*.jsonl", reason: "runtime state journal" },
];

/**
 * Paths that look forbidden but are intentionally shipped.
 *
 * `.env.example` is the documented, credential-free configuration template
 * (pinned by `tests/env-example.test.mjs`); `data/.gitkeep` keeps the mount
 * point directory in git and carries no state.
 */
export const ALLOWED_PATHS = [".env.example", "data/.gitkeep"];

/**
 * Parse a `.dockerignore` file into ordered rules.
 *
 * @param {string} content
 * @returns {Array<{ pattern: string, negated: boolean, raw: string }>}
 */
export function parseDockerignore(content) {
  const rules = [];
  for (const rawLine of String(content).split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    const negated = line.startsWith("!");
    const pattern = (negated ? line.slice(1) : line).trim();
    if (!pattern) continue;
    rules.push({ pattern, negated, raw: line });
  }
  return rules;
}

/**
 * Convert a single `.dockerignore` pattern into an anchored RegExp.
 *
 * Supports `*` (any run of non-separator characters), `**` (any run including
 * separators) and `?` (one non-separator character).
 *
 * @param {string} pattern
 * @returns {RegExp}
 */
function patternToRegExp(pattern) {
  const normalized = pattern.replace(/^\.\//, "").replace(/\/+$/, "");
  let source = "";
  for (let i = 0; i < normalized.length; i += 1) {
    const char = normalized[i];
    if (char === "*") {
      if (normalized[i + 1] === "*") {
        // `**` spans directories; swallow a following slash so `**/x` also
        // matches a top-level `x`.
        i += 1;
        if (normalized[i + 1] === "/") i += 1;
        source += "(?:.*/)?";
      } else {
        source += "[^/]*";
      }
    } else if (char === "?") {
      source += "[^/]";
    } else {
      source += char.replace(/[.+^${}()|[\]\\]/g, "\\$&");
    }
  }
  return new RegExp(`^${source}$`);
}

/**
 * Decide whether a build-context path is excluded by `.dockerignore` rules.
 *
 * Docker semantics: rules are evaluated in order, the last matching rule wins,
 * and a `!` rule re-includes the path. A directory rule also excludes
 * everything beneath it.
 *
 * @param {string} relativePath path relative to the build context
 * @param {Array<{ pattern: string, negated: boolean }>} rules
 * @returns {boolean} true when the path is ignored
 */
export function isIgnored(relativePath, rules) {
  const normalized = String(relativePath)
    .replace(/\\/g, "/")
    .replace(/^\.\//, "")
    .replace(/^\/+/, "")
    .replace(/\/+$/, "");
  if (!normalized) return false;

  const segments = normalized.split("/");
  let ignored = false;
  for (const rule of rules) {
    const regex = patternToRegExp(rule.pattern);
    // A rule naming a directory excludes everything inside it, so test every
    // leading slice of the path as well as the whole path.
    let matches = false;
    for (let i = 1; i <= segments.length && !matches; i += 1) {
      matches = regex.test(segments.slice(0, i).join("/"));
    }
    if (matches) ignored = !rule.negated;
  }
  return ignored;
}

/**
 * Whether a path is excluded by the repository `.dockerignore`.
 *
 * @param {string} relativePath
 * @returns {boolean}
 */
export function isIgnoredByRepo(relativePath) {
  return isIgnored(relativePath, parseDockerignore(readFileSync(DEFAULT_DOCKERIGNORE_PATH, "utf8")));
}

/**
 * Normalize an image path for matching.
 *
 * @param {string} imagePath
 * @returns {string}
 */
function normalizeImagePath(imagePath) {
  return String(imagePath)
    .trim()
    .replace(/\\/g, "/")
    .replace(/^\.\//, "")
    .replace(/\/+$/, "");
}

/**
 * Match a basename-style glob (`*` only) against a string.
 *
 * @param {string} pattern
 * @param {string} value
 * @returns {boolean}
 */
function globMatch(pattern, value) {
  const source = pattern
    .split("*")
    .map((part) => part.replace(/[.+^${}()|[\]\\]/g, "\\$&"))
    .join(".*");
  return new RegExp(`^${source}$`, "i").test(value);
}

/**
 * Return the reason a path is forbidden, or `null` when it is acceptable.
 *
 * @param {string} imagePath
 * @returns {string|null}
 */
export function forbiddenReason(imagePath) {
  const normalized = normalizeImagePath(imagePath);
  if (!normalized) return null;

  const basename = normalized.split("/").pop() ?? normalized;
  if (ALLOWED_PATHS.some((allowed) => normalized === allowed || normalized.endsWith(`/${allowed}`))) {
    return null;
  }

  for (const { pattern, reason } of FORBIDDEN_PATTERNS) {
    if (pattern.includes("/")) {
      // Path-shaped pattern: match any trailing slice of the image path so
      // `/app/data/cursor.json` and `data/cursor.json` are both caught.
      const regex = patternToRegExp(pattern);
      const segments = normalized.split("/");
      for (let i = 0; i < segments.length; i += 1) {
        if (regex.test(segments.slice(i).join("/"))) return reason;
      }
    } else if (globMatch(pattern, basename)) {
      return reason;
    }
  }
  return null;
}

/**
 * Scan a list of image paths for forbidden dotenv or state files.
 *
 * @param {string[]} imagePaths
 * @returns {Array<{ path: string, reason: string }>}
 */
export function findForbiddenPaths(imagePaths) {
  const findings = [];
  const seen = new Set();
  for (const imagePath of imagePaths) {
    const normalized = normalizeImagePath(imagePath);
    if (!normalized || seen.has(normalized)) continue;
    seen.add(normalized);
    const reason = forbiddenReason(normalized);
    if (reason) findings.push({ path: normalized, reason });
  }
  return findings;
}

/**
 * Parse the newline-delimited output of `find` inside the container.
 *
 * @param {string} listing
 * @returns {string[]}
 */
export function parseImageListing(listing) {
  return String(listing)
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
}

/**
 * Check that the build context does not carry dotenv or state files.
 *
 * @param {string[]} contextPaths paths relative to the build context
 * @param {Array<{ pattern: string, negated: boolean }>} rules parsed `.dockerignore`
 * @returns {Array<{ path: string, reason: string }>}
 */
export function findLeakedContextPaths(contextPaths, rules) {
  const findings = [];
  for (const contextPath of contextPaths) {
    const normalized = normalizeImagePath(contextPath);
    if (!normalized) continue;
    const reason = forbiddenReason(normalized);
    if (!reason) continue;
    if (isIgnored(normalized, rules)) continue;
    findings.push({ path: normalized, reason });
  }
  return findings;
}

/**
 * Combine the image listing and build-context checks into one report.
 *
 * @param {{ imagePaths?: string[], contextPaths?: string[], dockerignore?: string }} input
 * @returns {{ ok: boolean, imageFindings: Array<{path: string, reason: string}>, contextFindings: Array<{path: string, reason: string}> }}
 */
export function checkImageContents({ imagePaths = [], contextPaths = [], dockerignore = "" } = {}) {
  const rules = parseDockerignore(dockerignore);
  const imageFindings = findForbiddenPaths(imagePaths);
  const contextFindings = findLeakedContextPaths(contextPaths, rules);
  return { ok: imageFindings.length === 0 && contextFindings.length === 0, imageFindings, contextFindings };
}

/**
 * Render a human-readable report.
 *
 * @param {{ ok: boolean, imageFindings: Array<{path: string, reason: string}>, contextFindings: Array<{path: string, reason: string}> }} report
 * @returns {string}
 */
export function formatReport(report) {
  if (report.ok) {
    return "image contents OK: no dotenv or state files in the built image or build context";
  }
  const lines = ["forbidden files found in the container image:"];
  for (const finding of report.imageFindings) {
    lines.push(`  - ${finding.path} (${finding.reason})`);
  }
  if (report.contextFindings.length > 0) {
    lines.push("forbidden files reachable in the build context (not excluded by .dockerignore):");
    for (const finding of report.contextFindings) {
      lines.push(`  - ${finding.path} (${finding.reason})`);
    }
  }
  lines.push("Remove them, or add an exclusion to .dockerignore, before shipping the image.");
  return lines.join("\n");
}

/**
 * Walk a build context and return every file path relative to it.
 *
 * `node_modules` and `.git` are skipped: they are never part of the shipped
 * image and walking them would dominate the runtime of the check.
 *
 * @param {string} root
 * @returns {string[]}
 */
export function listContextPaths(root) {
  const out = [];
  const skip = new Set(["node_modules", ".git"]);
  const walk = (dir, prefix) => {
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (skip.has(entry.name)) continue;
      const relative = prefix ? `${prefix}/${entry.name}` : entry.name;
      if (entry.isDirectory()) walk(path.join(dir, entry.name), relative);
      else out.push(relative);
    }
  };
  walk(root, "");
  return out.sort();
}

const USAGE = `Usage: node scripts/check-image-contents.mjs [--list <file>] [--context <dir>] [--json]

  --list <file>   newline-delimited file listing from inside the built image
  --context <dir> repository root whose build context should be checked
  --json          print the report as JSON`;

function main(argv) {
  let listFile = null;
  let contextDir = null;
  let json = false;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--json") json = true;
    else if (arg === "--list") listFile = argv[++i];
    else if (arg === "--context") contextDir = argv[++i];
    else if (arg === "--help" || arg === "-h") {
      process.stdout.write(`${USAGE}\n`);
      return 0;
    } else {
      process.stderr.write(`unknown argument: ${arg}\n${USAGE}\n`);
      return 2;
    }
  }

  if (!listFile && !contextDir) {
    process.stderr.write(`${USAGE}\n`);
    return 2;
  }

  let imagePaths = [];
  if (listFile) {
    try {
      imagePaths = parseImageListing(readFileSync(listFile, "utf8"));
    } catch (error) {
      process.stderr.write(`cannot read image listing ${listFile}: ${error.message}\n`);
      return 2;
    }
  }

  let contextPaths = [];
  let dockerignore = "";
  if (contextDir) {
    try {
      dockerignore = readFileSync(path.join(contextDir, ".dockerignore"), "utf8");
    } catch {
      dockerignore = "";
    }
    contextPaths = listContextPaths(contextDir);
  }

  const report = checkImageContents({ imagePaths, contextPaths, dockerignore });
  process.stdout.write(`${json ? JSON.stringify(report, null, 2) : formatReport(report)}\n`);
  return report.ok ? 0 : 1;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exitCode = main(process.argv.slice(2));
}
