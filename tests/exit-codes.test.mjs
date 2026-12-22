import assert from "node:assert/strict";
import { readFile, readdir } from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import * as exitCodes from "../dist/exitCodes.js";

const sourcePath = new URL("../src/exitCodes.ts", import.meta.url);
const source = await readFile(sourcePath, "utf8");

// Extract all comment blocks (/* ... */ and // ...) from src/exitCodes.ts
const commentBlocks = (
  source.match(/\/\*[\s\S]*?\*\/|\/\/.*$/gm) ?? []
).join("\n");

const exitEntries = Object.entries(exitCodes).filter(([name]) =>
  name.startsWith("EXIT_"),
);

test("dist/exitCodes.js exports EXIT_* constants", () => {
  assert.ok(
    exitEntries.length > 0,
    "Expected at least one EXIT_* export from dist/exitCodes.js",
  );
});

test("every EXIT_* export is an integer in an allowed application or POSIX range", () => {
  for (const [name, value] of exitEntries) {
    assert.equal(
      typeof value,
      "number",
      `${name} must be a number, got ${typeof value}`,
    );
    assert.ok(
      Number.isInteger(value),
      `${name} must be an integer, got ${value}`,
    );
    assert.ok(
      (value >= 0 && value <= 125) || value === 130 || value === 143,
      `${name} must be in range 0-125 or a documented POSIX signal status, got ${value}`,
    );
  }
});

test("every EXIT_* export has a unique value", () => {
  const seen = new Map();
  for (const [name, value] of exitEntries) {
    assert.ok(
      !seen.has(value),
      `Duplicate exit code ${value} shared by ${seen.get(value)} and ${name}`,
    );
    seen.set(value, name);
  }
});

test("every EXIT_* constant name is documented in src/exitCodes.ts comment block", () => {
  assert.ok(
    commentBlocks.length > 0,
    "Expected header comment block in src/exitCodes.ts",
  );
  for (const [name] of exitEntries) {
    const pattern = new RegExp(`\\b${name}\\b`);
    assert.match(
      commentBlocks,
      pattern,
      `${name} is not documented in src/exitCodes.ts comment block`,
    );
  }
});

test("forced second-signal statuses match POSIX SIGINT and SIGTERM conventions", () => {
  assert.equal(exitCodes.EXIT_SIGINT_FORCED, 128 + 2);
  assert.equal(exitCodes.EXIT_SIGTERM_FORCED, 128 + 15);
  assert.equal(exitCodes.forcedSignalExitCode("SIGINT"), 130);
  assert.equal(exitCodes.forcedSignalExitCode("SIGTERM"), 143);
});

test("unsupported forced-shutdown signals are rejected", () => {
  assert.throws(
    () => exitCodes.forcedSignalExitCode("SIGHUP"),
    /Unsupported forced-shutdown signal/,
  );
});

// ---------------------------------------------------------------------------
// Call-site requirement (#1354)
//
// Every EXIT_* constant must actually be emitted: passed to process.exit(),
// assigned to process.exitCode / an exitCode field, or returned by a CLI
// entry point (whose caller passes the value to process.exit()). A constant
// that is only defined, imported, documented, compared against, or mentioned
// in a comment/string does not count. The one exception is an explicit
// reserved entry below, with a reason: the taxonomy documents the code ahead
// of the wiring so supervisors can rely on the numbering staying stable.
// Remove a reserved entry in the same change that wires its call site; the
// stale-entry check below enforces that.
// ---------------------------------------------------------------------------

const RESERVED_EXIT_CODES = {
  EXIT_RPC_PERSISTENT:
    "Reserved for the persistent Stellar RPC failure exit (code 3). " +
    "The poller does not yet exit after a consecutive-failure " +
    "threshold, so nothing emits this code yet; it is documented now " +
    "so the number stays stable for supervisors when that deliberate " +
    "restart exit is wired up.",
};

/**
 * Remove comments and string/template literals so a constant mentioned in
 * prose or a log message is never mistaken for a call site.
 */
