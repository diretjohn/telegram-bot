import assert from "node:assert/strict";
import { mkdtemp, readFile, writeFile, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

import {
  acquireInstanceLock,
  InstanceLockError,
  isProcessAlive,
} from "../dist/instanceLock.js";

async function tempLockFile(name = "poller.lock") {
  const dir = await mkdtemp(path.join(tmpdir(), "mimir-lock-"));
  return path.join(dir, name);
}

async function writeStaleLock(lockFile, payload) {
  await writeFile(lockFile, `${JSON.stringify(payload, null, 2)}\n`, "utf8");
}

async function readLockMeta(lockFile) {
  return JSON.parse(await readFile(lockFile, "utf8"));
}

async function lockFileExists(lockFile) {
  try {
    const s = await stat(lockFile);
    return s.isFile();
  } catch {
    return false;
  }
}

test("acquireInstanceLock succeeds and writes pid-only payload", async () => {
  const lockFile = await tempLockFile();
  const handle = await acquireInstanceLock(lockFile, {
    pid: process.pid,
    hostname: "test-host",
    now: () => Date.parse("2026-09-24T00:00:00.000Z"),
  });

  const parsed = await readLockMeta(lockFile);
  assert.equal(parsed.version, 1);
  assert.equal(parsed.pid, process.pid);
  assert.equal(parsed.hostname, "test-host");
  assert.equal(parsed.acquiredAt, "2026-09-24T00:00:00.000Z");
  // Never persist secrets in the lock file.
  assert.equal("token" in parsed, false);
  assert.equal("botToken" in parsed, false);

  await handle.release();
  assert.equal(await lockFileExists(lockFile), false);
});

test("second acquire against a live holder fails loud", async () => {
  const lockFile = await tempLockFile();
  const first = await acquireInstanceLock(lockFile, { pid: process.pid, hostname: "a" });

  await assert.rejects(
    () => acquireInstanceLock(lockFile, { pid: process.pid + 1_000_000, hostname: "b" }),
    (err) => {
      assert.ok(err instanceof InstanceLockError);
      assert.match(err.message, /Already running|already running/i);
      assert.doesNotMatch(err.message, /ghp_|BOT_TOKEN|eyJ/);
      return true;
    },
  );

  await first.release();
});

test("stale lock with dead pid is stolen on restart", async () => {
  const lockFile = await tempLockFile();
  // Pid 1 is almost never our process; pick a definitely-dead pid.
  let deadPid = 2_147_483_646;
  while (isProcessAlive(deadPid) && deadPid > 2_147_480_000) deadPid -= 1;
  assert.equal(isProcessAlive(deadPid), false);

  await writeStaleLock(lockFile, { version: 1, pid: deadPid, hostname: "gone", acquiredAt: "2020-01-01T00:00:00.000Z" });

  const handle = await acquireInstanceLock(lockFile, {
    pid: process.pid,
    hostname: "restarted",
  });
  const parsed = await readLockMeta(lockFile);
  assert.equal(parsed.pid, process.pid);
  assert.equal(parsed.hostname, "restarted");
  await handle.release();
});

test("corrupt lock file is treated as stale and replaced", async () => {
  const lockFile = await tempLockFile();
  await writeFile(lockFile, "not-json{{{", "utf8");
  const handle = await acquireInstanceLock(lockFile, { pid: process.pid, hostname: "recover" });
  const parsed = await readLockMeta(lockFile);
  assert.equal(parsed.pid, process.pid);
  await handle.release();
});

test("release is idempotent and does not unlink a foreign lock", async () => {
  const lockFile = await tempLockFile();
  const handle = await acquireInstanceLock(lockFile, { pid: process.pid, hostname: "mine" });
  await handle.release();
  await handle.release();

  // Simulate another instance taking ownership after we released.
  await writeStaleLock(lockFile, { version: 1, pid: process.pid + 1, hostname: "other", acquiredAt: new Date().toISOString() });
  // Releasing again must not steal the foreign lock (released flag is set).
  await handle.release();
  const parsed = await readLockMeta(lockFile);
  assert.equal(parsed.hostname, "other");
});

test("isProcessAlive reports the current pid", () => {
  assert.equal(isProcessAlive(process.pid), true);
  assert.equal(isProcessAlive(-1), false);
  assert.equal(isProcessAlive(0), false);
});

// Mock isProcessAlive for testing - returns true for specific "live" PIDs
const LIVE_PIDS = new Set([100001, 100002, 200001, 200002, process.pid, process.pid + 1]);

function mockIsProcessAlive(pid) {
  return LIVE_PIDS.has(pid);
}

test("stealing marker prevents race when multiple processes target same stale lock", async () => {
  const lockFile = await tempLockFile();
  // Create a stale lock (dead pid)
  let deadPid = 2_147_483_646;
  while (isProcessAlive(deadPid) && deadPid > 2_147_480_000) deadPid -= 1;
  assert.equal(isProcessAlive(deadPid), false);
  await writeStaleLock(lockFile, { version: 1, pid: deadPid, hostname: "gone", acquiredAt: "2020-01-01T00:00:00.000Z" });

  // Simulate two processes racing to steal the stale lock
  // Process A starts first and gets the stealing marker
  const handleA = await acquireInstanceLock(lockFile, { pid: 100001, hostname: "process-A", isProcessAlive: mockIsProcessAlive });
  
  // Process B tries to acquire but should fail because A holds the lock
  await assert.rejects(
    () => acquireInstanceLock(lockFile, { pid: 100002, hostname: "process-B", isProcessAlive: mockIsProcessAlive }),
    (err) => {
      assert.ok(err instanceof InstanceLockError);
      assert.match(err.message, /Already running|already running/i);
      return true;
    },
  );

  // Process A releases
  await handleA.release();
  
  // Now Process B can acquire
  const handleB = await acquireInstanceLock(lockFile, { pid: 100002, hostname: "process-B", isProcessAlive: mockIsProcessAlive });
  await handleB.release();
  assert.equal(await lockFileExists(lockFile), false);
});

test("stealing marker is cleaned up even if stealer crashes after writing lock", async () => {
  const lockFile = await tempLockFile();
  // Create a stale lock
  let deadPid = 2_147_483_646;
  while (isProcessAlive(deadPid) && deadPid > 2_147_480_000) deadPid -= 1;
  await writeStaleLock(lockFile, { version: 1, pid: deadPid, hostname: "gone", acquiredAt: "2020-01-01T00:00:00.000Z" });

  // Simulate a stealer that gets the stealing marker and writes the lock
  // but crashes before cleaning up the marker.
  // Manually create the scenario: lock file with stealer's PID + stealing marker
  await writeStaleLock(lockFile, { version: 1, pid: 12345, hostname: "crashed-stealer", acquiredAt: new Date().toISOString() });
  const markerPath = lockFile + ".stealing";
  await writeFile(markerPath, "12345\n", "utf8");

  // Next acquisition should clean up the abandoned marker and steal the lock
  const handle = await acquireInstanceLock(lockFile, { pid: process.pid, hostname: "cleaner" });
  
  // Marker should be gone
  try {
    await readFile(markerPath, "utf8");
    assert.fail("abandoned stealing marker should have been removed");
  } catch (err) {
    assert.equal(err.code, "ENOENT");
  }

  // Lock should now belong to cleaner (check before releasing)
  const parsed = await readLockMeta(lockFile);
  assert.equal(parsed.pid, process.pid);
  assert.equal(parsed.hostname, "cleaner");

  await handle.release();
});

test("two processes racing for fresh lock: exactly one wins", async () => {
  const lockFile = await tempLockFile();
  // No pre-existing lock

  // Process A tries to acquire
  const handleA = await acquireInstanceLock(lockFile, { pid: 200001, hostname: "process-A", isProcessAlive: mockIsProcessAlive });
  
  // Process B tries to acquire but should fail
  await assert.rejects(
    () => acquireInstanceLock(lockFile, { pid: 200002, hostname: "process-B", isProcessAlive: mockIsProcessAlive }),
    (err) => {
      assert.ok(err instanceof InstanceLockError);
      assert.match(err.message, /Already running|already running/i);
      return true;
    },
  );

  await handleA.release();
  assert.equal(await lockFileExists(lockFile), false);
});

test("stealing marker is cleaned up after successful takeover", async () => {
  const lockFile = await tempLockFile();
  let deadPid = 2_147_483_646;
  while (isProcessAlive(deadPid) && deadPid > 2_147_480_000) deadPid -= 1;
  await writeStaleLock(lockFile, { version: 1, pid: deadPid, hostname: "gone", acquiredAt: "2020-01-01T00:00:00.000Z" });

  const handle = await acquireInstanceLock(lockFile, { pid: process.pid, hostname: "stealer" });
  await handle.release();

  // No .stealing marker should remain
  const markerPath = lockFile + ".stealing";
  try {
    await readFile(markerPath, "utf8");
    assert.fail("stealing marker should have been removed");
  } catch (err) {
    assert.equal(err.code, "ENOENT");
  }
});

test("abandoned stealing marker is removed by next contender", async () => {
  const lockFile = await tempLockFile();
  let deadPid = 2_147_483_646;
  while (isProcessAlive(deadPid) && deadPid > 2_147_480_000) deadPid -= 1;
  await writeStaleLock(lockFile, { version: 1, pid: deadPid, hostname: "gone", acquiredAt: "2020-01-01T00:00:00.000Z" });

  // Manually create an abandoned stealing marker (pid 999999 which is dead)
  const markerPath = lockFile + ".stealing";
  await writeFile(markerPath, "999999\n", "utf8");

  const handle = await acquireInstanceLock(lockFile, { pid: process.pid, hostname: "cleaner" });
  await handle.release();

  // Marker should be gone
  try {
    await readFile(markerPath, "utf8");
    assert.fail("abandoned stealing marker should have been removed");
  } catch (err) {
    assert.equal(err.code, "ENOENT");
  }
});