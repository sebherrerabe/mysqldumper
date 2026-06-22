import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { backupFileName, compressionExtension, timestampForFile } from "../src/backup-name.js";
import { backupCommand, createProgram, doctorCommand, initCommand, installTimerCommand, latestBackup, listCommand, promptsProvider, systemClock, testRestoreCommand, type Runtime } from "../src/commands.js";
import { compressFile, compressionCommand, decompressFile, decompressionCommand } from "../src/compression.js";
import { configPaths, defaultConfigDir, loadConfig, loadSecrets, maskSecrets, parseDatabaseList, parseSecrets, saveConfig, saveSecrets, serializeConfig, serializeSecrets, validateConfig } from "../src/config.js";
import { checkDependencies } from "../src/dependencies.js";
import { CliError, messageOf } from "../src/errors.js";
import { pingHealthcheck } from "../src/healthcheck.js";
import { jsonLogger } from "../src/logger.js";
import { dumpDatabase, listDatabases, mysqlBaseArgs, mysqlDumpArgs, mysqlEnv, runMysqlRestoreTest, tempRestoreDatabaseName, testConnection } from "../src/mysql.js";
import { NodeFileSystem } from "../src/node-fs.js";
import { SpawnProcessRunner } from "../src/process-runner.js";
import { backupsToPrune } from "../src/retention.js";
import { checkRcloneTarget, uploadWithRclone } from "../src/rclone.js";
import { systemdService, systemdTimer, validateDailyTime } from "../src/systemd.js";
import type { AppConfig, FileInfo, FileSystem, Logger, ProcessOptions, ProcessResult, ProcessRunner, PromptProvider } from "../src/types.js";

const baseConfig: AppConfig = {
  database: { type: "mysql", host: "127.0.0.1", port: 3306, user: "backup", databases: ["app"] },
  backup: { directory: "/backups", compression: "zstd", retentionLocalDays: 7 },
  remote: { enabled: true, target: "gdrive:server/mysql" },
  restoreTest: { enabled: true, sqlChecks: ["SELECT 1"] },
  healthcheckUrl: "https://hc.example/id"
};

class MemoryFs implements FileSystem {
  files = new Map<string, { text: string; mode?: number; mtimeMs: number }>();
  dirs = new Set<string>(["/home", "/home/u", "/backups"]);
  removed: string[] = [];
  renamed: Array<{ from: string; to: string }> = [];
  writable = true;

  async exists(path: string): Promise<boolean> {
    return this.files.has(path) || this.dirs.has(path);
  }
  async ensureDir(path: string): Promise<void> {
    this.dirs.add(path);
  }
  async readText(path: string): Promise<string> {
    const entry = this.files.get(path);
    if (!entry) throw new Error(`missing ${path}`);
    return entry.text;
  }
  async writeText(path: string, contents: string, mode?: number): Promise<void> {
    this.files.set(path, { text: contents, mode, mtimeMs: Date.now() });
  }
  async chmod(path: string, mode: number): Promise<void> {
    const entry = this.files.get(path);
    if (!entry) throw new Error(`missing ${path}`);
    entry.mode = mode;
  }
  async list(path: string): Promise<FileInfo[]> {
    return [...this.files.entries()]
      .filter(([name]) => name.startsWith(`${path}/`))
      .map(([full, entry]) => ({ path: full, name: full.slice(path.length + 1), mtimeMs: entry.mtimeMs, size: entry.text.length, isFile: true, isDirectory: false }));
  }
  async rename(from: string, to: string): Promise<void> {
    const entry = this.files.get(from) ?? { text: "", mtimeMs: Date.now() };
    this.files.set(to, entry);
    this.files.delete(from);
    this.renamed.push({ from, to });
  }
  async remove(path: string): Promise<void> {
    this.files.delete(path);
    this.dirs.delete(path);
    this.removed.push(path);
  }
  async isWritableDir(path: string): Promise<boolean> {
    this.dirs.add(path);
    return this.writable;
  }
}

