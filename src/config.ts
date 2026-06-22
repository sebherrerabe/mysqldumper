import { parse as parseDotenv } from "dotenv";
import { homedir } from "node:os";
import { z } from "zod";
import type { AppConfig, FileSystem, Secrets } from "./types.js";

const configSchema = z.object({
  database: z.object({
    type: z.literal("mysql"),
    host: z.string().min(1),
    port: z.number().int().positive(),
    user: z.string().min(1),
    databases: z.union([z.literal("all"), z.array(z.string().min(1)).min(1)])
  }),
  backup: z.object({
    directory: z.string().min(1),
    compression: z.union([z.literal("zstd"), z.literal("gzip"), z.literal("none")]),
    retentionLocalDays: z.number().int().nonnegative()
  }),
  remote: z.object({
    enabled: z.boolean(),
    target: z.string().min(1).optional()
  }),
  restoreTest: z.object({
    enabled: z.boolean(),
    sqlChecks: z.array(z.string())
  }),
  healthcheckUrl: z.string().url().optional()
}).superRefine((value, ctx) => {
  if (value.remote.enabled && !value.remote.target) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["remote", "target"], message: "remote target is required when upload is enabled" });
  }
});

export function defaultConfigDir(isRoot: boolean, home = homedir()): string {
  return isRoot ? "/etc/db-backup" : `${home}/.config/db-backup`;
}

export function configPaths(isRoot: boolean, home?: string): { configPath: string; secretsPath: string } {
  const dir = defaultConfigDir(isRoot, home);
  return { configPath: `${dir}/config.json`, secretsPath: `${dir}/secrets.env` };
}

export function parseDatabaseList(input: string): string[] | "all" {
  const trimmed = input.trim();
  if (trimmed.toLowerCase() === "all") {
    return "all";
  }
  const names = trimmed.split(",").map((part) => part.trim()).filter(Boolean);
  if (names.length === 0) {
    throw new Error("At least one database name or all is required");
  }
  return names;
}

export function validateConfig(value: unknown): AppConfig {
  const parsed = configSchema.parse(value);
  const target = parsed.remote.target;
  const remote = parsed.remote.enabled && target ? { enabled: true, target } : { enabled: false };
  const healthcheck = parsed.healthcheckUrl ? { healthcheckUrl: parsed.healthcheckUrl } : {};
  return {
    database: parsed.database,
    backup: parsed.backup,
    remote,
    restoreTest: parsed.restoreTest,
    ...healthcheck
  };
}

export async function loadConfig(fs: FileSystem, path: string): Promise<AppConfig> {
  return validateConfig(JSON.parse(await fs.readText(path)));
}

export function serializeConfig(config: AppConfig): string {
  return `${JSON.stringify(config, null, 2)}\n`;
}

export async function saveConfig(fs: FileSystem, path: string, config: AppConfig): Promise<void> {
  const dir = path.slice(0, path.lastIndexOf("/"));
  await fs.ensureDir(dir);
  await fs.writeText(path, serializeConfig(config));
}

export function parseSecrets(contents: string): Secrets {
  const parsed = parseDotenv(contents);
  const password = parsed.MYSQL_PASSWORD;
  if (password === undefined) {
    throw new Error("MYSQL_PASSWORD missing from secrets file");
  }
  return { mysqlPassword: password };
}

export async function loadSecrets(fs: FileSystem, path: string): Promise<Secrets> {
  return parseSecrets(await fs.readText(path));
}

export function serializeSecrets(secrets: Secrets): string {
  return `MYSQL_PASSWORD=${JSON.stringify(secrets.mysqlPassword)}\n`;
}

export async function saveSecrets(fs: FileSystem, path: string, secrets: Secrets): Promise<void> {
  const dir = path.slice(0, path.lastIndexOf("/"));
  await fs.ensureDir(dir);
  await fs.writeText(path, serializeSecrets(secrets), 0o600);
  await fs.chmod(path, 0o600);
}

export function maskSecrets(text: string, secrets: Secrets): string {
  return secrets.mysqlPassword.length === 0 ? text : text.split(secrets.mysqlPassword).join("[redacted]");
}
