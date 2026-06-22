import type { Logger } from "./types.js";

function write(level: "info" | "warn" | "error", message: string, meta?: Readonly<Record<string, unknown>>): void {
  const line = JSON.stringify({ level, time: new Date().toISOString(), message, ...meta });
  const stream = level === "error" ? process.stderr : process.stdout;
  stream.write(`${line}\n`);
}

export const jsonLogger: Logger = {
  info: (message, meta) => write("info", message, meta),
  warn: (message, meta) => write("warn", message, meta),
  error: (message, meta) => write("error", message, meta)
};
