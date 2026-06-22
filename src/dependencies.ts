import type { AppConfig, ProcessRunner } from "./types.js";

export interface DependencyCheck {
  name: string;
  ok: boolean;
  detail: string;
}

async function commandAvailable(runner: ProcessRunner, command: string, args: readonly string[] = ["--version"]): Promise<DependencyCheck> {
  const result = await runner.run(command, args);
  return { name: command, ok: result.exitCode === 0, detail: result.stdout || result.stderr };
}

export async function checkDependencies(config: AppConfig | undefined, runner: ProcessRunner, nodeVersion = process.version): Promise<DependencyCheck[]> {
  const checks: DependencyCheck[] = [{ name: "node", ok: Number(nodeVersion.replace(/^v/, "").split(".")[0]) >= 20, detail: nodeVersion }];
  checks.push(await commandAvailable(runner, "mysqldump"));
  checks.push(await commandAvailable(runner, "mysql"));
  if (config?.backup.compression === "zstd") {
    checks.push(await commandAvailable(runner, "zstd"));
  }
  if (config?.backup.compression === "gzip") {
    checks.push(await commandAvailable(runner, "gzip"));
  }
  if (config?.remote.enabled) {
    checks.push(await commandAvailable(runner, "rclone"));
  }
  return checks;
}