function stripCommentsAndStrings(code) {
  let out = "";
  let i = 0;
  while (i < code.length) {
    const ch = code[i];
    const next = code[i + 1] ?? "";
    if (ch === "/" && next === "/") {
      while (i < code.length && code[i] !== "\n") i += 1;
    } else if (ch === "/" && next === "*") {
      i += 2;
      while (i < code.length && !(code[i] === "*" && code[i + 1] === "/")) {
        if (code[i] === "\n") out += "\n";
        i += 1;
      }
      i += 2;
    } else if (ch === '"' || ch === "'" || ch === "`") {
      const quote = ch;
      i += 1;
      while (i < code.length && code[i] !== quote) {
        if (code[i] === "\\") i += 1;
        if (code[i] === "\n") out += "\n";
        i += 1;
      }
      i += 1;
      out += '""';
    } else {
      out += ch;
      i += 1;
    }
  }
  return out;
}

/** Extract the balanced (...) argument starting at the given "(" index. */
function balancedParens(code, openIndex) {
  let depth = 0;
  for (let i = openIndex; i < code.length; i += 1) {
    if (code[i] === "(") depth += 1;
    if (code[i] === ")") {
      depth -= 1;
      if (depth === 0) return code.slice(openIndex + 1, i);
    }
  }
  return code.slice(openIndex + 1);
}

/**
 * Expressions whose value becomes the process exit status: process.exit(...)
 * arguments, process.exitCode / exitCode assignments, and (outside the
 * definition module) return values, which CLI entry points hand back to a
 * caller that passes them to process.exit().
 */
function exitStatusExpressions(code, { includeReturns }) {
  const expressions = [];
  for (const match of code.matchAll(/\bprocess\.exit\s*\(/g)) {
    expressions.push(balancedParens(code, match.index + match[0].length - 1));
  }
  for (const match of code.matchAll(
    /\bprocess\.exitCode\s*=(?!=)\s*([^;\n]+)/g,
  )) {
    expressions.push(match[1]);
  }
  for (const match of code.matchAll(
    /(?<![\w$.])exitCode\s*(?::|=(?!=))\s*([^;,\n}]+)/g,
  )) {
    expressions.push(match[1]);
  }
  if (includeReturns) {
    for (const match of code.matchAll(/\breturn\b([^;\n]*)/g)) {
      expressions.push(match[1]);
    }
  }
  return expressions;
}

/** Map of import aliases for EXIT_* constants: local name -> constant name. */
function exitCodeAliases(code) {
  const aliases = new Map();
  for (const match of code.matchAll(
    /import\s*\{([^}]*)\}\s*from\s*""\s*;/g,
  )) {
    for (const entry of match[1].split(",")) {
      const alias = entry
        .trim()
        .match(/^(EXIT_[A-Z_]+)\s+as\s+([A-Za-z_$][\w$]*)$/);
      if (alias) aliases.set(alias[2], alias[1]);
    }
  }
  return aliases;
}

/** EXIT_* constants an expression emits (comparisons do not count). */
function constantsInExpression(expression, aliases) {
  const withoutComparisons = expression
    .replace(/(?:===|!==|==|!=)\s*(?:[\w$]+\.)?EXIT_[A-Z_]+\b/g, "")
    .replace(/\bEXIT_[A-Z_]+\s*(?:===|!==|==|!=)/g, "");
  const names = new Set(
    withoutComparisons.match(/\bEXIT_[A-Z_]+\b/g) ?? [],
  );
  for (const [local, constant] of aliases) {
    if (new RegExp(`\\b${local}\\b`).test(withoutComparisons)) {
      names.add(constant);
    }
  }
  return names;
}

/**
 * Helpers defined in the taxonomy module that return EXIT_* constants, e.g.
 * forcedSignalExitCode(). A returned constant only counts once a call site
 * passes the helper's result to process.exit() (or equivalent); merely
 * defining the helper does not.
 */
