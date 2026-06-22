import type { CompressionKind, ProcessRunner } from "./types.js";
import { compressionExtension } from "./backup-name.js";

export function compressionCommand(kind: CompressionKind, input: string, output: string): { command: string; args: string[] } | undefined {
  if (kind === "zstd") {
    return { command: "zstd", args: ["-q", "-f", input, "-o", output] };
  }
  if (kind === "gzip") {
    return { command: "gzip", args: ["-c", input] };
  }
  return undefined;
}

export async function compressFile(kind: CompressionKind, runner: ProcessRunner, input: string): Promise<string> {
  const output = `${input}${compressionExtension(kind)}`;
  const command = compressionCommand(kind, input, output);
  if (!command) {
    return input;
  }
  const result = await runner.run(command.command, command.args, kind === "gzip" ? { stdoutFile: output } : undefined);
  if (result.exitCode !== 0) {
    throw new Error(`Compression failed: ${result.stderr}`);
  }
  return output;
}

export function decompressionCommand(file: string, output: string): { command: string; args: string[] } | undefined {
  if (file.endsWith(".zst")) {
    return { command: "zstd", args: ["-q", "-d", "-f", file, "-o", output] };
  }
  if (file.endsWith(".gz")) {
    return { command: "gzip", args: ["-d", "-c", file] };
  }
  return undefined;
}

export async function decompressFile(runner: ProcessRunner, file: string, output: string): Promise<string> {
  const command = decompressionCommand(file, output);
  if (!command) {
    return file;
  }
  const result = await runner.run(command.command, command.args, file.endsWith(".gz") ? { stdoutFile: output } : undefined);
  if (result.exitCode !== 0) {
    throw new Error(`Decompression failed: ${result.stderr}`);
  }
  return output;
}
