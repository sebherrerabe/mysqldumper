import { Command } from "commander";
import prompts from "prompts";
import { backupFileName } from "./backup-name.js";
import { compressFile, decompressFile } from "./compression.js";
import { checkDependencies } from "./dependencies.js";
import { configPaths, loadConfig, loadSecrets, parseDatabaseList, saveConfig, saveSecrets } from "./config.js";
import { CliError, messageOf } from "./errors.js";
import { pingHealthcheck } from "./healthcheck.js";
import { dumpDatabase, listDatabases, runMysqlRestoreTest, tempRestoreDatabaseName, testConnection } from "./mysql.js";
import { backupsToPrune } from "./retention.js";
import { checkRcloneTarget, uploadWithRclone } from "./rclone.js";
import { systemdService, systemdTimer, validateDailyTime } from "./systemd.js";
import type { AppConfig, Clock, CommandResult, FileInfo, FileSystem, Logger, ProcessRunner, PromptProvider, Secrets } from "./types.js";

export interface Runtime {
  fs: FileSystem;
  runner: ProcessRunner;
  logger: Logger;
  prompt: PromptProvider;
  clock: Clock;
  isRoot: boolean;
  home: string;
  execPath: string;
  fetcher?: typeof fetch;
  setExitCode(code: number): void;
}

export const systemClock: Clock = { now: () => new Date() };

export const promptsProvider: PromptProvider = {
  ask: (questions) => prompts([...questions]) as Promise<Record<string, unknown>>
};

function paths(runtime: Runtime): { configPath: string; secretsPath: string } {
  return configPaths(runtime.isRoot, runtime.home);
}

function requireString(value: unknown, name: string): string {
  if (typeof value !== "string" || value.length === 0) {
    throw new CliError(`${name} is required`);
  }
  return value;
}

function requireNumber(value: unknown, name: string): number {
  if (typeof value !== "number" || !Number.isFinite(value)) {
    throw new CliError(`${name} must be a number`);
  }
  return value;
}

function requireBoolean(value: unknown, name: string): boolean {
  if (typeof value !== "boolean") {
    throw new CliError(`${name} must be yes or no`);
  }
  return value;
}

export async function initCommand(runtime: Runtime): Promise<CommandResult> {
  const answers = await runtime.prompt.ask([
    { name: "host", message: "Database host", type: "text", initial: "127.0.0.1" },
    { name: "port", message: "Database port", type: "number", initial: 3306 },
    { name: "user", message: "Database user", type: "text" },
    { name: "password", message: "Database password", type: "password" },
    { name: "databases", message: "Database names, comma-separated, or all", type: "text", initial: "all" },
    { name: "directory", message: "Local backup directory", type: "text", initial: `${runtime.home}/db-backups` },
    { name: "compression", message: "Compression", type: "select", choices: [{ title: "zstd", value: "zstd" }, { title: "gzip", value: "gzip" }, { title: "none", value: "none" }] },
    { name: "remoteEnabled", message: "Enable remote upload?", type: "confirm", initial: false },
    { name: "remoteTarget", message: "rclone remote target", type: "text" },
    { name: "restoreEnabled", message: "Enable restore sanity test?", type: "confirm", initial: true },
    { name: "retentionDays", message: "Local retention days", type: "number", initial: 14 },
    { name: "healthcheckUrl", message: "Healthcheck URL optional", type: "text" }
  ]);
  const remoteEnabled = requireBoolean(answers.remoteEnabled, "remote upload");
  const healthcheckUrl = typeof answers.healthcheckUrl === "string" && answers.healthcheckUrl.length > 0 ? answers.healthcheckUrl : undefined;
  const config: AppConfig = {
    database: {
      type: "mysql",
      host: requireString(answers.host, "database host"),
      port: requireNumber(answers.port, "database port"),
      user: requireString(answers.user, "database user"),
      databases: parseDatabaseList(requireString(answers.databases, "database names"))
    },
    backup: {
      directory: requireString(answers.directory, "backup directory"),
      compression: requireString(answers.compression, "compression") as AppConfig["backup"]["compression"],
      retentionLocalDays: requireNumber(answers.retentionDays, "retention days")
    },
    remote: remoteEnabled ? { enabled: true, target: requireString(answers.remoteTarget, "rclone remote target") } : { enabled: false },
    restoreTest: { enabled: requireBoolean(answers.restoreEnabled, "restore test"), sqlChecks: [] },
    ...(healthcheckUrl ? { healthcheckUrl } : {})
  };
  const secret: Secrets = { mysqlPassword: requireString(answers.password, "database password") };
  const currentPaths = paths(runtime);
  await saveConfig(runtime.fs, currentPaths.configPath, config);
  await saveSecrets(runtime.fs, currentPaths.secretsPath, secret);
  runtime.logger.info("configuration written", currentPaths);
  return { exitCode: 0 };
}