class FakeRunner implements ProcessRunner {
  calls: Array<{ command: string; args: readonly string[]; options?: ProcessOptions }> = [];
  queue: ProcessResult[] = [];
  fallback: ProcessResult = { exitCode: 0, stdout: "", stderr: "" };
  async run(command: string, args: readonly string[], options?: ProcessOptions): Promise<ProcessResult> {
    this.calls.push({ command, args, options });
    return this.queue.shift() ?? this.fallback;
  }
}

class MemoryLogger implements Logger {
  entries: Array<{ level: string; message: string; meta?: Readonly<Record<string, unknown>> }> = [];
  info(message: string, meta?: Readonly<Record<string, unknown>>): void {
    this.entries.push({ level: "info", message, meta });
  }
  warn(message: string, meta?: Readonly<Record<string, unknown>>): void {
    this.entries.push({ level: "warn", message, meta });
  }
  error(message: string, meta?: Readonly<Record<string, unknown>>): void {
    this.entries.push({ level: "error", message, meta });
  }
}

function prompt(answers: Record<string, unknown>): PromptProvider {
  return { ask: vi.fn(async () => answers) };
}

function runtime(overrides: Partial<Runtime> = {}): Runtime {
  return {
    fs: new MemoryFs(),
    runner: new FakeRunner(),
    logger: new MemoryLogger(),
    prompt: prompt({}),
    clock: { now: () => new Date("2026-06-22T03:04:05Z") },
    isRoot: false,
    home: "/home/u",
    execPath: "/usr/bin/db-backup",
    setExitCode: vi.fn(),
    ...overrides
  };
}

async function seed(fs: MemoryFs, config: AppConfig = baseConfig): Promise<void> {
  await saveConfig(fs, "/home/u/.config/db-backup/config.json", config);
  await saveSecrets(fs, "/home/u/.config/db-backup/secrets.env", { mysqlPassword: "pw" });
}

describe("config and secrets", () => {
  it("validates, serializes, parses paths and masks secrets", async () => {
    expect(defaultConfigDir(false, "/x")).toBe("/x/.config/db-backup");
    expect(defaultConfigDir(true, "/x")).toBe("/etc/db-backup");
    expect(configPaths(false, "/x").configPath).toBe("/x/.config/db-backup/config.json");
    expect(parseDatabaseList("all")).toBe("all");
    expect(parseDatabaseList(" a, b ,, ")).toEqual(["a", "b"]);
    expect(() => parseDatabaseList(" , ")).toThrow("At least one");
    expect(validateConfig(baseConfig)).toEqual(baseConfig);
    expect(() => validateConfig({ ...baseConfig, remote: { enabled: true } })).toThrow("remote target");
    const noHealth = validateConfig({ ...baseConfig, healthcheckUrl: undefined, remote: { enabled: false, target: undefined } });
    expect(noHealth.remote).toEqual({ enabled: false });
    expect(noHealth.healthcheckUrl).toBeUndefined();
    const fs = new MemoryFs();
    await saveConfig(fs, "/home/u/.config/db-backup/config.json", baseConfig);
    await saveSecrets(fs, "/home/u/.config/db-backup/secrets.env", { mysqlPassword: "pw" });
    expect(await loadConfig(fs, "/home/u/.config/db-backup/config.json")).toEqual(baseConfig);
    expect(await loadSecrets(fs, "/home/u/.config/db-backup/secrets.env")).toEqual({ mysqlPassword: "pw" });
    expect(fs.files.get("/home/u/.config/db-backup/secrets.env")?.mode).toBe(0o600);
    expect(serializeConfig(baseConfig)).toContain("\"database\"");
    expect(serializeSecrets({ mysqlPassword: "p w" })).toBe("MYSQL_PASSWORD=\"p w\"\n");
    expect(parseSecrets("MYSQL_PASSWORD=abc\n")).toEqual({ mysqlPassword: "abc" });
    expect(() => parseSecrets("OTHER=abc")).toThrow("MYSQL_PASSWORD");
    expect(maskSecrets("pw appears", { mysqlPassword: "pw" })).toBe("[redacted] appears");
    expect(maskSecrets("nothing", { mysqlPassword: "" })).toBe("nothing");
  });
});

