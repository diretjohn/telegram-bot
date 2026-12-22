/**
 * Contributor environment check (doctor CLI).
 *
 * Provides a one-command verification that the local checkout and environment
 * are usable without contacting external networks (Stellar RPC or Telegram)
 * and without leaking secrets in the console output.
 */

import { execSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { mkdir, readdir, stat, unlink, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parse as parseDotenv } from "dotenv";

import {
  CliUsageError,
  EXIT_ERROR,
  EXIT_OK,
  exitCodeForCliError,
  formatCliError,
  isDirectExecution,
} from "./cli.js";
import { LOG_FORMATS, Logger, type LogFormat } from "./logger.js";
import { redactText, registerSecret } from "./redact.js";
import { MOCK_BOT_TOKEN } from "./stellar/mock-constants.js";
import { validateContractId } from "./stellar/client.js";

export type CheckStatus = "OK" | "WARN" | "FAIL";

export interface CheckResult {
  name: string;
  status: CheckStatus;
  message: string;
}

export interface DoctorReport {
  ok: boolean;
  checks: CheckResult[];
  /**
   * Metadata-only summary of quarantined state files (`.corrupt.*` copies and
   * `quarantine-*.jsonl` records) found in the state directories. Null when no
   * state directory could be scanned. File contents are never read.
   */
  quarantine?: QuarantineArtifactsSummary | null;
}

export interface RedactionProbe {
  /** Logical field name reported if this probe leaks (value is never reported). */
  field: string;
  /** Synthetic secret payload passed through the logger. */
  value: string;
  /** Substring that must not appear in emitted log lines. Defaults to `value`. */
  canary?: string;
  /** Whether to register `value` as a runtime secret in the logger. */
  register?: boolean;
}

export interface RedactionSelfCheckOptions {
  formats?: readonly LogFormat[];
  probes?: readonly RedactionProbe[];
}

export interface DoctorOptions {
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  envPath?: string;
  nodeVersion?: string;
  packageJsonPath?: string;
  /**
   * Override the list of tracked source file paths for the case-collision
   * check. Each entry is a slash-separated path relative to `cwd`. When
   * omitted the check runs `git ls-files` in `cwd`. Injected by tests so
   * the check is exercisable without a real git repository.
   */
  sourceFiles?: string[];
  logFormats?: readonly LogFormat[];
  redactionProbes?: readonly RedactionProbe[];
  /**
   * Override the directories scanned for quarantined state files. When omitted
   * the directories of the configured state files (cursor, digest checkpoint,
   * message index, follow store) are scanned. Injected by tests.
   */
  quarantineDirs?: string[];
}

// ── Quarantined state-file summary ───────────────────────────────────────────
//
// Corrupt state files (cursor, message index, digest checkpoint, follow store)
// are never deleted at startup: they are renamed beside the live path as
// `<stateFile>.corrupt.<stamp>`, and undecodable raw events are preserved as
// `quarantine-<stamp>-<index>.jsonl` records. Operators need to notice those
// forensic artifacts without opening them, so the doctor reports only file
// metadata: count, newest timestamp, and total size. Contents are never read.

/** Quarantine copy of a corrupt state file: `<stateFile>.corrupt.<stamp>[.N]`. */
const CORRUPT_COPY_NAME_RE = /\.corrupt\.(\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-\d{3}Z|\d{1,15})(?:\.\d+)?$/;
/** Preserved undecodable-event record: `quarantine-<stamp>-<index>.jsonl`. */
const EVENT_QUARANTINE_NAME_RE = /^quarantine-(\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-\d{3}Z)-\d{6}\.jsonl$/;

export type QuarantineArtifactKind = "corrupt-copy" | "event-quarantine";

export interface QuarantineArtifactNameInfo {
  kind: QuarantineArtifactKind;
  /** Epoch milliseconds parsed from the filename stamp, or null when absent. */
  stampMs: number | null;
}

/**
 * Parse a quarantine stamp back to epoch milliseconds.
 *
 * Two shapes are accepted: the dashed ISO stamp used by `.corrupt.` quarantine
 * copies (`2026-11-19T00-00-00-000Z`, the form shared with
 * `cursorQuarantinePath` in the poller) and the bare epoch-milliseconds stamp
 * used by the digest-checkpoint and follow-store writers. Returns null when the
 * stamp cannot be understood, so callers can fall back to file mtime. Kept
 * local so the offline doctor never pulls the poller's import graph in.
 */
function parseQuarantineStampMs(stamp: string): number | null {
  if (/^\d{1,15}$/.test(stamp)) {
    const epochMs = Number(stamp);
    return Number.isFinite(epochMs) ? epochMs : null;
  }
  const isoMatch = /^(\d{4}-\d{2}-\d{2})T(\d{2})-(\d{2})-(\d{2})-(\d{3})Z$/.exec(stamp);
  const [isoDay, isoHour, isoMinute, isoSecond, isoMilli] = isoMatch
    ? isoMatch.slice(1)
    : [];
  if (isoDay && isoHour && isoMinute && isoSecond && isoMilli) {
    const iso = `${isoDay}T${isoHour}:${isoMinute}:${isoSecond}.${isoMilli}Z`;
    const parsed = Date.parse(iso);
    return Number.isFinite(parsed) ? parsed : null;
  }
  return null;
}

/**
 * Classify a state-directory file name as a quarantine artifact.
 *
 * Returns null for live state files, temp files, backups, and anything else
 * the runtime still owns, so the doctor never counts a healthy file as
 * quarantined.
 */
export function classifyQuarantineArtifactName(name: string): QuarantineArtifactNameInfo | null {
  const corruptMatch = CORRUPT_COPY_NAME_RE.exec(name);
  const corruptStamp = corruptMatch ? corruptMatch[1] : undefined;
  if (corruptStamp !== undefined) {
    return { kind: "corrupt-copy", stampMs: parseQuarantineStampMs(corruptStamp) };
  }
  const eventMatch = EVENT_QUARANTINE_NAME_RE.exec(name);
  const eventStamp = eventMatch ? eventMatch[1] : undefined;
  if (eventStamp !== undefined) {
    return { kind: "event-quarantine", stampMs: parseQuarantineStampMs(eventStamp) };
  }
  return null;
}

/** One quarantined file, described by metadata only. */
export interface QuarantineArtifactEntry {
  name: string;
  sizeBytes: number;
  /** Epoch milliseconds parsed from the filename stamp, or null. */
  stampMs: number | null;
  /** File mtime in epoch milliseconds, used when no stamp can be parsed. */
  mtimeMs: number;
}

export interface QuarantineArtifactsSummary {
  count: number;
  totalBytes: number;
  /** Newest artifact timestamp as ISO string, or null when none were found. */
  newestTimestamp: string | null;
}

/**
 * Aggregate quarantined-file metadata into a reportable summary.
 *
 * Ordering prefers the filename stamp and falls back to mtime, so a copied or
 * restored artifact still sorts by when it was quarantined when possible.
 */
export function summarizeQuarantineArtifacts(
  entries: readonly QuarantineArtifactEntry[],
): QuarantineArtifactsSummary {
  let totalBytes = 0;
  let newestMs: number | null = null;
  for (const entry of entries) {
    totalBytes += entry.sizeBytes;
    const at = entry.stampMs ?? entry.mtimeMs;
    if (newestMs === null || at > newestMs) {
      newestMs = at;
    }
  }
  return {
    count: entries.length,
    totalBytes,
    newestTimestamp: newestMs === null ? null : new Date(newestMs).toISOString(),
  };
}

interface QuarantineScanResult {
  summary: QuarantineArtifactsSummary;
  /** Directories that were scanned (existing ones only). */
  scannedDirs: string[];
  /** Bounded human-readable reason a directory could not be scanned. */
  error?: string;
}

/**
 * Collect quarantine-artifact metadata for the given directories.
 *
 * Reads directory listings and file stats only; artifact contents are never
 * opened. Missing directories are skipped (a fresh checkout has no state
 * directory yet), while unreadable ones surface as a bounded warning reason.
 */
async function scanQuarantineArtifacts(dirs: readonly string[]): Promise<QuarantineScanResult> {
  const uniqueDirs = [...new Set(dirs.map((d) => path.resolve(d)))];
  const entries: QuarantineArtifactEntry[] = [];
  const scannedDirs: string[] = [];
  let error: string | undefined;

  for (const dir of uniqueDirs) {
    let dirents: Array<{ isFile: () => boolean; name: string }>;
    try {
      dirents = (await readdir(dir, { withFileTypes: true })) as unknown as Array<{
        isFile: () => boolean;
        name: string;
      }>;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException | undefined)?.code;
      if (code === "ENOENT") continue;
      error = err instanceof Error ? err.message.split("\n")[0] : String(err);
      continue;
    }
    scannedDirs.push(dir);
    for (const dirent of dirents) {
      if (!dirent.isFile()) continue;
      const name = typeof dirent.name === "string" ? dirent.name : String(dirent.name ?? "");
      if (name.length === 0) continue;
      const info = classifyQuarantineArtifactName(name);
      if (!info) continue;
      try {
        const fileStat = await stat(path.join(dir, name));
        entries.push({
          name,
          sizeBytes: fileStat.size,
          stampMs: info.stampMs,
          mtimeMs: fileStat.mtimeMs,
        });
      } catch {
        // Unstatable artifact: skipped rather than failing the whole scan.
      }
    }
  }

  return { summary: summarizeQuarantineArtifacts(entries), scannedDirs, error };
}

