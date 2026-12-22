/**
 * Exclusive instance lock — only one notifier process may own the cursor.
 *
 * Two processes against the same `CURSOR_FILE` race on write-then-rename and
 * double-post the same events to Telegram. The lock sits next to the cursor by
 * default and records only pid / hostname / time — never tokens or keys.
 *
 * Acquisition is exclusive-create (`O_EXCL` / `wx`). A lock whose pid is dead
 * (or whose file is corrupt) is treated as stale and removed so a supervisor
 * restart can reclaim ownership. A live foreign pid fails loud and fast.
 *
 * Stale-lock takeover uses an atomic `.stealing` marker file so that exactly
 * one contender proceeds to rewrite the metadata. This eliminates the
 * read-then-unlink race where a fresh lock could be deleted.
 */

import { mkdir, readFile, unlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { redactText } from "./redact.js";

/** RFC 1035 maximum hostname length; bounds lock owner hostnames in status/health. */
export const MAX_LOCK_HOSTNAME_CHARS = 255;

export interface LockPayload {
  version: 1;
  pid: number;
  hostname: string;
  acquiredAt: string;
}

/**
 * Redacted, secret-free summary of the active instance lock for persisted
 * status snapshots and health reports. Never includes the lock file path or
 * any runtime secret.
 */
export interface InstanceLockSnapshot {
  /** Process ID of the lock owner. */
  pid: number;
  /** Hostname recorded in the lock payload (bounded single-line text), or null. */
  hostname: string | null;
  /** Milliseconds elapsed since the lock was acquired, or null when unavailable/invalid. */
  ageMs: number | null;
}

export interface InstanceLockOwnerInput {
  pid?: number | null | undefined;
  hostname?: string | null | undefined;
  acquiredAt?: string | null | undefined;
}

/**
 * Compute non-negative lock age in whole milliseconds from an ISO-8601
 * acquisition timestamp. Returns `null` when the timestamp is missing or
 * unparseable, and clamps future timestamps (clock skew) to `0`.
 */
export function computeLockAgeMs(
  acquiredAt: string | null | undefined,
  nowMs: number = Date.now(),
): number | null {
  if (typeof acquiredAt !== "string" || acquiredAt.trim().length === 0) return null;
  if (!Number.isFinite(nowMs)) return null;
  const acquiredMs = Date.parse(acquiredAt);
  if (!Number.isFinite(acquiredMs)) return null;
  return Math.max(0, Math.floor(nowMs - acquiredMs));
}

/**
 * Build a secret-free, bounded instance lock snapshot from poller lock fields.
 * Returns `null` when no valid lock owner PID is active.
 */
export function buildInstanceLockSnapshot(
  input: InstanceLockOwnerInput,
  nowMs: number = Date.now(),
  secrets?: readonly string[],
): InstanceLockSnapshot | null {
  const pid = input.pid;
  if (typeof pid !== "number" || !Number.isSafeInteger(pid) || pid <= 0) {
    return null;
  }

  let hostname: string | null = null;
  if (typeof input.hostname === "string") {
    const collapsed = input.hostname.replace(/\s+/g, " ").trim();
    if (collapsed.length > 0) {
      const redacted = redactText(collapsed, {
        maxLen: MAX_LOCK_HOSTNAME_CHARS,
        ...(secrets ? { secrets } : {}),
      });
      hostname = redacted.length > 0 ? redacted : null;
    }
  }

  return {
    pid,
    hostname,
    ageMs: computeLockAgeMs(input.acquiredAt, nowMs),
  };
}

export interface InstanceLockHandle {
  path: string;
  payload: LockPayload;
  release: () => Promise<void>;
}

export class InstanceLockError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "InstanceLockError";
  }
}

export interface AcquireLockOptions {
  /** Absolute ceiling before a lock with a dead/missing pid is always cleared. */
  staleMs?: number;
  pid?: number;
  hostname?: string;
  now?: () => number;
  /** Optional custom process-alive check (used for testing). */
  isProcessAlive?: (pid: number) => boolean;
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/** True when `pid` exists (or is unsignalable — treat as alive). */
export function isProcessAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    // EPERM: process exists but we cannot signal it.
    return code === "EPERM";
  }
}

const STEALING_SUFFIX = ".stealing";

async function readLockFile(lockFile: string): Promise<LockPayload | null> {
  try {
    const raw = await readFile(lockFile, "utf8");
    const parsed = JSON.parse(raw) as Partial<LockPayload>;
    if (parsed.version !== 1 || typeof parsed.pid !== "number") return null;
    if (typeof parsed.hostname !== "string" || typeof parsed.acquiredAt !== "string") return null;
    return {
      version: 1,
      pid: parsed.pid,
      hostname: parsed.hostname,
      acquiredAt: parsed.acquiredAt,
    };
  } catch {
    return null;
  }
}

async function unlinkQuiet(filePath: string): Promise<void> {
  try {
    await unlink(filePath);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code !== "ENOENT") throw err;
  }
}