function taxonomyHelpers(code) {
  const helpers = new Map();
  for (const match of code.matchAll(
    /\bfunction\s+([A-Za-z_$][\w$]*)\s*\([^)]*\)[^{]*\{/g,
  )) {
    let depth = 0;
    let end = match.index + match[0].length - 1;
    for (let i = end; i < code.length; i += 1) {
      if (code[i] === "{") depth += 1;
      if (code[i] === "}") {
        depth -= 1;
        if (depth === 0) {
          end = i;
          break;
        }
      }
    }
    const body = code.slice(match.index, end + 1);
    const returned = new Set();
    for (const ret of body.matchAll(/\breturn\b([^;\n]*)/g)) {
      for (const name of constantsInExpression(ret[1], new Map())) {
        returned.add(name);
      }
    }
    if (returned.size > 0) helpers.set(match[1], returned);
  }
  return helpers;
}

/**
 * Collect every EXIT_* constant with a real call site across the given
 * sources ([{ path, code }], paths relative to the repo root).
 */
function collectUsedExitCodes(sources) {
  const stripped = sources.map(({ path: filePath, code }) => ({
    path: filePath,
    code: stripCommentsAndStrings(code),
  }));
  const helpers = new Map();
  for (const { path: filePath, code } of stripped) {
    if (filePath.endsWith("src/exitCodes.ts")) {
      for (const [name, constants] of taxonomyHelpers(code)) {
        helpers.set(name, constants);
      }
    }
  }

  const used = new Set();
  for (const { path: filePath, code } of stripped) {
    const aliases = exitCodeAliases(code);
    const expressions = exitStatusExpressions(code, {
      // Returns inside the definition module are helper internals, counted
      // only through a call site below; returns elsewhere are CLI results.
      includeReturns: !filePath.endsWith("src/exitCodes.ts"),
    });
    for (const expression of expressions) {
      for (const name of constantsInExpression(expression, aliases)) {
        used.add(name);
      }
      for (const [helper, constants] of helpers) {
        if (new RegExp(`\\b${helper}\\s*\\(`).test(expression)) {
          for (const name of constants) used.add(name);
        }
      }
    }
  }
  return used;
}

/** Human-readable problems with the defined/used/reserved exit codes. */
function exitCodeProblems({ defined, used, reserved }) {
  const problems = [];
  for (const name of defined) {
    if (!used.has(name) && !(name in reserved)) {
      problems.push(
        `${name} is documented but never passed to process.exit() or ` +
          `returned by a CLI; wire up a call site or add it to ` +
          `RESERVED_EXIT_CODES in tests/exit-codes.test.mjs with a reason`,
      );
    }
  }
  for (const [name, reason] of Object.entries(reserved)) {
    if (!defined.includes(name)) {
      problems.push(
        `RESERVED_EXIT_CODES lists ${name}, which is not an EXIT_* ` +
          `export of src/exitCodes.ts; remove the stale entry`,
      );
    } else if (used.has(name)) {
      problems.push(
        `${name} now has a call site but is still in ` +
          `RESERVED_EXIT_CODES; remove the reserved entry`,
      );
    }
    if (typeof reason !== "string" || reason.trim().length < 20) {
      problems.push(
        `RESERVED_EXIT_CODES entry for ${name} needs an explicit reason ` +
          `explaining why the code is documented before it is emitted`,
      );
    }
  }
  return problems;
}

async function readSourceTree() {
  const repoRoot = fileURLToPath(new URL("..", import.meta.url));
  const sources = [];
  async function walk(dir) {
    for (const entry of await readdir(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) await walk(full);
      else if (entry.name.endsWith(".ts")) {
        sources.push({
          path: path.relative(repoRoot, full),
          code: await readFile(full, "utf8"),
        });
      }
    }
  }
  await walk(path.join(repoRoot, "src"));
  return sources;
}

test("every EXIT_* constant has a call site or an explicit reserved reason", async () => {
  const used = collectUsedExitCodes(await readSourceTree());
  const problems = exitCodeProblems({
    defined: exitEntries.map(([name]) => name),
    used,
    reserved: RESERVED_EXIT_CODES,
  });
  assert.deepEqual(problems, [], problems.join("\n"));
});

test("call-site check fails for a documented code that is never emitted", () => {
  const sources = [
    {
      path: "src/exitCodes.ts",
      code: "export const EXIT_OK = 0;\nexport const EXIT_DEAD = 9;",
    },
    {
      path: "src/cli.ts",
      // Imported, compared against, and mentioned in a comment and a log
      // string -- none of that emits the code.
      code: [
        'import { EXIT_DEAD, EXIT_OK } from "./exitCodes.js";',
        "// EXIT_DEAD would go here one day",
        'console.log("EXIT_DEAD");',
        "if (code === EXIT_DEAD) process.exit(EXIT_OK);",
      ].join("\n"),
    },
  ];
  const problems = exitCodeProblems({
    defined: ["EXIT_OK", "EXIT_DEAD"],
    used: collectUsedExitCodes(sources),
    reserved: {},
  });
  assert.equal(problems.length, 1);
  assert.match(problems[0], /EXIT_DEAD is documented but never passed/);
});

test("call-site check accepts process.exit, CLI returns, and exitCode fields", () => {
  const sources = [
    {
      path: "src/exitCodes.ts",
      code: [
        "export const EXIT_OK = 0;",
        "export const EXIT_ERROR = 1;",
        "export const EXIT_USAGE = 4;",
        "export const EXIT_SIGINT_FORCED = 130;",
        "export function forcedSignalExitCode() {",
        "  return EXIT_SIGINT_FORCED;",
        "}",
      ].join("\n"),
    },
    {
      path: "src/cli.ts",
      code: [
        'import { EXIT_ERROR, EXIT_OK, EXIT_USAGE, forcedSignalExitCode } from "./exitCodes.js";',
        "export function main(ok) {",
        "  if (!ok) return EXIT_USAGE;",
        "  return { exitCode: EXIT_OK };",
        "}",
        "process.exit(main(true).exitCode);",
        "process.exit(forcedSignalExitCode());",
        "process.exitCode = EXIT_ERROR;",
      ].join("\n"),
    },
  ];
  const problems = exitCodeProblems({
    defined: ["EXIT_OK", "EXIT_ERROR", "EXIT_USAGE", "EXIT_SIGINT_FORCED"],
    used: collectUsedExitCodes(sources),
    reserved: {},
  });
  assert.deepEqual(problems, []);
});

test("a taxonomy helper that is never called does not count as a call site", () => {
  const sources = [
    {
      path: "src/exitCodes.ts",
      code: [
        "export const EXIT_DEAD = 9;",
        "export function deadExitCode() { return EXIT_DEAD; }",
      ].join("\n"),
    },
    { path: "src/cli.ts", code: "process.exit(0);" },
  ];
  const problems = exitCodeProblems({
    defined: ["EXIT_DEAD"],
    used: collectUsedExitCodes(sources),
    reserved: {},
  });
  assert.equal(problems.length, 1);
  assert.match(problems[0], /EXIT_DEAD/);
});

test("reserved entries need a reason and must not go stale", () => {
  const defined = ["EXIT_OK", "EXIT_DEAD"];
  const used = new Set(["EXIT_OK"]);

  // Reserved with a reason: accepted.
  assert.deepEqual(
    exitCodeProblems({
      defined,
      used,
      reserved: {
        EXIT_DEAD: "Documented ahead of the wiring so the number is stable.",
      },
    }),
    [],
  );

  // Reserved without a reason: rejected.
  const noReason = exitCodeProblems({
    defined,
    used,
    reserved: { EXIT_DEAD: "" },
  });
  assert.equal(noReason.length, 1);
  assert.match(noReason[0], /needs an explicit reason/);

  // Reserved entry for a constant that does not exist: rejected.
  const unknown = exitCodeProblems({
    defined,
    used,
    reserved: {
      EXIT_DEAD: "Documented ahead of the wiring so the number is stable.",
      EXIT_GONE: "Documented ahead of the wiring so the number is stable.",
    },
  });
  assert.equal(unknown.length, 1);
  assert.match(unknown[0], /EXIT_GONE.*not an EXIT_\* export/);

  // Reserved entry left behind after the code was wired up: rejected.
  const stale = exitCodeProblems({
    defined,
    used: new Set(["EXIT_OK", "EXIT_DEAD"]),
    reserved: {
      EXIT_DEAD: "Documented ahead of the wiring so the number is stable.",
    },
  });
  assert.equal(stale.length, 1);
  assert.match(stale[0], /now has a call site/);
});

test("aliased imports passed to process.exit count as call sites", () => {
  const sources = [
    {
      path: "src/exitCodes.ts",
      code: "export const EXIT_USAGE = 4;",
    },
    {
      path: "src/cli.ts",
      code: [
        'import { EXIT_USAGE as USAGE } from "./exitCodes.js";',
        "process.exit(USAGE);",
      ].join("\n"),
    },
  ];
  assert.deepEqual(
    exitCodeProblems({
      defined: ["EXIT_USAGE"],
      used: collectUsedExitCodes(sources),
      reserved: {},
    }),
    [],
  );
});