describe("naming, retention and systemd", () => {
  it("generates backup names and retention selections", () => {
    const date = new Date("2026-06-22T03:04:05");
    expect(timestampForFile(date)).toBe("2026-06-22_03-04-05");
    expect(compressionExtension("zstd")).toBe(".zst");
    expect(compressionExtension("gzip")).toBe(".gz");
    expect(compressionExtension("none")).toBe("");
    expect(backupFileName("app", date, "zstd")).toBe("app_2026-06-22_03-04-05.sql.zst");
    const files: FileInfo[] = [
      { path: "/a/old", name: "old", mtimeMs: 0, size: 1, isFile: true, isDirectory: false },
      { path: "/a/dir", name: "dir", mtimeMs: 0, size: 1, isFile: false, isDirectory: true },
      { path: "/a/new", name: "new", mtimeMs: Date.now(), size: 1, isFile: true, isDirectory: false }
    ];
    expect(backupsToPrune(files, new Date(Date.now()), 1).map((f) => f.name)).toEqual(["old"]);
  });

  it("generates and validates systemd files", () => {
    expect(systemdService("/bin/db-backup")).toContain("ExecStart=/bin/db-backup backup");
    expect(systemdService("/bin/db-backup", "backup")).toContain("User=backup");
    expect(systemdTimer("03:00")).toContain("OnCalendar=*-*-* 03:00:00");
    expect(validateDailyTime("23:59")).toBe("23:59");
    expect(() => validateDailyTime("3:00")).toThrow("HH:mm");
    expect(() => validateDailyTime("24:00")).toThrow("valid");
  });
});

describe("process adapters", () => {
  it("builds dependency checks", async () => {
    const runner = new FakeRunner();
    runner.queue = [
      { exitCode: 0, stdout: "mysqldump", stderr: "" },
      { exitCode: 1, stdout: "", stderr: "missing mysql" },
      { exitCode: 0, stdout: "zstd", stderr: "" },
      { exitCode: 0, stdout: "rclone", stderr: "" }
    ];
    const checks = await checkDependencies(baseConfig, runner, "v20.0.0");
    expect(checks.map((check) => [check.name, check.ok])).toEqual([["node", true], ["mysqldump", true], ["mysql", false], ["zstd", true], ["rclone", true]]);
    const gzipChecks = await checkDependencies({ ...baseConfig, backup: { ...baseConfig.backup, compression: "gzip" }, remote: { enabled: false } }, runner, "v18.0.0");
    expect(gzipChecks[0]?.ok).toBe(false);
    expect(gzipChecks.some((check) => check.name === "gzip")).toBe(true);
  });

  it("runs spawned commands and reports spawn errors", async () => {
    const runner = new SpawnProcessRunner();
    const dir = await mkdtemp(join(tmpdir(), "db-backup-"));
    const input = join(dir, "in.txt");
    const output = join(dir, "out.txt");
    await writeFile(input, "hello");
    const ok = await runner.run(process.execPath, ["-e", "process.stderr.write('warn'); process.stdin.pipe(process.stdout)"], { stdinFile: input, stdoutFile: output });
    expect(ok.exitCode).toBe(0);
    const signaled = await runner.run(process.execPath, ["-e", "process.kill(process.pid, 'SIGTERM')"]);
    expect(signaled.exitCode).toBe(1);
    await expect(runner.run("__missing_db_backup_command__", [])).rejects.toThrow();
  });
});

