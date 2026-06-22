import type { CompressionKind } from "./types.js";

export function timestampForFile(date: Date): string {
  const pad = (value: number): string => value.toString().padStart(2, "0");
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}_${pad(date.getHours())}-${pad(date.getMinutes())}-${pad(date.getSeconds())}`;
}

export function compressionExtension(kind: CompressionKind): string {
  if (kind === "zstd") {
    return ".zst";
  }
  if (kind === "gzip") {
    return ".gz";
  }
  return "";
}

export function backupFileName(database: string, date: Date, compression: CompressionKind): string {
  return `${database}_${timestampForFile(date)}.sql${compressionExtension(compression)}`;
}
