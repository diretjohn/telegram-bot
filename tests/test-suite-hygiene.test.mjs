import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";

const ROOT = process.cwd();

function collectFiles(dir, predicate, results = []) {
  if (!existsSync(dir)) return results;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      collectFiles(full, predicate, results);
    } else if (predicate(full, entry.name)) {
      results.push(relative(ROOT, full).replace(/\\/g, "/"));
    }
  }
  return results;
}

describe("test suite and build hygiene", () => {
  it("tsconfig.json excludes *.test.ts files from the dist build", () => {
    const tsconfig = JSON.parse(readFileSync(join(ROOT, "tsconfig.json"), "utf8"));
    assert.ok(Array.isArray(tsconfig.exclude), "tsconfig.json must define an exclude list");
    assert.ok(
      tsconfig.exclude.some((pattern) => pattern.includes(".test.ts")),
      `tsconfig.json exclude must cover *.test.ts, got: ${JSON.stringify(tsconfig.exclude)}`,
    );
  });

  it("emits no test files into dist/", () => {
    const distDir = join(ROOT, "dist");
    if (!existsSync(distDir)) return;
    const leaked = collectFiles(distDir, (_full, name) => /\.test\.(?:[cm]?js|ts)(?:\.map)?$/.test(name));
    assert.deepEqual(leaked, [], `Found test artifacts in dist/: ${leaked.join(", ")}`);
  });

  it("keeps no unexecuted *.test.ts files under src/ or test/", () => {
    const strayInSrc = collectFiles(join(ROOT, "src"), (_full, name) => /\.test\.ts$/.test(name));
    const strayInTest = collectFiles(join(ROOT, "test"), (_full, name) => /\.test\.ts$/.test(name));
    assert.deepEqual(strayInSrc, [], `Found stray test files under src/: ${strayInSrc.join(", ")}`);
    assert.deepEqual(strayInTest, [], `Found stray test files under test/: ${strayInTest.join(", ")}`);
  });
});