describe("mysql, compression, rclone and healthcheck", () => {
  it("constructs and runs MySQL flows", async () => {
    const runner = new FakeRunner();
    expect(mysqlEnv({ mysqlPassword: "pw" })).toEqual({ MYSQL_PWD: "pw" });
    expect(mysqlBaseArgs(baseConfig)).toEqual(["--host", "127.0.0.1", "--port", "3306", "--user", "backup"]);
    expect(mysqlDumpArgs(baseConfig, "app")).toContain("--single-transaction");
    await dumpDatabase(baseConfig, { mysqlPassword: "pw" }, runner, "app", "/tmp/app.sql");
    expect(runner.calls[0]?.command).toBe("mysqldump");
    runner.queue = [{ exitCode: 1, stdout: "", stderr: "bad dump" }];
    await expect(dumpDatabase(baseConfig, { mysqlPassword: "pw" }, runner, "app", "/tmp/app.sql")).rejects.toThrow("bad dump");
    runner.queue = [{ exitCode: 0, stdout: "app\nmysql\nsys\n", stderr: "" }];
    expect(await listDatabases(baseConfig, { mysqlPassword: "pw" }, runner)).toEqual(["app"]);
    runner.queue = [{ exitCode: 1, stdout: "", stderr: "bad list" }];
    await expect(listDatabases(baseConfig, { mysqlPassword: "pw" }, runner)).rejects.toThrow("bad list");
    runner.queue = [{ exitCode: 0, stdout: "", stderr: "" }];
    await testConnection(baseConfig, { mysqlPassword: "pw" }, runner);
    runner.queue = [{ exitCode: 1, stdout: "", stderr: "no conn" }];
    await expect(testConnection(baseConfig, { mysqlPassword: "pw" }, runner)).rejects.toThrow("no conn");
    expect(tempRestoreDatabaseName("p_", new Date(1))).toBe("p_1");
  });

  it("runs restore tests and always cleans created databases", async () => {
    const fs = new MemoryFs();
    const runner = new FakeRunner();
    runner.queue = [
      { exitCode: 0, stdout: "", stderr: "" },
      { exitCode: 0, stdout: "", stderr: "" },
      { exitCode: 0, stdout: "users\n", stderr: "" },
      { exitCode: 0, stdout: "", stderr: "" },
      { exitCode: 0, stdout: "", stderr: "" }
    ];
    await runMysqlRestoreTest(baseConfig, { mysqlPassword: "pw" }, runner, fs, "/tmp/restore.sql", "tmpdb");
    expect(runner.calls.at(-1)?.args.join(" ")).toContain("DROP DATABASE");
    expect(fs.removed).toContain("/tmp/restore.sql");

    const failing = new FakeRunner();
    failing.queue = [
      { exitCode: 0, stdout: "", stderr: "" },
      { exitCode: 1, stdout: "", stderr: "import fail" },
      { exitCode: 0, stdout: "", stderr: "" }
    ];
    await expect(runMysqlRestoreTest(baseConfig, { mysqlPassword: "pw" }, failing, fs, "/tmp/fail.sql", "tmpdb2")).rejects.toThrow("import fail");
    expect(failing.calls.at(-1)?.args.join(" ")).toContain("DROP DATABASE");

    const createFail = new FakeRunner();
    createFail.queue = [{ exitCode: 1, stdout: "", stderr: "create fail" }];
    await expect(runMysqlRestoreTest(baseConfig, { mysqlPassword: "pw" }, createFail, fs, "/tmp/create.sql", "tmpdb3")).rejects.toThrow("create fail");

    const noTables = new FakeRunner();
    noTables.queue = [
      { exitCode: 0, stdout: "", stderr: "" },
      { exitCode: 0, stdout: "", stderr: "" },
      { exitCode: 0, stdout: "", stderr: "" },
      { exitCode: 0, stdout: "", stderr: "" }
    ];
    await expect(runMysqlRestoreTest(baseConfig, { mysqlPassword: "pw" }, noTables, fs, "/tmp/no.sql", "tmpdb4")).rejects.toThrow("no tables");

    const sqlCheckFail = new FakeRunner();
    sqlCheckFail.queue = [
      { exitCode: 0, stdout: "", stderr: "" },
      { exitCode: 0, stdout: "", stderr: "" },
      { exitCode: 0, stdout: "t\n", stderr: "" },
      { exitCode: 1, stdout: "", stderr: "check fail" },
      { exitCode: 0, stdout: "", stderr: "" }
    ];
    await expect(runMysqlRestoreTest(baseConfig, { mysqlPassword: "pw" }, sqlCheckFail, fs, "/tmp/check.sql", "tmpdb5")).rejects.toThrow("check fail");
  });

  it("handles compression, rclone and healthchecks", async () => {
    const runner = new FakeRunner();
    expect(compressionCommand("zstd", "a.sql", "a.sql.zst")).toEqual({ command: "zstd", args: ["-q", "-f", "a.sql", "-o", "a.sql.zst"] });
    expect(compressionCommand("gzip", "a.sql", "a.sql.gz")?.args).toEqual(["-c", "a.sql"]);
    expect(compressionCommand("none", "a.sql", "a.sql")).toBeUndefined();
    expect(await compressFile("none", runner, "a.sql")).toBe("a.sql");
    expect(await compressFile("zstd", runner, "a.sql")).toBe("a.sql.zst");
    runner.queue = [{ exitCode: 1, stdout: "", stderr: "zip bad" }];
    await expect(compressFile("gzip", runner, "b.sql")).rejects.toThrow("zip bad");
    expect(decompressionCommand("a.sql.zst", "a.sql")?.command).toBe("zstd");
    expect(decompressionCommand("a.sql.gz", "a.sql")?.command).toBe("gzip");
    expect(decompressionCommand("a.sql", "a.out")).toBeUndefined();
    expect(await decompressFile(runner, "a.sql", "out.sql")).toBe("a.sql");
    await decompressFile(runner, "a.sql.gz", "out.sql");
    runner.queue = [{ exitCode: 1, stdout: "", stderr: "unzip bad" }];
    await expect(decompressFile(runner, "a.sql.zst", "out.sql")).rejects.toThrow("unzip bad");
    await uploadWithRclone(runner, "/file", "remote:path");
    await checkRcloneTarget(runner, "remote:path");
    runner.queue = [{ exitCode: 1, stdout: "", stderr: "copy bad" }];
    await expect(uploadWithRclone(runner, "/file", "remote:path")).rejects.toThrow("copy bad");
    runner.queue = [{ exitCode: 1, stdout: "", stderr: "ls bad" }];
    await expect(checkRcloneTarget(runner, "remote:path")).rejects.toThrow("ls bad");
    expect(await pingHealthcheck(undefined, "success")).toBe(true);
    expect(await pingHealthcheck("https://h", "success", vi.fn(async () => ({ ok: true } as Response)))).toBe(true);
    const fetcher = vi.fn(async () => ({ ok: false } as Response));
    expect(await pingHealthcheck("https://h", "failure", fetcher)).toBe(false);
    expect(fetcher).toHaveBeenCalledWith("https://h/fail", { method: "GET" });
    expect(await pingHealthcheck("https://h", "success", vi.fn(async () => { throw new Error("net"); }))).toBe(false);
  });
});

