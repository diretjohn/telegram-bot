// hermetic-data: allow (asserts .dockerignore patterns as strings; never reads or writes data/)
/**
 * Container image content guard (issue #1344).
 *
 * The notifier image must not carry dotenv files (they can hold
 * TELEGRAM_BOT_TOKEN) or runtime state (cursor, dead-letter, journals): state
 * belongs in the mounted `/app/data` volume, configuration in the environment.
 *
 * These tests pin the pure half of the guard — `.dockerignore` evaluation and
 * the forbidden-path scan — plus the repository invariants that make the CI
 * job meaningful: the Dockerfile only copies `dist/` and `package*.json` into
 * the runtime stage, and `.dockerignore` excludes every dotenv/state file that
 * exists in the working tree. No Docker daemon, no network, no credentials.
 */

import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";

import {
  ALLOWED_PATHS,
  checkImageContents,
  findForbiddenPaths,
  findLeakedContextPaths,
  formatReport,
  isIgnored,
  listContextPaths,
  parseDockerignore,
  parseImageListing,
} from "../scripts/check-image-contents.mjs";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

const dockerignore = await readFile(path.join(REPO_ROOT, ".dockerignore"), "utf8");
const dockerfile = await readFile(path.join(REPO_ROOT, "Dockerfile"), "utf8");
const rules = parseDockerignore(dockerignore);

describe("parseDockerignore", () => {
  it("ignores blank lines and comments", () => {
    const parsed = parseDockerignore("# comment\n\nnode_modules\n  dist  \n");
    assert.deepEqual(
      parsed.map((rule) => rule.pattern),
      ["node_modules", "dist"],
    );
  });

  it("records negation rules", () => {
    const parsed = parseDockerignore("data/*\n!data/.gitkeep\n");
    assert.deepEqual(parsed, [
      { pattern: "data/*", negated: false, raw: "data/*" },
      { pattern: "data/.gitkeep", negated: true, raw: "!data/.gitkeep" },
    ]);
  });
});

describe("isIgnored", () => {
  it("excludes dotenv files from the build context", () => {
    assert.equal(isIgnored(".env", rules), true);
    assert.equal(isIgnored(".env.local", rules), true);
  });

  it("excludes runtime state under data/", () => {
    assert.equal(isIgnored("data/cursor.json", rules), true);
    assert.equal(isIgnored("data/dead-letter.json", rules), true);
  });

  it("keeps the credential-free .env.example template in the context", () => {
    assert.equal(isIgnored(".env.example", rules), false);
  });

  it("applies last-match-wins for negation rules", () => {
    const custom = parseDockerignore("data/*\n!data/.gitkeep\n");
    assert.equal(isIgnored("data/cursor.json", custom), true);
    assert.equal(isIgnored("data/.gitkeep", custom), false);
  });

  it("treats a directory rule as excluding everything beneath it", () => {
    const custom = parseDockerignore("secrets\n");
    assert.equal(isIgnored("secrets/telegram-token.txt", custom), true);
  });

  it("supports ** across directories", () => {
    const custom = parseDockerignore("**/*.env\n");
    assert.equal(isIgnored("config/prod.env", custom), true);
    assert.equal(isIgnored("prod.env", custom), true);
  });
});

describe("findForbiddenPaths", () => {
  it("flags dotenv files anywhere in the image", () => {
    const findings = findForbiddenPaths(["/app/.env", "/app/config/.env.production"]);
    assert.equal(findings.length, 2);
    assert.match(findings[0].reason, /dotenv/);
  });

  it("flags cursor and journal state files", () => {
    const findings = findForbiddenPaths([
      "/app/data/cursor.json",
      "/app/data/cursor.json.corrupt.1700000000",
      "/app/data/dead-letter.jsonl",
      "/app/data/state.sqlite",
    ]);
    assert.equal(findings.length, 4);
  });

  it("allows the documented .env.example template and data/.gitkeep", () => {
    assert.deepEqual(findForbiddenPaths(["/app/.env.example", "/app/data/.gitkeep"]), []);
    assert.deepEqual(ALLOWED_PATHS, [".env.example", "data/.gitkeep"]);
  });

  it("allows ordinary application files", () => {
    assert.deepEqual(
      findForbiddenPaths(["/app/dist/index.js", "/app/package.json", "/app/node_modules/dotenv/package.json"]),
      [],
    );
  });

  it("deduplicates repeated paths", () => {
    assert.equal(findForbiddenPaths(["/app/.env", "/app/.env"]).length, 1);
  });
});