export function defaultRedactionProbes(): RedactionProbe[] {
  const registeredSecret = ["mimir-probe-", "registered-secret-01"].join("");
  const botToken = ["123456789:", "AAFakeProbeTokenValue0123456789"].join("");
  const stellarSeed = `S${"A".repeat(55)}`;
  const userinfoSecret = ["probe", "pass", "123456"].join("");
  const querySecret = ["probe", "query", "secret98765"].join("");
  const bearerSecret = ["probe", "Bearer", "TokenValue12345"].join("");
  const kvSecret = ["probe", "Kv", "SecretValue98765"].join("");

  return [
    { field: "registered_secret", value: registeredSecret, register: true },
    { field: "bot_token", value: botToken },
    { field: "stellar_seed", value: stellarSeed },
    {
      field: "rpc_url_userinfo",
      value: `https://probeuser:${userinfoSecret}@rpc.example.invalid`,
      canary: userinfoSecret,
    },
    {
      field: "rpc_url_query",
      value: `https://rpc.example.invalid/soroban${["?", "api_key", "="].join("")}${querySecret}`,
      canary: querySecret,
    },
    {
      field: "bearer_token",
      value: `Bearer ${bearerSecret}`,
      canary: bearerSecret,
    },
    {
      field: "env_kv_secret",
      value: `BOT_SECRET=${kvSecret}`,
      canary: kvSecret,
    },
  ];
}

