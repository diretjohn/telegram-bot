import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, "..");
const pkg = JSON.parse(readFileSync(path.join(root, "package.json"), "utf8"));
const workflow = readFileSync(path.join(root, ".github", "workflows", "ci.yml"), "utf8");

test("package.json declares a test:coverage script using c8 with thresholds enabled", () => {
  assert.equal(typeof pkg.scripts["test:coverage"], "string");
  assert.match(pkg.scripts["test:coverage"], /\bc8\b/);
  assert.equal(pkg.c8?.["check-coverage"], true);
  for (const metric of ["lines", "statements", "functions", "branches"]) {
    assert.equal(
      typeof pkg.c8?.[metric],
      "number",
      `c8.${metric} threshold must be configured`,
    );
    assert.ok(pkg.c8[metric] > 0 && pkg.c8[metric] <= 100);
  }
});

test("every concrete path in package.json c8.exclude exists on disk", () => {
  const excludes = pkg.c8?.exclude ?? [];
  assert.ok(Array.isArray(excludes));
  for (const entry of excludes) {
    if (/[*?[\]{}]/.test(entry)) continue;
    assert.ok(
      existsSync(path.join(root, entry)),
      `c8.exclude contains non-existent file: ${entry}`,
    );
  }
});

test("CI runs npm run test:coverage in exactly one dedicated job", () => {
  const matches = workflow.match(/^\s+run:\s*npm run test:coverage\s*$/gm) ?? [];
  assert.equal(matches.length, 1, "expected npm run test:coverage in exactly one CI step");
  assert.match(workflow, /^\s{2}coverage:\s*$/m, "expected dedicated coverage job");
});

test("c8 fails with non-zero exit when coverage falls below declared thresholds", () => {
  const tempDir = mkdtempSync(path.join(tmpdir(), "mimir-c8-check-"));
  try {
    const c8Bin = path.join(root, "node_modules", "c8", "bin", "c8.js");
    const result = spawnSync(
      process.execPath,
      [
        c8Bin,
        "--temp-directory",
        path.join(tempDir, "tmp"),
        "--reports-dir",
        path.join(tempDir, "reports"),
        "--reporter",
        "text-summary",
        process.execPath,
        "-e",
        "process.exit(0)",
      ],
      { cwd: root, encoding: "utf8" },
    );
    assert.notEqual(result.status, 0, "c8 must exit non-zero when coverage is below threshold");
    const combined = `${result.stdout}\n${result.stderr}`;
    assert.match(combined, /ERROR: Coverage for lines/i);
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
  }
});
