import assert from "node:assert/strict";
import fsp from "node:fs/promises";
import path from "node:path";
import test from "node:test";

import { MessageIndex } from "../dist/notifications/message-index.js";
import { createPoller, writeBackupMetadata } from "../dist/poller.js";
import { writeFileDurable } from "../dist/utils/durable-write.js";
import { withTempDataDir } from "./helpers/temp-data.mjs";

/**
 * Durability of write-then-rename state writers.
 *
 * Power loss cannot be simulated in a unit test, so these tests assert the
 * fsync *protocol* instead: the temp file is fsynced before the rename and the
 * directory is fsynced after it.
 *
 * Unit tests drive the helper through injected fs ops that record call order.
 * Call-site tests use the real filesystem and wrap `FileHandle.prototype.sync`
 * (the one place every `fsync` goes through) to record, for each sync, whether
 * it hit a directory and what the target file held at that moment.
 */

// ── Unit: helper call order ─────────────────────────────────────────────────

/** Real fs wrapped to record every call into `log`. `faults` maps call name -> error. */
function recordingFs(log, faults = {}) {
  const maybeFail = (name) => {
    if (faults[name]) throw faults[name];
  };
  return {
    async open(filePath, flags) {
      log.push(`open:${path.basename(filePath)}:${flags}`);
      const handle = await fsp.open(filePath, flags);
      return {
        writeFile: (data, enc) => {
          log.push("write");
          return handle.writeFile(data, enc);
        },
        sync: async () => {
          log.push(flags === "r" ? "fsync:dir" : "fsync:file");
          maybeFail(flags === "r" ? "syncDir" : "syncFile");
          await handle.sync();
        },
        close: () => {
          log.push(`close:${flags}`);
          return handle.close();
        },
      };
    },
    async rename(from, to) {
      log.push("rename");
      maybeFail("rename");
      await fsp.rename(from, to);
    },
    async unlink(filePath) {
      log.push(`unlink:${path.basename(filePath)}`);
      await fsp.unlink(filePath);
    },
  };
}

function codeError(code) {
  return Object.assign(new Error(`${code} injected`), { code });
}

test("writeFileDurable: fsyncs the temp file before rename and the directory after", async () => {
  await withTempDataDir(async (dir) => {
    const file = dir.file("state.json");
    const log = [];
    await writeFileDurable(file, `${file}.tmp`, "new\n", recordingFs(log));

    assert.deepEqual(log, [
      "open:state.json.tmp:w",
      "write",
      "fsync:file",
      "close:w",
      "rename",
      `open:${path.basename(dir.root)}:r`,
      "fsync:dir",
      "close:r",
    ]);
    assert.equal(await fsp.readFile(file, "utf8"), "new\n");
    await assert.rejects(fsp.stat(`${file}.tmp`), { code: "ENOENT" });
  });
});

test("writeFileDurable: failed temp fsync keeps the old file, skips rename, removes the temp file", async () => {
  await withTempDataDir(async (dir) => {
    const file = dir.file("state.json");
    await fsp.writeFile(file, "old\n", "utf8");
    const log = [];

    await assert.rejects(
      writeFileDurable(
        file,
        `${file}.tmp`,
        "new\n",
        recordingFs(log, { syncFile: codeError("EIO") }),
      ),
      { code: "EIO" },
    );

    assert.ok(!log.includes("rename"), "must not rename a temp file that failed to fsync");
    assert.ok(!log.includes("fsync:dir"));
    assert.equal(await fsp.readFile(file, "utf8"), "old\n");
    await assert.rejects(fsp.stat(`${file}.tmp`), { code: "ENOENT" });
  });
});

test("writeFileDurable: unsupported directory fsync (Windows/FUSE codes) does not fail the write", async () => {
  for (const code of ["EISDIR", "EPERM", "EINVAL", "ENOTSUP"]) {
    await withTempDataDir(async (dir) => {
      const file = dir.file("state.json");
      // Unsupported at syncing the directory...
      await writeFileDurable(
        file,
        `${file}.tmp`,
        `via-sync-${code}\n`,
        recordingFs([], { syncDir: codeError(code) }),
      );
      assert.equal(await fsp.readFile(file, "utf8"), `via-sync-${code}\n`);
      // ...or already at opening it (what Windows does).
      const unsupportedOpen = {
        ...recordingFs([]),
        async open(p, flags) {
          if (flags === "r") throw codeError(code);
          return fsp.open(p, flags);
        },
      };
      await writeFileDurable(file, `${file}.tmp`, `via-open-${code}\n`, unsupportedOpen);
      assert.equal(await fsp.readFile(file, "utf8"), `via-open-${code}\n`);
    });
  }
});

test("writeFileDurable: a real directory fsync error (EIO) is reported, not swallowed", async () => {
  await withTempDataDir(async (dir) => {
    const file = dir.file("state.json");
    await assert.rejects(
      writeFileDurable(file, `${file}.tmp`, "new\n", recordingFs([], { syncDir: codeError("EIO") })),
      { code: "EIO" },
    );
  });
});