export function runRedactionSelfCheck(options: RedactionSelfCheckOptions = {}): CheckResult {
  const formats = options.formats && options.formats.length > 0 ? options.formats : LOG_FORMATS;
  const probes = options.probes ?? defaultRedactionProbes();
  const leakedFields = new Set<string>();
  const registeredSecrets = probes.filter((probe) => probe.register).map((probe) => probe.value);

  for (const format of formats) {
    const captured: string[] = [];
    Logger.runWithConfig(
      {
        level: "debug",
        format,
        secrets: registeredSecrets,
        sink: (_level, line) => {
          captured.push(line);
        },
      },
      () => {
        for (const probe of probes) {
          captured.length = 0;
          Logger.info("doctor", `redaction self-check ${probe.field}=${probe.value}`, {
            [probe.field]: probe.value,
            nested: { [probe.field]: probe.value },
          });
          const canary = probe.canary ?? probe.value;
          if (canary.length > 0 && captured.some((line) => line.includes(canary))) {
            leakedFields.add(probe.field);
          }
        }
      },
    );
  }

  if (leakedFields.size > 0) {
    return {
      name: "redaction-policy",
      status: "FAIL",
      message: `Redaction policy self-check failed; leaked fields: ${[...leakedFields].join(", ")}`,
    };
  }

  return {
    name: "redaction-policy",
    status: "OK",
    message: `Redaction policy self-check passed (${probes.length} probes across ${formats.join(", ")} log formats)`,
  };
}

