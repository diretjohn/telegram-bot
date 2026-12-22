/**
 * JSON replacer for `JSON.stringify` that keeps `bigint` values pipeable to
 * `jq` (which has no bigint type): bigint becomes a decimal string, never a
 * lossy Number. Every other value passes through unchanged.
 */
export function scanJsonReplacer(_key: string, value: unknown): unknown {
  return typeof value === "bigint" ? value.toString() : value;
}
