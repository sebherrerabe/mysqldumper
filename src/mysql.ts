import type { AppConfig, FileSystem, ProcessRunner, Secrets } from "./types.js";

export function mysqlEnv(secrets: Secrets): Readonly<Record<string, string>> {
  return { MYSQL_PWD: secrets.mysqlPassword };
}

export function mysqlBaseArgs(config: AppConfig): string[] {
  return ["--host", config.database.host, "--port", String(config.database.port), "--user", config.database.user];
}

export function mysqlDumpArgs(config: AppConfig, database: string): string[] {
  return [...mysqlBaseArgs(config), "--single-transaction", "--quick", "--routines", "--triggers", "--events", database];
}

export async function listDatabases(config: AppConfig, secrets: Secrets, runner: ProcessRunner): Promise<string[]> {
  const result = await runner.run("mysql", [...mysqlBaseArgs(config), "--batch", "--skip-column-names", "-e", "SHOW DATABASES"], { env: mysqlEnv(secrets) });
  if (result.exitCode !== 0) {
    throw new Error(`Unable to list databases: ${result.stderr}`);
  }
  return result.stdout.split("\n").map((line) => line.trim()).filter(Boolean).filter((name) => !["information_schema", "performance_schema", "mysql", "sys"].includes(name));
}

export async function testConnection(config: AppConfig, secrets: Secrets, runner: ProcessRunner): Promise<void> {
  const result = await runner.run("mysql", [...mysqlBaseArgs(config), "-e", "SELECT 1"], { env: mysqlEnv(secrets) });
  if (result.exitCode !== 0) {
    throw new Error(`Database connection failed: ${result.stderr}`);
  }
}

export async function dumpDatabase(config: AppConfig, secrets: Secrets, runner: ProcessRunner, database: string, outputFile: string): Promise<void> {
  const result = await runner.run("mysqldump", mysqlDumpArgs(config, database), { env: mysqlEnv(secrets), stdoutFile: outputFile });
  if (result.exitCode !== 0) {
    throw new Error(`mysqldump failed for ${database}: ${result.stderr}`);
  }
}

export function tempRestoreDatabaseName(prefix: string, date: Date): string {
  return `${prefix}${date.getTime()}`;
}

export async function runMysqlRestoreTest(config: AppConfig, secrets: Secrets, runner: ProcessRunner, fs: FileSystem, sqlFile: string, tempDb: string): Promise<void> {
  let created = false;
  try {
    const create = await runner.run("mysql", [...mysqlBaseArgs(config), "-e", `CREATE DATABASE \`${tempDb}\``], { env: mysqlEnv(secrets) });
    if (create.exitCode !== 0) {
      throw new Error(`Unable to create restore test database: ${create.stderr}`);
    }
    created = true;
    const imported = await runner.run("mysql", [...mysqlBaseArgs(config), tempDb], { env: mysqlEnv(secrets), stdinFile: sqlFile });
    if (imported.exitCode !== 0) {
      throw new Error(`Restore import failed: ${imported.stderr}`);
    }
    const tables = await runner.run("mysql", [...mysqlBaseArgs(config), "--batch", "--skip-column-names", tempDb, "-e", "SHOW TABLES"], { env: mysqlEnv(secrets) });
    if (tables.exitCode !== 0 || tables.stdout.trim().length === 0) {
      throw new Error("Restore sanity check failed: no tables found");
    }
    for (const sql of config.restoreTest.sqlChecks) {
      const check = await runner.run("mysql", [...mysqlBaseArgs(config), tempDb, "-e", sql], { env: mysqlEnv(secrets) });
      if (check.exitCode !== 0) {
        throw new Error(`Restore SQL check failed: ${check.stderr}`);
      }
    }
  } finally {
    if (created) {
      await runner.run("mysql", [...mysqlBaseArgs(config), "-e", `DROP DATABASE IF EXISTS \`${tempDb}\``], { env: mysqlEnv(secrets) });
    }
    await fs.remove(sqlFile);
  }
}