export function parseSemver(v: string): [number, number, number] | null {
  const clean = v.replace(/^v/i, "").trim();
  const match = clean.match(/^(\d+)(?:\.(\d+))?(?:\.(\d+))?/);
  if (!match || match[1] === undefined) return null;
  return [
    parseInt(match[1], 10),
    match[2] !== undefined ? parseInt(match[2], 10) : 0,
    match[3] !== undefined ? parseInt(match[3], 10) : 0,
  ];
}

export function satisfiesNodeEngine(currentVersion: string, requirement: string): boolean {
  const current = parseSemver(currentVersion);
  if (!current) return false;

  const req = requirement.trim();
  if (req === "*" || req === "x" || req === "") return true;

  const gteMatch = req.match(/^>=?\s*([0-9v.]+)/i);
  if (gteMatch && gteMatch[1] !== undefined) {
    const isStrict = req.startsWith(">") && !req.startsWith(">=");
    const target = parseSemver(gteMatch[1]);
    if (!target) return false;
    if (isStrict) {
      if (current[0] > target[0]) return true;
      if (current[0] === target[0] && current[1] > target[1]) return true;
      if (current[0] === target[0] && current[1] === target[1] && current[2] > target[2]) return true;
      return false;
    }
    if (current[0] > target[0]) return true;
    if (current[0] === target[0] && current[1] > target[1]) return true;
    if (current[0] === target[0] && current[1] === target[1] && current[2] >= target[2]) return true;
    return false;
  }

  const caretMatch = req.match(/^\^\s*([0-9v.]+)/i);
  if (caretMatch && caretMatch[1] !== undefined) {
    const target = parseSemver(caretMatch[1]);
    if (!target) return false;
    if (current[0] !== target[0]) return false;
    if (current[1] > target[1]) return true;
    if (current[1] === target[1] && current[2] >= target[2]) return true;
    return false;
  }

  const simpleMatch = req.match(/^([0-9]+)(?:\.([0-9]+|x))?(?:\.([0-9]+|x))?/i);
  if (simpleMatch && simpleMatch[1] !== undefined) {
    const maj = parseInt(simpleMatch[1], 10);
    if (simpleMatch[2] === undefined || simpleMatch[2].toLowerCase() === "x") {
      return current[0] === maj;
    }
    const min = parseInt(simpleMatch[2], 10);
    if (simpleMatch[3] === undefined || simpleMatch[3].toLowerCase() === "x") {
      return current[0] === maj && current[1] === min;
    }
    const patch = parseInt(simpleMatch[3], 10);
    return current[0] === maj && current[1] === min && current[2] === patch;
  }

  return false;
}

/**
 * Return pairs of tracked paths that collide on a case-insensitive filesystem.
 *
 * Two paths collide when they are identical after `toLowerCase()` but differ
 * in their original casing. The check is independent of checkout order: it
 * operates entirely on the sorted path list produced by `git ls-files`, so the
 * result is the same regardless of which variant was checked out first.
 *
 * @param files - tracked paths relative to the repository root (one per entry).
 *   Backslash separators (Windows git output) are normalised to forward slashes
 *   before comparison so the detection is consistent across platforms.
 * @returns An array of collision groups; each group is the set of paths (two or
 *   more) that share the same case-folded key.
 */
export function findCaseCollisions(files: string[]): string[][] {
  const byLower = new Map<string, string[]>();
  for (const f of files) {
    const normalised = f.replace(/\\/g, "/");
    const key = normalised.toLowerCase();
    const bucket = byLower.get(key);
    if (bucket) {
      bucket.push(normalised);
    } else {
      byLower.set(key, [normalised]);
    }
  }
  const collisions: string[][] = [];
  for (const group of byLower.values()) {
    if (group.length > 1) {
      collisions.push(group.slice().sort());
    }
  }
  return collisions.sort((a, b) => (a[0] ?? "").localeCompare(b[0] ?? ""));
}

/**
 * List the files tracked by git in `cwd`. Returns an empty array and a
 * diagnostic string on failure (missing git, not a repository, etc.).
 */
function listTrackedFiles(cwd: string): { files: string[]; error?: string } {
  try {
    const out = execSync("git ls-files", { cwd, encoding: "utf8", stdio: ["pipe", "pipe", "pipe"] });
    const files = out
      .split("\n")
      .map((l) => l.trim())
      .filter((l) => l.length > 0);
    return { files };
  } catch (err) {
    const msg = err instanceof Error ? err.message.split("\n")[0] : String(err);
    return { files: [], error: msg };
  }
}