describe("parseImageListing", () => {
  it("splits newline-delimited find output and drops blanks", () => {
    assert.deepEqual(parseImageListing("/app/.env\n\n/app/dist/index.js\n"), [
      "/app/.env",
      "/app/dist/index.js",
    ]);
  });
});

describe("checkImageContents", () => {
  it("passes for a clean image listing", () => {
    const report = checkImageContents({
      imagePaths: ["/app/dist/index.js", "/app/package.json", "/app/.env.example"],
      dockerignore,
    });
    assert.equal(report.ok, true);
    assert.match(formatReport(report), /image contents OK/);
  });

  it("fails when the image contains a dotenv file", () => {
    const report = checkImageContents({ imagePaths: ["/app/.env"], dockerignore });
    assert.equal(report.ok, false);
    assert.equal(report.imageFindings.length, 1);
    assert.match(formatReport(report), /\/app\/\.env/);
  });

  it("fails when the image contains a cursor file", () => {
    const report = checkImageContents({ imagePaths: ["/app/data/cursor.json"], dockerignore });
    assert.equal(report.ok, false);
    assert.match(report.imageFindings[0].reason, /runtime state/);
  });

  it("fails when a dotenv file is reachable in the build context", () => {
    const report = checkImageContents({
      imagePaths: [],
      contextPaths: [".env", "data/cursor.json", ".env.example"],
      dockerignore: "node_modules\n",
    });
    assert.equal(report.ok, false);
    assert.deepEqual(
      report.contextFindings.map((finding) => finding.path),
      [".env", "data/cursor.json"],
    );
  });
});

describe("findLeakedContextPaths", () => {
  it("reports nothing when .dockerignore excludes the dotenv and state files", () => {
    assert.deepEqual(findLeakedContextPaths([".env", "data/cursor.json", ".env.example"], rules), []);
  });

  it("reports a dotenv file that .dockerignore does not exclude", () => {
    const findings = findLeakedContextPaths([".env"], parseDockerignore("node_modules\n"));
    assert.deepEqual(findings.map((finding) => finding.path), [".env"]);
  });
});

describe("repository invariants", () => {
  it("the runtime stage copies only dist/ and package*.json", () => {
    const runnerStage = dockerfile.slice(dockerfile.indexOf("AS runner"));
    const copies = [...runnerStage.matchAll(/^COPY\s+(.+)$/gm)].map((match) => match[1].trim());
    assert.ok(copies.length > 0, "the runner stage must copy the built artifacts");
    for (const copy of copies) {
      assert.match(
        copy,
        /^--from=builder \/app\/(?:package\*\.json|dist)(?: \.\/?\S*)?$/,
        `unexpected COPY in the runtime stage: ${copy}`,
      );
    }
  });

  it("the runtime stage never copies the whole build context", () => {
    const runnerStage = dockerfile.slice(dockerfile.indexOf("AS runner"));
    assert.doesNotMatch(runnerStage, /^COPY\s+\.\s+/m);
  });

  it(".dockerignore excludes every dotenv and state file present in the working tree", () => {
    const contextPaths = listContextPaths(REPO_ROOT);
    assert.deepEqual(findLeakedContextPaths(contextPaths, rules), []);
  });

  it(".dockerignore excludes dotenv files and runtime state", () => {
    assert.equal(isIgnored(".env", rules), true);
    assert.equal(isIgnored("data/cursor.json", rules), true);
  });
});