describe("commands", () => {
  let fs: MemoryFs;
  let runner: FakeRunner;
  let logger: MemoryLogger;

  beforeEach(() => {
    fs = new MemoryFs();
    runner = new FakeRunner();
    logger = new MemoryLogger();
  });

  it("initializes config and secrets", async () => {
    const rt = runtime({
      fs,
      runner,
      logger,
      prompt: prompt({
        host: "db",
        port: 3307,
        user: "u",
        password: "pw",
        databases: "app, other",
        directory: "/backups",
        compression: "gzip",
        remoteEnabled: true,
        remoteTarget: "gdrive:x",
        restoreEnabled: false,
        retentionDays: 3,
        healthcheckUrl: "https://hc.example/id"
      })
    });
    expect(await initCommand(rt)).toEqual({ exitCode: 0 });
    expect(await loadSecrets(fs, "/home/u/.config/db-backup/secrets.env")).toEqual({ mysqlPassword: "pw" });
    expect((await loadConfig(fs, "/home/u/.config/db-backup/config.json")).database.databases).toEqual(["app", "other"]);
    const localFs = new MemoryFs();
    expect(await initCommand(runtime({
      fs: localFs,
      prompt: prompt({
        host: "db",
        port: 3306,
        user: "u",
        password: "pw",
        databases: "all",
        directory: "/backups",
        compression: "none",
        remoteEnabled: false,
        restoreEnabled: true,
        retentionDays: 1,
        healthcheckUrl: ""
      })
    }))).toEqual({ exitCode: 0 });
    expect((await loadConfig(localFs, "/home/u/.config/db-backup/config.json")).remote).toEqual({ enabled: false });
  });

  it("fails init on missing prompt values", async () => {
    await expect(initCommand(runtime({ fs, prompt: prompt({}) }))).rejects.toThrow(CliError);
    await expect(initCommand(runtime({ fs, prompt: prompt({ remoteEnabled: false }) }))).rejects.toThrow("database host");
    await expect(initCommand(runtime({ fs, prompt: prompt({ host: "h", port: "bad", remoteEnabled: false }) }))).rejects.toThrow("port");
    await expect(initCommand(runtime({ fs, prompt: prompt({ host: "h", port: 1, user: "u", password: "p", databases: "all", directory: "/b", compression: "zstd", remoteEnabled: "yes" }) }))).rejects.toThrow("remote upload");
  });

  it("runs doctor checks", async () => {
    await seed(fs);
    runner.queue = [
      { exitCode: 0, stdout: "dump", stderr: "" },
      { exitCode: 0, stdout: "mysql", stderr: "" },
      { exitCode: 0, stdout: "zstd", stderr: "" },
      { exitCode: 0, stdout: "rclone", stderr: "" },
      { exitCode: 0, stdout: "", stderr: "" },
      { exitCode: 0, stdout: "", stderr: "" }
    ];
    expect(await doctorCommand(runtime({ fs, runner, logger }))).toEqual({ exitCode: 0 });
    fs.writable = false;
    runner.queue = [
      { exitCode: 0, stdout: "dump", stderr: "" },
      { exitCode: 0, stdout: "mysql", stderr: "" },
      { exitCode: 0, stdout: "zstd", stderr: "" },
      { exitCode: 0, stdout: "rclone", stderr: "" },
      { exitCode: 1, stdout: "", stderr: "db bad" },
      { exitCode: 1, stdout: "", stderr: "remote bad" }
    ];
    expect((await doctorCommand(runtime({ fs, runner, logger }))).exitCode).toBe(1);
    expect((await doctorCommand(runtime({ fs: new MemoryFs(), runner, logger }))).exitCode).toBe(1);
    const noRemoteFs = new MemoryFs();
    await seed(noRemoteFs, { ...baseConfig, remote: { enabled: false } });
    runner.queue = [
      { exitCode: 0, stdout: "dump", stderr: "" },
      { exitCode: 0, stdout: "mysql", stderr: "" },
      { exitCode: 0, stdout: "zstd", stderr: "" },
      { exitCode: 0, stdout: "", stderr: "" }
    ];
    expect((await doctorCommand(runtime({ fs: noRemoteFs, runner, logger }))).exitCode).toBe(0);
  });

  it("runs backup success and failure paths", async () => {
    await seed(fs);
    fs.files.set("/backups/old.sql.zst", { text: "old", mtimeMs: 0 });
    runner.queue = [
      { exitCode: 0, stdout: "", stderr: "" },
      { exitCode: 0, stdout: "", stderr: "" },
      { exitCode: 0, stdout: "", stderr: "" },
      { exitCode: 0, stdout: "", stderr: "" },
      { exitCode: 0, stdout: "", stderr: "" },
      { exitCode: 0, stdout: "t\n", stderr: "" },
      { exitCode: 0, stdout: "", stderr: "" },
      { exitCode: 0, stdout: "", stderr: "" },
      { exitCode: 0, stdout: "", stderr: "" }
    ];
    const fetcher = vi.fn(async () => ({ ok: true } as Response));
    expect(await backupCommand(runtime({ fs, runner, logger, fetcher }))).toEqual({ exitCode: 0 });
    expect(fs.renamed[0]?.to).toContain("app_2026-06-22_05-04-05.sql.zst");
    expect(fs.removed).toContain("/backups/old.sql.zst");
    expect(fetcher).toHaveBeenCalledWith("https://hc.example/id", { method: "GET" });

    const failFs = new MemoryFs();
    await seed(failFs);
    const failRunner = new FakeRunner();
    failRunner.queue = [{ exitCode: 1, stdout: "", stderr: "dump bad" }];
    expect((await backupCommand(runtime({ fs: failFs, runner: failRunner, logger, fetcher }))).exitCode).toBe(1);
    expect(fetcher).toHaveBeenCalledWith("https://hc.example/id/fail", { method: "GET" });
    expect((await backupCommand(runtime({ fs: new MemoryFs(), runner: failRunner, logger, fetcher }))).exitCode).toBe(1);
    const cliFailFs = new MemoryFs();
    await seed(cliFailFs);
    cliFailFs.ensureDir = async () => {
      throw new CliError("no write", 3);
    };
    expect((await backupCommand(runtime({ fs: cliFailFs, runner: failRunner, logger, fetcher }))).exitCode).toBe(3);
  });

  it("backs up all configured databases without restore or remote", async () => {
    const config: AppConfig = { database: { ...baseConfig.database, databases: "all" }, backup: { ...baseConfig.backup, compression: "none" }, remote: { enabled: false }, restoreTest: { enabled: false, sqlChecks: [] } };
    await seed(fs, config);
    runner.queue = [
      { exitCode: 0, stdout: "a\nb\nmysql\n", stderr: "" },
      { exitCode: 0, stdout: "", stderr: "" },
      { exitCode: 0, stdout: "", stderr: "" }
    ];
    expect(await backupCommand(runtime({ fs, runner, logger }))).toEqual({ exitCode: 0 });
    expect(fs.renamed).toHaveLength(2);
  });

  it("test-restores latest or specified backups and lists backups", async () => {
    await seed(fs);
    fs.files.set("/backups/a.sql.gz", { text: "a", mtimeMs: 1 });
    fs.files.set("/backups/b.sql.zst", { text: "b", mtimeMs: 2 });
    fs.files.set("/backups/note.txt", { text: "n", mtimeMs: 3 });
    runner.queue = [
      { exitCode: 0, stdout: "", stderr: "" },
      { exitCode: 0, stdout: "", stderr: "" },
      { exitCode: 0, stdout: "", stderr: "" },
      { exitCode: 0, stdout: "t\n", stderr: "" },
      { exitCode: 0, stdout: "", stderr: "" },
      { exitCode: 0, stdout: "", stderr: "" }
    ];
    expect(latestBackup(await fs.list("/backups"))).toBe("/backups/b.sql.zst");
    expect(await testRestoreCommand(runtime({ fs, runner, logger }))).toEqual({ exitCode: 0 });
    expect(await listCommand(runtime({ fs, runner, logger }))).toEqual({ exitCode: 0 });
    expect(logger.entries.some((entry) => entry.message === "backup")).toBe(true);
    expect((await testRestoreCommand(runtime({ fs: new MemoryFs(), runner, logger }))).exitCode).toBe(1);
    expect(() => latestBackup([])).toThrow("No backup");
  });

  it("installs or prints systemd timer", async () => {
    expect(await installTimerCommand(runtime({ fs, logger, isRoot: true }), "03:00")).toEqual({ exitCode: 0 });
    expect(fs.files.has("/etc/systemd/system/db-backup.service")).toBe(true);
    expect(await installTimerCommand(runtime({ fs, logger, isRoot: false, prompt: prompt({ time: "04:30" }) }))).toEqual({ exitCode: 0 });
    expect(logger.entries.some((entry) => entry.level === "warn")).toBe(true);
  });

  it("creates commander program and exposes system clock and prompts provider", async () => {
    const setExitCode = vi.fn();
    const program = createProgram(runtime({ fs, runner, logger, setExitCode }));
    expect(program.name()).toBe("db-backup");
    await program.parseAsync(["node", "db-backup", "doctor"], { from: "node" });
    expect(setExitCode).toHaveBeenCalledWith(1);
    expect(systemClock.now()).toBeInstanceOf(Date);
    await expect(promptsProvider.ask([])).resolves.toEqual({});
  });

  it("wires every commander action to exit codes", async () => {
    const parse = async (rt: Runtime, args: string[]): Promise<void> => {
      await createProgram(rt).parseAsync(["node", "db-backup", ...args], { from: "node" });
    };
    const initExit = vi.fn();
    await parse(runtime({
      fs: new MemoryFs(),
      setExitCode: initExit,
      prompt: prompt({
        host: "db",
        port: 3306,
        user: "u",
        password: "pw",
        databases: "all",
        directory: "/backups",
        compression: "none",
        remoteEnabled: false,
        restoreEnabled: false,
        retentionDays: 1,
        healthcheckUrl: ""
      })
    }), ["init"]);
    expect(initExit).toHaveBeenCalledWith(0);

    const backupFs = new MemoryFs();
    await seed(backupFs, { database: { ...baseConfig.database, databases: ["app"] }, backup: { ...baseConfig.backup, compression: "none" }, remote: { enabled: false }, restoreTest: { enabled: false, sqlChecks: [] } });
    const backupRunner = new FakeRunner();
    backupRunner.queue = [{ exitCode: 0, stdout: "", stderr: "" }];
    const backupExit = vi.fn();
    await parse(runtime({ fs: backupFs, runner: backupRunner, setExitCode: backupExit }), ["backup"]);
    expect(backupExit).toHaveBeenCalledWith(0);

    const restoreFs = new MemoryFs();
    await seed(restoreFs, { ...baseConfig, restoreTest: { enabled: true, sqlChecks: [] } });
    restoreFs.files.set("/backups/x.sql", { text: "x", mtimeMs: 1 });
    const restoreRunner = new FakeRunner();
    restoreRunner.queue = [
      { exitCode: 0, stdout: "", stderr: "" },
      { exitCode: 0, stdout: "", stderr: "" },
      { exitCode: 0, stdout: "t\n", stderr: "" },
      { exitCode: 0, stdout: "", stderr: "" }
    ];
    const restoreExit = vi.fn();
    await parse(runtime({ fs: restoreFs, runner: restoreRunner, setExitCode: restoreExit }), ["test-restore", "/backups/x.sql"]);
    expect(restoreExit).toHaveBeenCalledWith(0);

    const listExit = vi.fn();
    await parse(runtime({ fs: restoreFs, setExitCode: listExit }), ["list"]);
    expect(listExit).toHaveBeenCalledWith(0);

    const timerExit = vi.fn();
    await parse(runtime({ fs: new MemoryFs(), setExitCode: timerExit, isRoot: true }), ["install-timer", "--time", "05:15"]);
    expect(timerExit).toHaveBeenCalledWith(0);
  });
});