function findPackageEngines(cwd: string, explicitPath?: string): { enginesNode?: string; error?: string } {
  const candidatePaths = explicitPath
    ? [explicitPath]
    : [
        path.join(cwd, "package.json"),
        path.join(path.dirname(fileURLToPath(import.meta.url)), "../package.json"),
      ];

  for (const p of candidatePaths) {
    try {
      if (existsSync(p)) {
        const content = readFileSync(p, "utf8");
        const parsed = JSON.parse(content) as { engines?: { node?: unknown } };
        if (parsed.engines && typeof parsed.engines.node === "string") {
          return { enginesNode: parsed.engines.node };
        }
      }
    } catch (err) {
      return { error: `Failed to read package.json at ${p}: ${err instanceof Error ? err.message : String(err)}` };
    }
  }
  return {};
}

const TELEGRAM_TOKEN_SHAPE = /^\d{5,}:[A-Za-z0-9_-]{15,}$/;

export async function runDoctor(options: DoctorOptions = {}): Promise<DoctorReport> {
  const cwd = path.resolve(options.cwd ?? process.cwd());
  const checks: CheckResult[] = [];

  // 1. Node version check
  const currentVersion = options.nodeVersion ?? process.version;
  const { enginesNode } = findPackageEngines(cwd, options.packageJsonPath);

  if (enginesNode) {
    if (satisfiesNodeEngine(currentVersion, enginesNode)) {
      checks.push({
        name: "node-version",
        status: "OK",
        message: `Node.js version ${currentVersion} satisfies engines requirement (${enginesNode})`,
      });
    } else {
      checks.push({
        name: "node-version",
        status: "FAIL",
        message: `Node.js version ${currentVersion} does not satisfy engines requirement (${enginesNode})`,
      });
    }
  } else {
    checks.push({
      name: "node-version",
      status: "WARN",
      message: `Node.js version ${currentVersion} (engines.node not found in package.json)`,
    });
  }

  // 2. Presence of .env
  const explicitEnvPath = options.envPath ?? options.env?.DOTENV_CONFIG_PATH ?? process.env.DOTENV_CONFIG_PATH;
  const envFilePath = explicitEnvPath ? path.resolve(cwd, explicitEnvPath) : path.join(cwd, ".env");
  const relEnvPath = path.relative(cwd, envFilePath) || ".env";

  let parsedDotenv: Record<string, string> = {};
  if (existsSync(envFilePath)) {
    try {
      const content = readFileSync(envFilePath, "utf8");
      parsedDotenv = parseDotenv(content);
      checks.push({
        name: "env-file",
        status: "OK",
        message: `.env file found (${relEnvPath})`,
      });
    } catch (err) {
      checks.push({
        name: "env-file",
        status: "FAIL",
        message: `Failed to read .env file (${relEnvPath}): ${err instanceof Error ? err.message : String(err)}`,
      });
    }
  } else {
    checks.push({
      name: "env-file",
      status: "FAIL",
      message: `.env file missing (${relEnvPath} not found; copy from .env.example)`,
    });
  }

  // Merge loaded dotenv with provided/process env (process env overrides file)
  const envSource = options.env ?? process.env;
  const effectiveEnv: Record<string, string | undefined> = { ...parsedDotenv };
  for (const [k, v] of Object.entries(envSource)) {
    if (v !== undefined) {
      effectiveEnv[k] = v;
    }
  }

  // Register secrets so any accidental print would still be masked
  if (effectiveEnv.BOT_TOKEN) {
    registerSecret(effectiveEnv.BOT_TOKEN);
  }

  // 3. Writability of cursor directory
  const cursorSetting = effectiveEnv.CURSOR_FILE || "./data/cursor.json";
  const resolvedCursorPath = path.resolve(cwd, cursorSetting);
  const cursorDir = path.dirname(resolvedCursorPath);
  const relCursorDir = path.relative(cwd, cursorDir) || cursorDir;

  try {
    if (!existsSync(cursorDir)) {
      await mkdir(cursorDir, { recursive: true });
    }
    const probeFile = path.join(
      cursorDir,
      `.doctor-probe-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2)}`,
    );
    await writeFile(probeFile, "probe", "utf8");
    await unlink(probeFile);
    checks.push({
      name: "cursor-directory",
      status: "OK",
      message: `Cursor directory is writable (${relCursorDir})`,
    });
  } catch (err) {
    checks.push({
      name: "cursor-directory",
      status: "FAIL",
      message: `Cursor directory is not writable (${relCursorDir}): ${err instanceof Error ? err.message : String(err)}`,
    });
  }

  // 4. Contract IDs validation via validateContractId
  for (const contractField of ["MARKET_CONTRACT_ID", "SQUAD_CONTRACT_ID"] as const) {
    const rawVal = effectiveEnv[contractField];
    if (rawVal === undefined || rawVal.trim() === "") {
      checks.push({
        name: contractField,
        status: "FAIL",
        message: `${contractField} is missing or empty`,
      });
      continue;
    }
    try {
      validateContractId(rawVal.trim(), contractField);
      const trimmed = rawVal.trim();
      const truncated = `${trimmed.slice(0, 4)}…${trimmed.slice(-4)}`;
      checks.push({
        name: contractField,
        status: "OK",
        message: `${contractField} format is valid (${truncated})`,
      });
    } catch (err) {
      checks.push({
        name: contractField,
        status: "FAIL",
        message: `${contractField}: ${err instanceof Error ? err.message : String(err)}`,
      });
    }
  }

  // 5. Bot token shape check (checked only for shape; value never output)
  const botToken = effectiveEnv.BOT_TOKEN;
  if (botToken === undefined || botToken.trim() === "") {
    checks.push({
      name: "BOT_TOKEN",
      status: "WARN",
      message: "BOT_TOKEN is unset or empty (required for Telegram bot; optional for offline scanner)",
    });
  } else {
    const trimmedToken = botToken.trim();
    if (TELEGRAM_TOKEN_SHAPE.test(trimmedToken)) {
      checks.push({
        name: "BOT_TOKEN",
        status: "OK",
        message: "BOT_TOKEN shape is valid (<digits>:<token>)",
      });
    } else if (trimmedToken === MOCK_BOT_TOKEN || effectiveEnv.MIMIR_PROFILE === "mock") {
      checks.push({
        name: "BOT_TOKEN",
        status: "OK",
        message: "BOT_TOKEN using mock profile placeholder",
      });
    } else {
      checks.push({
        name: "BOT_TOKEN",
        status: "FAIL",
        message: "BOT_TOKEN does not match expected Telegram bot token shape (<digits>:<token>)",
      });
    }
  }

  // 6. Telegram chat ID (warn if unset, fail if malformed)
  const chatId = effectiveEnv.TELEGRAM_CHAT_ID;
  if (chatId === undefined || chatId.trim() === "") {
    checks.push({
      name: "TELEGRAM_CHAT_ID",
      status: "WARN",
      message: "TELEGRAM_CHAT_ID is unset (required for Telegram bot)",
    });
  } else {
    const ids = chatId
      .trim()
      .split(",")
      .map((s) => s.trim())
      .filter((s) => s.length > 0);
    const invalid = ids.filter((id) => !/^-?\d+$/.test(id) && !/^@[A-Za-z0-9_]{4,}$/.test(id));
    if (invalid.length > 0) {
      checks.push({
        name: "TELEGRAM_CHAT_ID",
        status: "FAIL",
        message: "TELEGRAM_CHAT_ID contains an invalid chat ID (expected numeric ID or @channelusername)",
      });
    } else {
      checks.push({
        name: "TELEGRAM_CHAT_ID",
        status: "OK",
        message: `TELEGRAM_CHAT_ID format is valid (${ids.length} destination${ids.length === 1 ? "" : "s"})`,
      });
    }
  }

  // 7. Redaction policy self-check across all configured log formats
  checks.push(
    runRedactionSelfCheck({
      formats: options.logFormats,
      probes: options.redactionProbes,
    }),
  );
  // 7. Case-insensitive source-file collision check
  {
    let trackedFiles: string[];
    let listError: string | undefined;

    if (options.sourceFiles !== undefined) {
      trackedFiles = options.sourceFiles;
    } else {
      const result = listTrackedFiles(cwd);
      trackedFiles = result.files;
      listError = result.error;
    }

    if (listError !== undefined) {
      checks.push({
        name: "case-collisions",
        status: "WARN",
        message: `Case-collision check skipped: could not list tracked files (${listError})`,
      });
    } else {
      const collisions = findCaseCollisions(trackedFiles);
      if (collisions.length === 0) {
        checks.push({
          name: "case-collisions",
          status: "OK",
          message: "No case-insensitive filename collisions among tracked source files",
        });
      } else {
        const summary = collisions.map((group) => group.join(" vs ")).join("; ");
        checks.push({
          name: "case-collisions",
          status: "FAIL",
          message: `Case-insensitive filename collisions detected (${collisions.length}): ${summary}`,
        });
      }
    }
  }

  // 8. Quarantined state-file summary (metadata only; contents never read)
  let quarantineSummary: QuarantineArtifactsSummary | null = null;
  {
    const stateFileSettings = [
      effectiveEnv.CURSOR_FILE ?? "./data/cursor.json",
      effectiveEnv.DIGEST_CHECKPOINT_FILE ?? "./data/digest-checkpoint.json",
      effectiveEnv.MESSAGE_INDEX_FILE ?? "./data/message-index.json",
      ...(effectiveEnv.FOLLOW_FILE ? [effectiveEnv.FOLLOW_FILE] : []),
    ];
    const quarantineDirs = options.quarantineDirs ?? stateFileSettings.map((setting) =>
      path.dirname(path.resolve(cwd, setting)),
    );
    const scan = await scanQuarantineArtifacts(quarantineDirs);
    // Report a structured summary whenever the scan produced an answer; keep
    // it null only when nothing could be scanned at all.
    quarantineSummary = scan.scannedDirs.length > 0 || scan.error === undefined ? scan.summary : null;
    const dirCount = scan.scannedDirs.length;
    const label = dirCount > 1 ? `${dirCount} state directories` : relCursorDir;

    if (scan.error !== undefined) {
      checks.push({
        name: "quarantined-state-files",
        status: "WARN",
        message: `Quarantined state-file scan skipped: could not read ${label}: ${scan.error}`,
      });
    } else if (scan.summary.count === 0) {
      checks.push({
        name: "quarantined-state-files",
        status: "OK",
        message: `No quarantined state files (.corrupt.* copies or quarantine-*.jsonl records) in ${label}`,
      });
    } else {
      checks.push({
        name: "quarantined-state-files",
        status: "WARN",
        message:
          `Quarantined state files present in ${label}: ${scan.summary.count} file(s), ` +
          `newest ${scan.summary.newestTimestamp ?? "unknown"}, ` +
          `${scan.summary.totalBytes} bytes total ` +
          "(metadata only; contents are never read — delete after triage)",
      });
    }
  }

  const ok = !checks.some((c) => c.status === "FAIL");
  return { ok, checks, quarantine: quarantineSummary };
}