async function load(runtime: Runtime): Promise<{ config: AppConfig; secrets: Secrets; configPath: string; secretsPath: string }> {
  const currentPaths = paths(runtime);
  return { config: await loadConfig(runtime.fs, currentPaths.configPath), secrets: await loadSecrets(runtime.fs, currentPaths.secretsPath), ...currentPaths };
}

export async function doctorCommand(runtime: Runtime): Promise<CommandResult> {
  const currentPaths = paths(runtime);
  const configExists = await runtime.fs.exists(currentPaths.configPath);
  const secretsExists = await runtime.fs.exists(currentPaths.secretsPath);
  const config = configExists ? await loadConfig(runtime.fs, currentPaths.configPath) : undefined;
  const dependencies = await checkDependencies(config, runtime.runner);
  const checks = [
    ...dependencies,
    { name: "config", ok: configExists, detail: currentPaths.configPath },
    { name: "secrets", ok: secretsExists, detail: currentPaths.secretsPath }
  ];
  if (config) {
    checks.push({ name: "backup-directory", ok: await runtime.fs.isWritableDir(config.backup.directory), detail: config.backup.directory });
  }
  if (config && secretsExists) {
    const secrets = await loadSecrets(runtime.fs, currentPaths.secretsPath);
    try {
      await testConnection(config, secrets, runtime.runner);
      checks.push({ name: "database-connection", ok: true, detail: "ok" });
    } catch (error) {
      checks.push({ name: "database-connection", ok: false, detail: messageOf(error) });
    }
    if (config.remote.enabled && config.remote.target) {
      try {
        await checkRcloneTarget(runtime.runner, config.remote.target);
        checks.push({ name: "rclone-target", ok: true, detail: config.remote.target });
      } catch (error) {
        checks.push({ name: "rclone-target", ok: false, detail: messageOf(error) });
      }
    }
  }
  for (const check of checks) {
    runtime.logger[check.ok ? "info" : "error"]("doctor check", { ...check });
  }
  return { exitCode: checks.every((check) => check.ok) ? 0 : 1 };
}

async function configuredDatabases(config: AppConfig, secrets: Secrets, runner: ProcessRunner): Promise<string[]> {
  return config.database.databases === "all" ? listDatabases(config, secrets, runner) : config.database.databases;
}

export async function backupCommand(runtime: Runtime): Promise<CommandResult> {
  const started = runtime.clock.now();
  let workDir: string | undefined;
  try {
    const { config, secrets } = await load(runtime);
    workDir = `${config.backup.directory}/.work-${started.getTime()}`;
    await runtime.fs.ensureDir(workDir);
    const databases = await configuredDatabases(config, secrets, runtime.runner);
    const completed: string[] = [];
    for (const database of databases) {
      const sqlFile = `${workDir}/${database}_${started.getTime()}.sql`;
      await dumpDatabase(config, secrets, runtime.runner, database, sqlFile);
      const artifact = await compressFile(config.backup.compression, runtime.runner, sqlFile);
      if (config.restoreTest.enabled) {
        const restoreSql = `${workDir}/${database}_restore.sql`;
        const decompressed = await decompressFile(runtime.runner, artifact, restoreSql);
        await runMysqlRestoreTest(config, secrets, runtime.runner, runtime.fs, decompressed, tempRestoreDatabaseName("backup_restore_test_", runtime.clock.now()));
      }
      const finalPath = `${config.backup.directory}/${backupFileName(database, started, config.backup.compression)}`;
      await runtime.fs.rename(artifact, finalPath);
      completed.push(finalPath);
    }
    const { config: finalConfig } = await load(runtime);
    if (finalConfig.remote.enabled && finalConfig.remote.target) {
      for (const file of completed) {
        await uploadWithRclone(runtime.runner, file, finalConfig.remote.target);
      }
    }
    const old = backupsToPrune(await runtime.fs.list(finalConfig.backup.directory), runtime.clock.now(), finalConfig.backup.retentionLocalDays);
    for (const file of old) {
      await runtime.fs.remove(file.path);
    }
    await runtime.fs.remove(workDir);
    await pingHealthcheck(finalConfig.healthcheckUrl, "success", runtime.fetcher);
    runtime.logger.info("backup complete", { files: completed.length });
    return { exitCode: 0 };
  } catch (error) {
    const loaded = await tryLoadConfig(runtime);
    if (workDir) {
      await runtime.fs.remove(workDir);
    }
    await pingHealthcheck(loaded?.healthcheckUrl, "failure", runtime.fetcher);
    runtime.logger.error("backup failed", { error: messageOf(error) });
    return { exitCode: error instanceof CliError ? error.exitCode : 1 };
  }
}

