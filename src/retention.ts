import type { FileInfo } from "./types.js";

export function backupsToPrune(files: readonly FileInfo[], now: Date, retentionDays: number): FileInfo[] {
  const cutoff = now.getTime() - retentionDays * 24 * 60 * 60 * 1000;
  return files.filter((file) => file.isFile && file.mtimeMs < cutoff);
}