export function formatCheckLine(check: CheckResult): string {
  const tag = `[${check.status}]`.padEnd(8, " ");
  return redactText(`${tag} ${check.message}`);
}

export const DOCTOR_USAGE = "usage: npm run doctor [--help]";

export interface DoctorCliArgs {
  help: boolean;
}

/** Parse doctor CLI flags. Unknown flags are usage errors (EXIT_USAGE). */
export function parseDoctorArgs(argv: readonly string[] = process.argv.slice(2)): DoctorCliArgs {
  let help = false;
  for (const arg of argv) {
    if (arg === "--help" || arg === "-h") {
      help = true;
      continue;
    }
    throw new CliUsageError(`unknown option: ${arg}`, { usage: DOCTOR_USAGE });
  }
  return { help };
}

async function main(): Promise<void> {
  const args = parseDoctorArgs();
  if (args.help) {
    console.log(DOCTOR_USAGE);
    process.exit(EXIT_OK);
  }
  const report = await runDoctor();
  for (const check of report.checks) {
    console.log(formatCheckLine(check));
  }
  process.exit(report.ok ? EXIT_OK : EXIT_ERROR);
}

if (isDirectExecution(import.meta.url)) {
  main().catch((err: unknown) => {
    console.error(formatCliError(err, "doctor"));
    process.exit(exitCodeForCliError(err, EXIT_ERROR));
  });
}
