#!/usr/bin/env node
import { createProgram, promptsProvider, systemClock } from "./commands.js";
import { jsonLogger } from "./logger.js";
import { NodeFileSystem } from "./node-fs.js";
import { SpawnProcessRunner } from "./process-runner.js";

const runtime = {
  fs: new NodeFileSystem(),
  runner: new SpawnProcessRunner(),
  logger: jsonLogger,
  prompt: promptsProvider,
  clock: systemClock,
  isRoot: typeof process.getuid === "function" && process.getuid() === 0,
  home: process.env.HOME ?? process.cwd(),
  execPath: process.argv[1] ?? "db-backup",
  setExitCode: (code: number) => {
    process.exitCode = code;
  }
};

await createProgram(runtime).parseAsync(process.argv);