describe("node filesystem and logger", () => {
  it("performs filesystem operations", async () => {
    const fs = new NodeFileSystem();
    const dir = await mkdtemp(join(tmpdir(), "db-backup-fs-"));
    const file = join(dir, "a.txt");
    expect(await fs.exists(file)).toBe(false);
    await fs.ensureDir(join(dir, "nested"));
    await fs.writeText(file, "hello", 0o600);
    await fs.writeText(join(dir, "plain.txt"), "plain");
    await fs.chmod(file, 0o600);
    expect(await fs.exists(file)).toBe(true);
    expect(await fs.readText(file)).toBe("hello");
    expect((await fs.list(dir)).some((entry) => entry.name === "a.txt" && entry.isFile)).toBe(true);
    expect(await fs.isWritableDir(dir)).toBe(true);
    expect(await fs.isWritableDir(file)).toBe(false);
    const renamed = join(dir, "b.txt");
    await fs.rename(file, renamed);
    expect(await fs.exists(renamed)).toBe(true);
    await fs.remove(dir);
    expect(await fs.exists(dir)).toBe(false);
  });

  it("writes structured logs and formats unknown errors", () => {
    const out = vi.spyOn(process.stdout, "write").mockImplementation(() => true);
    const err = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    jsonLogger.info("i", { a: 1 });
    jsonLogger.warn("w");
    jsonLogger.error("e");
    expect(out).toHaveBeenCalledTimes(2);
    expect(err).toHaveBeenCalledTimes(1);
    expect(messageOf(new Error("x"))).toBe("x");
    expect(messageOf("x")).toBe("x");
    out.mockRestore();
    err.mockRestore();
  });
});
