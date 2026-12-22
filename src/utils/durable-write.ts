/**
 * Durable write-then-rename for state files (cursor, counters, backup
 * metadata, message index).
 *
 * A plain `writeFile(tmp)` + `rename(tmp, file)` is atomic against a process
 * crash, but not against power loss: the kernel may persist the rename before
 * the temp file's data, leaving a zero-length or truncated state file after
 * reboot. This helper closes that gap with the standard sequence:
 *
 *   1. write the temp file and `fsync` it (data is on stable storage)
 *   2. `rename(tmp, file)`                (atomic replace)
 *   3. `fsync` the parent directory        (the rename itself is durable)
 *
 * Platform caveats
 * - Directory fsync is POSIX behaviour. On Windows, opening a directory fails
 *   (`EISDIR`/`EPERM`); some network and FUSE filesystems answer `EINVAL` or
 *   `ENOTSUP`. Those codes are treated as "unsupported" and ignored: the file
 *   fsync in step 1 still protects the file contents, only the rename's
 *   durability is best-effort there. Any other directory-fsync error (for
 *   example `EIO`) is thrown, because it means the rename may not be durable.
 * - On macOS, `fsync` flushes to the drive but not necessarily through the
 *   drive's write cache (that needs `fcntl(F_FULLFSYNC)`, which Node does not
 *   expose). This matches what Node's own `fsync` guarantees on that platform.
 * - Some filesystems and storage layers (virtualised disks, `eatmydata`,
 *   volumes mounted `nobarrier`) acknowledge fsync without honouring it. This
 *   helper cannot detect that.
 * - If the process dies between steps, the previous file is intact and a stale
 *   temp file may remain; it is overwritten by the next write.
 */

import { open, rename, unlink } from "node:fs/promises";
import path from "node:path";

/** Error codes meaning "directory fsync is not supported here". */
const DIR_FSYNC_UNSUPPORTED = new Set([
  "EISDIR",
  "EPERM",
  "EACCES",
  "EINVAL",
  "ENOTSUP",
  "EOPNOTSUPP",
]);

export interface DurableFileHandle {
  writeFile(data: string, encoding: "utf8"): Promise<void>;
  sync(): Promise<void>;
  close(): Promise<void>;
}

/** The filesystem calls the helper uses; injectable so tests can record order. */
export interface DurableFsOps {
  open(filePath: string, flags: "w" | "r"): Promise<DurableFileHandle>;
  rename(from: string, to: string): Promise<void>;
  unlink(filePath: string): Promise<void>;
}

const realFs: DurableFsOps = {
  open: (filePath, flags) => open(filePath, flags),
  rename,
  unlink,
};

function errorCode(err: unknown): string | undefined {
  return typeof err === "object" && err !== null && "code" in err
    ? String((err as { code: unknown }).code)
    : undefined;
}

async function fsyncDirectory(fs: DurableFsOps, dir: string): Promise<void> {
  let handle: DurableFileHandle;
  try {
    handle = await fs.open(dir, "r");
  } catch (err) {
    const code = errorCode(err);
    if (code && DIR_FSYNC_UNSUPPORTED.has(code)) return;
    throw err;
  }
  try {
    await handle.sync();
  } catch (err) {
    const code = errorCode(err);
    if (!(code && DIR_FSYNC_UNSUPPORTED.has(code))) throw err;
  } finally {
    await handle.close().catch(() => {});
  }
}

/**
 * Write `data` to `tmpPath`, fsync it, rename it over `filePath`, then fsync
 * the directory containing `filePath`. `tmpPath` must be in the same directory
 * as `filePath`. The caller owns directory creation and the temp-file name.
 *
 * `hooks.afterWrite` runs after the temp file is synced and before the rename.
 *
 * If writing or fsyncing the temp file fails, the temp file is removed
 * (best-effort) and `filePath` is left untouched.
 */
export async function writeFileDurable(
  filePath: string,
  tmpPath: string,
  data: string,
  fs: DurableFsOps = realFs,
  hooks: { afterWrite?: () => unknown } = {},
): Promise<void> {
  try {
    const handle = await fs.open(tmpPath, "w");
    try {
      await handle.writeFile(data, "utf8");
      await handle.sync();
    } finally {
      await handle.close().catch(() => {});
    }
    await hooks.afterWrite?.();
    await fs.rename(tmpPath, filePath);
  } catch (err) {
    await fs.unlink(tmpPath).catch(() => {});
    throw err;
  }
  await fsyncDirectory(fs, path.dirname(filePath));
}
