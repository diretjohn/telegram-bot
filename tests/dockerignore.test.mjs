// hermetic-data: allow (asserts .dockerignore patterns as strings; never reads or writes data/)
/**
 * dockerignore.test.mjs
 *
 * Pins the container build-context boundary (issue #1341):
 *  - local runtime state (`data/`), dotenv variants (except `.env.example`) and
 *    other local state are excluded before `COPY . .`;
 *  - the build keeps everything the Dockerfile and `npm start` need;
 *  - the export/negation boundary (`.env.example` kept, other `.env.*` ignored)
 *    does not regress.
 *
 * The suite is offline and needs no Docker daemon: it parses `.dockerignore`
 * and evaluates the patterns with Docker's documented path matching semantics.
 */

import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.join(here, "..");

const rawIgnore = await readFile(path.join(root, ".dockerignore"), "utf8");
const rawDockerfile = await readFile(path.join(root, "Dockerfile"), "utf8");
const pkg = JSON.parse(await readFile(path.join(root, "package.json"), "utf8"));

// ── Minimal `.dockerignore` matcher ──────────────────────────────────────────

/** Parse non-comment, non-blank lines into ordered ignore rules. */
function parseIgnore(text) {
  const rules = [];
  for (const line of text.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const negated = trimmed.startsWith("!");
    const pattern = (negated ? trimmed.slice(1) : trimmed)
      .replace(/^\.\//, "")
      .replace(/^\/+/, "")
      .replace(/\/+$/, "");
    if (pattern) rules.push({ pattern, negated });
  }
  return rules;
}

/** Compile one Docker path pattern to a regex. `**` crosses directories. */
function compilePattern(pattern) {
  const escaped = pattern
    .split("")
    .map((ch) => {
      if (ch === "*") return "*";
      if (ch === "?") return "?";
      return ch.replace(/[.+^${}()|[\]\\]/g, "\\$&");
    })
    .join("");
  // Collapse `**` and `*` runs into regex fragments.
  const source = escaped
    .replace(/\*\*\//g, "(?:.*/)?")
    .replace(/\*\*/g, ".*")
    .replace(/\*/g, "[^/]*")
    .replace(/\?/g, "[^/]");
  return new RegExp(`^${source}$`);
}

/**
 * Returns true when the relative file path is excluded by the rules.
 * Docker excludes a path when the path itself OR any parent directory matches
 * an ignore rule; later negations override earlier matches for the same path.
 */
function isIgnored(rules, relPath) {
  const normalized = relPath.replace(/^\.\//, "").replace(/^\/+/, "");
  const segments = normalized.split("/");
  const candidates = segments.map((_, i) => segments.slice(0, i + 1).join("/"));

  let ignored = false;
  for (const { pattern, negated } of rules) {
    const re = compilePattern(pattern);
    const matchesPath = candidates.some((candidate) => re.test(candidate));
    // Patterns without a slash also match any path segment (basename match).
    const matchesSegment =
      !pattern.includes("/") &&
      segments.some((segment) => re.test(segment));
    if (matchesPath || matchesSegment) ignored = !negated;
  }
  return ignored;
}

const rules = parseIgnore(rawIgnore);

// ── Local state and secrets excluded ────────────────────────────────────────

test("local state under data/ is excluded from the build context", () => {
  for (const file of [
    "data/cursor.json",
    "data/cursor.json.bak",
    "data/poller.lock",
    "data/status.json",
    "data/ops.jsonl",
    "data/archive/manifest.json",
  ]) {
    assert.equal(isIgnored(rules, file), true, `${file} must be ignored`);
  }
});

test("dotenv variants are excluded except the documented example", () => {
  for (const file of [
    ".env",
    ".env.local",
    ".env.production",
    ".env.development.local",
    ".env.example.local",
  ]) {
    assert.equal(isIgnored(rules, file), true, `${file} must be ignored`);
  }
  assert.equal(isIgnored(rules, ".env.example"), false, ".env.example must stay in the context");
});

test("other local state (logs, coverage, editor/OS files) is excluded", () => {
  for (const file of [
    "npm-debug.log",
    "npm-debug.log.1",
    "bot.log",
    "logs/poll.log",
    "tsconfig.tsbuildinfo",
    "coverage/lcov.info",
    ".DS_Store",
    "docs/.DS_Store",
    "Thumbs.db",
    ".idea/workspace.xml",
    "config.bat",
    "node_modules/grammy/package.json",
    "dist/index.js",
    ".git/HEAD",
  ]) {
    assert.equal(isIgnored(rules, file), true, `${file} must be ignored`);
  }
});

test("build inputs needed by the Dockerfile are kept", () => {
  for (const file of ["package.json", "package-lock.json", "tsconfig.json", "src/index.ts", "src/bot.ts"]) {
    assert.equal(isIgnored(rules, file), false, `${file} must stay in the context`);
  }
});

// ── Runtime image still contains what `npm start` needs ──────────────────────

test("Dockerfile builds dist/ and the runner keeps package files and dist/", () => {
  const builder = rawDockerfile.split(/^FROM .* AS runner$/m)[0];
  const runner = rawDockerfile.split(/^FROM .* AS runner$/m)[1] ?? "";

  assert.match(builder, /COPY package\*\.json \.\//, "builder copies package files");
  assert.match(builder, /RUN npm ci\b/, "builder installs dev deps to compile");
  assert.match(builder, /COPY \. \./, "builder copies the filtered context");
  assert.match(builder, /RUN npm run build\b/, "builder compiles TypeScript");

  assert.match(runner, /COPY --from=builder \/app\/package\*\.json \.\//, "runner keeps package files");
  assert.match(runner, /COPY --from=builder \/app\/dist \.\/dist/, "runner keeps dist/");
  assert.match(runner, /RUN npm ci --omit=dev\b/, "runner installs production dependencies");
  assert.match(runner, /RUN mkdir -p \/app\/data/, "runner creates /app/data for the state volume");
  assert.match(runner, /^CMD \["node", "dist\/index\.js"\]$/m, "runner starts node dist/index.js directly");
});

test("npm start only needs the package files, dist/ and production dependencies", () => {
  assert.equal(pkg.type, "module");
  assert.equal(pkg.main, "dist/index.js");
  assert.equal(pkg.scripts?.start, "node dist/index.js");

  // These are NOT excluded, so a source checkout can build, and the Dockerfile
  // creates /app/data and builds dist/ inside the image.
  assert.equal(isIgnored(rules, "package.json"), false);
  assert.equal(isIgnored(rules, "package-lock.json"), false);
  assert.equal(isIgnored(rules, "tsconfig.json"), false);
  assert.equal(isIgnored(rules, "src/index.ts"), false);
  assert.equal(isIgnored(rules, "data/cursor.json"), true, "local data/ state never leaks into the image");
  assert.equal(isIgnored(rules, "data/.gitkeep"), false, "the empty data/ placeholder stays (see image-contents.test.mjs)");
});
