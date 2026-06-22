import { spawn } from "node:child_process";
import { createReadStream, createWriteStream } from "node:fs";
import type { ProcessOptions, ProcessResult, ProcessRunner } from "./types.js";

export class SpawnProcessRunner implements ProcessRunner {
  run(command: string, args: readonly string[], options: ProcessOptions = {}): Promise<ProcessResult> {
    return new Promise((resolve, reject) => {
      const child = spawn(command, [...args], {
        cwd: options.cwd,
        env: { ...process.env, ...options.env },
        stdio: ["pipe", "pipe", "pipe"]
      });
      let stdout = "";
      let stderr = "";
      child.stdout.setEncoding("utf8");
      child.stderr.setEncoding("utf8");
      child.stdout.on("data", (chunk: string) => {
        stdout += chunk;
      });
      child.stderr.on("data", (chunk: string) => {
        stderr += chunk;
      });
      if (options.stdinFile) {
        createReadStream(options.stdinFile).pipe(child.stdin);
      } else {
        child.stdin.end();
      }
      if (options.stdoutFile) {
        child.stdout.pipe(createWriteStream(options.stdoutFile));
      }
      child.on("error", reject);
      child.on("close", (exitCode) => resolve({ exitCode: exitCode ?? 1, stdout, stderr }));
    });
  }
}
