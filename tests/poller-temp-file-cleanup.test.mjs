import assert from "node:assert/strict";
import { access, readFile, readdir, writeFile } from "node:fs/promises";
import test from "node:test";

import { createFollowStore } from "../dist/subscriptions/store.js";
import {
  reportLeftoverTempFiles,
  writeStateFileAtomic,
} from "../dist/utils/stateFile.js";
import { withTempDataDir } from "./helpers/temp-data.mjs";

async function exists(filePath) {
  try {
    await access(filePath);
    return true;
  } catch {
    return false;
  }
}

test("atomic state write removes the temp sibling when write fails", async () => {
  await withTempDataDir(async (dir) => {
    const target = dir.file("state.json");
    await writeFile(target, "previous\n", "utf8");

    await assert.rejects(
      () =>
        writeStateFileAtomic(target, "next\n", {
          fs: {
            writeFile: async (filePath, data) => {
              await writeFile(filePath, data, "utf8");
              throw new Error("EIO: simulated write failure");
            },
          },
        }),
      /EIO: simulated write failure/,
    );

    assert.equal(await readFile(target, "utf8"), "previous\n");
    assert.equal(await exists(`${target}.tmp`), false, "failed write must leave no .tmp sibling");
  }, "mimir-temp-write-");
});

test("atomic state write removes the temp sibling when rename fails", async () => {
  await withTempDataDir(async (dir) => {
    const target = dir.file("state.json");
    await writeFile(target, "previous\n", "utf8");

    await assert.rejects(
      () =>
        writeStateFileAtomic(target, "next\n", {
          fs: {
            rename: async (from, to) => {
              assert.equal(from, `${target}.tmp`);
              assert.equal(to, target);
              throw new Error("EIO: simulated rename failure");
            },
          },
        }),
      /EIO: simulated rename failure/,
    );

    assert.equal(await readFile(target, "utf8"), "previous\n");
    assert.equal(await exists(`${target}.tmp`), false, "failed rename must leave no .tmp sibling");
  }, "mimir-temp-rename-");
});

test("follow store write removes its temp sibling when rename fails", async () => {
  await withTempDataDir(async (dir) => {
    const filePath = dir.file("follows.json");
    const store = createFollowStore({
      filePath,
      fs: {
        renameSync: (from, to) => {
          throw new Error(`EIO: simulated rename failure ${String(from)} -> ${String(to)}`);
        },
      },
    });

    await assert.rejects(
      () => store.follow("chat:1", "market:abc"),
      /EIO: simulated rename failure/,
    );
    assert.deepEqual(await readdir(dir.root), [], "failed store write must leave no .tmp sibling");
  }, "mimir-follow-temp-");
});

test("startup reporting warns about leftover temp files without deleting them or unrelated files", async () => {
  await withTempDataDir(async (dir) => {
    const cursorFile = dir.file("cursor.json");
    const countersFile = dir.file("counters.json");
    const leftoverCursorTmp = `${cursorFile}.tmp`;
    const leftoverMetaTmp = `${cursorFile}.backup-meta.json.tmp-123-abcd`;
    const unrelatedTmp = dir.file("unrelated.tmp");
    const unrelatedFile = dir.file("notes.txt");
    await writeFile(leftoverCursorTmp, "leftover", "utf8");
    await writeFile(leftoverMetaTmp, "leftover-meta", "utf8");
    await writeFile(unrelatedTmp, "keep-tmp", "utf8");
    await writeFile(unrelatedFile, "keep-me", "utf8");

    const warnings = [];
    const reported = await reportLeftoverTempFiles(
      [cursorFile, countersFile, `${cursorFile}.backup-meta.json`],
      (message, fields) => warnings.push({ message, fields }),
    );

    assert.deepEqual([...reported].sort(), [leftoverCursorTmp, leftoverMetaTmp].sort());
    assert.equal(warnings.length, 1);
    const message = warnings[0].message;
    assert.match(message, /leftover temp/i);
    assert.ok(message.includes(leftoverCursorTmp), "warning must name the leftover cursor temp file");
    assert.ok(message.includes(leftoverMetaTmp), "warning must name the leftover metadata temp file");
    assert.equal(message.includes(unrelatedTmp), false, "unrelated files must not be reported");

    assert.equal(await exists(leftoverCursorTmp), true, "leftover temp file must not be deleted");
    assert.equal(await exists(leftoverMetaTmp), true, "leftover temp file must not be deleted");
    assert.equal(await readFile(unrelatedTmp, "utf8"), "keep-tmp");
    assert.equal(await readFile(unrelatedFile, "utf8"), "keep-me");
  }, "mimir-temp-startup-");
});
