import { readdir, rename, unlink, writeFile } from "node:fs/promises";
import path from "node:path";

export interface StateWriteOps {
  writeFile?: (filePath: string, data: string, encoding: BufferEncoding) => Promise<void>;
  rename?: (oldPath: string, newPath: string) => Promise<void>;
  unlink?: (filePath: string) => Promise<void>;
}

/**
 * Write `contents` to a temp sibling and atomically rename it into place.
 * Remove the temp file if either step fails so a failed save leaves no orphan.
 */
export async function writeStateFileAtomic(
  filePath: string,
  contents: string,
  options: { tmpPath?: string; fs?: StateWriteOps; afterWrite?: () => unknown } = {},
): Promise<void> {
  const write = options.fs?.writeFile ?? writeFile;
  const renameFile = options.fs?.rename ?? rename;
  const remove = options.fs?.unlink ?? unlink;
  const tmpPath = options.tmpPath ?? `${filePath}.tmp`;
  try {
    await write(tmpPath, contents, "utf8");
    await options.afterWrite?.();
    await renameFile(tmpPath, filePath);
  } catch (err) {
    await remove(tmpPath).catch(() => undefined);
    throw err;
  }
}

/** True when `entry` is a temp sibling of the state file named `baseName`. */
export function isTempSiblingOf(baseName: string, entry: string): boolean {
  if (!entry.startsWith(`${baseName}.`)) return false;
  const rest = entry.slice(baseName.length + 1);
  return rest === "tmp" || rest.startsWith("tmp-") || rest.startsWith("tmp.") || rest.endsWith(".tmp");
}

/**
 * Find leftover temp siblings for the given state files, without deleting
 * anything. Unrelated files in the same directory are ignored.
 */
export async function findLeftoverTempFiles(
  stateFiles: ReadonlyArray<string | undefined>,
): Promise<string[]> {
  const byDir = new Map<string, Set<string>>();
  for (const filePath of stateFiles) {
    if (!filePath) continue;
    const dir = path.dirname(filePath);
    const bases = byDir.get(dir) ?? new Set<string>();
    bases.add(path.basename(filePath));
    byDir.set(dir, bases);
  }
  const found: string[] = [];
  for (const [dir, bases] of byDir) {
    let entries: string[];
    try {
      entries = await readdir(dir);
    } catch {
      continue;
    }
    for (const entry of entries) {
      if ([...bases].some((base) => isTempSiblingOf(base, entry))) {
        found.push(path.join(dir, entry));
      }
    }
  }
  return found.sort();
}

/**
 * Log a warning naming leftover temp state files found at startup. Files are
 * left in place so operators can inspect them.
 */
export async function reportLeftoverTempFiles(
  stateFiles: ReadonlyArray<string | undefined>,
  warn: (message: string, fields?: Record<string, unknown>) => void,
): Promise<string[]> {
  const leftoverTemps = await findLeftoverTempFiles(stateFiles);
  if (leftoverTemps.length > 0) {
    warn(
      `[poller] found ${leftoverTemps.length} leftover temp state file(s) at startup (left in place): ` +
        leftoverTemps.join(", "),
      { action: "leftover_temp_files", files: leftoverTemps },
    );
  }
  return leftoverTemps;
}
