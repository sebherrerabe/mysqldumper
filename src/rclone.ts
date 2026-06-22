import type { ProcessRunner } from "./types.js";

export async function uploadWithRclone(runner: ProcessRunner, source: string, target: string): Promise<void> {
  const result = await runner.run("rclone", ["copy", source, target]);
  if (result.exitCode !== 0) {
    throw new Error(`rclone upload failed: ${result.stderr}`);
  }
}

export async function checkRcloneTarget(runner: ProcessRunner, target: string): Promise<void> {
  const result = await runner.run("rclone", ["lsf", target]);
  if (result.exitCode !== 0) {
    throw new Error(`rclone target not reachable: ${result.stderr}`);
  }
}