async function tryLoadConfig(runtime: Runtime): Promise<AppConfig | undefined> {
  try {
    return (await load(runtime)).config;
  } catch {
    return undefined;
  }
}

export async function testRestoreCommand(runtime: Runtime, backupFile?: string): Promise<CommandResult> {
  try {
    const { config, secrets } = await load(runtime);
    const file = backupFile ?? latestBackup(await runtime.fs.list(config.backup.directory));
    const restoreSql = `${config.backup.directory}/.restore-${runtime.clock.now().getTime()}.sql`;
    const decompressed = await decompressFile(runtime.runner, file, restoreSql);
    await runMysqlRestoreTest(config, secrets, runtime.runner, runtime.fs, decompressed, tempRestoreDatabaseName("backup_restore_test_", runtime.clock.now()));
    runtime.logger.info("restore test complete", { file });
    return { exitCode: 0 };
  } catch (error) {
    runtime.logger.error("restore test failed", { error: messageOf(error) });
    return { exitCode: 1 };
  }
}

export function latestBackup(files: readonly FileInfo[]): string {
  const file = files.filter((item) => item.isFile && /\.sql(\.zst|\.gz)?$/.test(item.name)).sort((a, b) => b.mtimeMs - a.mtimeMs)[0];
  if (!file) {
    throw new Error("No backup files found");
  }
  return file.path;
}

export async function listCommand(runtime: Runtime): Promise<CommandResult> {
  const { config } = await load(runtime);
  const files = (await runtime.fs.list(config.backup.directory)).filter((file) => file.isFile && /\.sql(\.zst|\.gz)?$/.test(file.name));
  for (const file of files) {
    runtime.logger.info("backup", { name: file.name, size: file.size, modified: new Date(file.mtimeMs).toISOString() });
  }
  return { exitCode: 0 };
}

export async function installTimerCommand(runtime: Runtime, time?: string): Promise<CommandResult> {
  const dailyTime = validateDailyTime(time ?? requireString((await runtime.prompt.ask([{ name: "time", message: "Daily backup time HH:mm", type: "text", initial: "03:00" }])).time, "time"));
  const service = systemdService(runtime.execPath);
  const timer = systemdTimer(dailyTime);
  if (runtime.isRoot) {
    await runtime.fs.writeText("/etc/systemd/system/db-backup.service", service);
    await runtime.fs.writeText("/etc/systemd/system/db-backup.timer", timer);
    runtime.logger.info("systemd files written", { service: "/etc/systemd/system/db-backup.service", timer: "/etc/systemd/system/db-backup.timer" });
  } else {
    runtime.logger.warn("root required to install system timer", {
      commands: "sudo tee /etc/systemd/system/db-backup.service; sudo tee /etc/systemd/system/db-backup.timer; sudo systemctl daemon-reload; sudo systemctl enable --now db-backup.timer"
    });
    runtime.logger.info("service", { contents: service });
    runtime.logger.info("timer", { contents: timer });
  }
  return { exitCode: 0 };
}

export function createProgram(runtime: Runtime): Command {
  const run = async (result: Promise<CommandResult>): Promise<void> => {
    runtime.setExitCode((await result).exitCode);
  };
  const program = new Command();
  program.name("db-backup");
  program.command("init").action(async () => run(initCommand(runtime)));
  program.command("doctor").action(async () => run(doctorCommand(runtime)));
  program.command("backup").action(async () => run(backupCommand(runtime)));
  program.command("test-restore").argument("[backupFile]").action(async (backupFile?: string) => run(testRestoreCommand(runtime, backupFile)));
  program.command("list").action(async () => run(listCommand(runtime)));
  program.command("install-timer").option("--time <HH:mm>").action(async (options: { time?: string }) => run(installTimerCommand(runtime, options.time)));
  return program;
}