/**
 * Acquire an exclusive lock at `lockFile`.
 *
 * @throws {InstanceLockError} when another live instance holds the lock.
 */
export async function acquireInstanceLock(
  lockFile: string,
  opts: AcquireLockOptions = {},
): Promise<InstanceLockHandle> {
  const pid = opts.pid ?? process.pid;
  const hostname = opts.hostname ?? os.hostname();
  const now = opts.now ?? Date.now;
  const staleMs = opts.staleMs ?? 24 * 60 * 60 * 1000;
  const isProcessAliveFn = opts.isProcessAlive ?? isProcessAlive;

  await mkdir(path.dirname(lockFile), { recursive: true });

  const payload: LockPayload = {
    version: 1,
    pid,
    hostname,
    acquiredAt: new Date(now()).toISOString(),
  };

  const stealingPath = lockFile + STEALING_SUFFIX;

  async function tryCreate(): Promise<boolean> {
    try {
      await writeFile(lockFile, `${JSON.stringify(payload, null, 2)}\n`, { encoding: "utf8", flag: "wx" });
      return true;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code === "EEXIST") return false;
      throw err;
    }
  }

  async function tryStealStaleLock(existing: LockPayload | null): Promise<boolean> {
    // Try to become the designated stealer by creating the marker exclusively.
    try {
      await writeFile(stealingPath, `${pid}\n`, { encoding: "utf8", flag: "wx" });
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code === "EEXIST") {
        // Another stealer exists. Check if it's abandoned.
        try {
          const markerRaw = await readFile(stealingPath, "utf8");
          const markerPid = Number.parseInt(markerRaw.trim(), 10);
          if (Number.isInteger(markerPid) && markerPid > 0 && !isProcessAliveFn(markerPid)) {
            // Abandoned stealing attempt — remove marker and retry.
            await unlinkQuiet(stealingPath);
            return tryStealStaleLock(existing);
          }
        } catch {
          // Marker unreadable — treat as abandoned.
          await unlinkQuiet(stealingPath);
          return tryStealStaleLock(existing);
        }
        return false;
      }
      throw err;
    }

    // We hold the stealing marker. Re-check that the lock is still the stale
    // one we judged; another contender may have replaced it meanwhile.
    try {
      const current = await readLockFile(lockFile);
      const unchanged =
        current === null
          ? existing === null
          : existing !== null &&
            current.pid === existing.pid &&
            current.acquiredAt === existing.acquiredAt;
      if (!unchanged) return false;
      await writeFile(lockFile, `${JSON.stringify(payload, null, 2)}\n`, { encoding: "utf8", flag: "w" });
      return true;
    } finally {
      await unlinkQuiet(stealingPath);
    }
  }

  for (let attempt = 0; attempt < 3; attempt += 1) {
    if (await tryCreate()) {
      let released = false;
      return {
        path: lockFile,
        payload,
        async release() {
          if (released) return;
          released = true;
          try {
            const existing = await readLockFile(lockFile);
            if (existing && existing.pid === pid) {
              await unlinkQuiet(lockFile);
            }
          } catch (err) {
            console.warn(`[lock] release failed: ${errorMessage(err)}`);
          }
        },
      };
    }

    const existing = await readLockFile(lockFile);
    if (existing && isProcessAliveFn(existing.pid) && existing.pid !== pid) {
      throw new InstanceLockError(
        `Another bot instance is already running (pid ${existing.pid} on ${existing.hostname}, ` +
          `lock ${lockFile}, acquired ${existing.acquiredAt}). ` +
          `Stop that process before starting another — only one instance may own the cursor.`,
      );
    }

    const acquiredAtMs = existing?.acquiredAt ? Date.parse(existing.acquiredAt) : Number.NaN;
    const age = Number.isFinite(acquiredAtMs) ? now() - acquiredAtMs : Number.POSITIVE_INFINITY;
    const reason = existing
      ? existing.pid === pid
        ? `same pid ${existing.pid} left a leftover lock`
        : `pid ${existing.pid} is not running` +
          (age > staleMs ? " and lock exceeded stale budget" : "")
      : "lock file missing or unreadable/corrupt";

    console.warn(`[lock] removing stale lock at ${lockFile}: ${reason}`);

    // Attempt atomic takeover via stealing marker.
    if (await tryStealStaleLock(existing)) {
      let released = false;
      return {
        path: lockFile,
        payload,
        async release() {
          if (released) return;
          released = true;
          try {
            const existing = await readLockFile(lockFile);
            if (existing && existing.pid === pid) {
              await unlinkQuiet(lockFile);
            }
          } catch (err) {
            console.warn(`[lock] release failed: ${errorMessage(err)}`);
          }
        },
      };
    }

    // Another stealer won; loop to re-read and verify.
    await new Promise((r) => setTimeout(r, 10));
  }

  throw new InstanceLockError(`Could not acquire instance lock at ${lockFile} after retries`);
}