// ── Call sites: real fs, observed through FileHandle.prototype.sync ─────────

/**
 * Wraps FileHandle.prototype.sync. For every sync records whether the handle
 * is a directory and what each watched file contained at that instant.
 */
async function observeSyncs(watched, body) {
  const probe = await fsp.open(process.execPath, "r");
  const proto = Object.getPrototypeOf(probe);
  await probe.close();
  const original = proto.sync;
  const events = [];
  proto.sync = async function patched(...args) {
    const stats = await this.stat();
    const snapshot = {};
    for (const file of watched) {
      snapshot[file] = await fsp.readFile(file, "utf8").catch(() => null);
    }
    events.push({ directory: stats.isDirectory(), snapshot });
    return original.apply(this, args);
  };
  try {
    await body();
  } finally {
    proto.sync = original;
  }
  return events;
}

/** Asserts the protocol for `file`: file fsync before it holds `next`, dir fsync once it does. */
function assertDurableProtocol(events, file, previous, next) {
  const fileSyncs = events.filter((e) => !e.directory && e.snapshot[file] === previous);
  const dirSyncs = events.filter((e) => e.directory && e.snapshot[file] === next);
  assert.ok(
    fileSyncs.length >= 1,
    `${path.basename(file)}: expected a temp-file fsync before the rename (target still old)`,
  );
  assert.ok(
    dirSyncs.length >= 1,
    `${path.basename(file)}: expected a directory fsync after the rename (target already new)`,
  );
}

test("MessageIndex.persist fsyncs the temp file before and the directory after the rename", async () => {
  await withTempDataDir(async (dir) => {
    const file = dir.file("message-index.json");
    const index = new MessageIndex({ filePath: file });
    await index.record(12345, "market:1", 77); // persists once on its own
    await fsp.writeFile(file, "old\n", "utf8"); // known prior content to observe against

    const events = await observeSyncs([file], () => index.persist());

    const written = await fsp.readFile(file, "utf8");
    assert.notEqual(written, "old\n");
    assert.equal(JSON.parse(written).entries.length, 1);
    assertDurableProtocol(events, file, "old\n", written);
  });
});

test("writeBackupMetadata fsyncs the temp file before and the directory after the rename", async () => {
  await withTempDataDir(async (dir) => {
    const cursorFile = dir.file("cursor.json");
    const metaFile = `${cursorFile}.backup-meta.json`;
    await fsp.writeFile(metaFile, "old\n", "utf8");

    const events = await observeSyncs([metaFile], () =>
      writeBackupMetadata(cursorFile, {
        version: 1,
        recoveryGeneration: 1,
        updatedAt: "2026-01-01T00:00:00.000Z",
        targets: {},
      }),
    );

    const written = await fsp.readFile(metaFile, "utf8");
    assertDurableProtocol(events, metaFile, "old\n", written);
  });
});

test("poller cursor and counters saves are durable end to end", async () => {
  await withTempDataDir(async (dir) => {
    const cursorFile = dir.file("cursor.json");
    const countersFile = dir.file("counters.json");
    await fsp.writeFile(
      cursorFile,
      JSON.stringify({ version: 1, updatedAt: "2026-01-01T00:00:00.000Z", targets: {} }),
      "utf8",
    );
    await fsp.writeFile(countersFile, "old\n", "utf8");
    const oldCursor = await fsp.readFile(cursorFile, "utf8");

    const poller = createPoller({
      config: {
        marketContractId: `C${"A".repeat(55)}`,
        squadContractId: `C${"B".repeat(55)}`,
        rpcUrl: "https://example.invalid/rpc",
        horizonUrl: "https://example.invalid/horizon",
        networkPassphrase: "Test SDF Network ; September 2015",
        botToken: "000000000:SECRET-TOKEN-DO-NOT-LEAK",
        chatIds: ["-1001234567890"],
        pollIntervalMs: 5_000,
        startLookbackLedgers: 60,
        maxNotificationsPerCycle: 20,
        cursorFile,
        countersFile,
      },
      server: {
        getHealth: async () => ({ status: "ok", latestLedger: 4226733, oldestLedger: 4105773 }),
        getEvents: async () => ({
          events: [],
          cursor: null,
          latestLedger: 4226733,
          oldestLedger: 4105773,
        }),
      },
      send: async () => undefined,
    });

    const events = await observeSyncs([cursorFile, countersFile], () => poller.runCycle());

    const newCursor = await fsp.readFile(cursorFile, "utf8");
    const newCounters = await fsp.readFile(countersFile, "utf8");
    assert.notEqual(newCursor, oldCursor, "cycle must have rewritten the cursor file");
    assert.notEqual(newCounters, "old\n", "cycle must have rewritten the counters file");
    assertDurableProtocol(events, cursorFile, oldCursor, newCursor);
    assertDurableProtocol(events, countersFile, "old\n", newCounters);
  });
});
