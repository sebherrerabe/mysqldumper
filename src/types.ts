export type CompressionKind = "zstd" | "gzip" | "none";

export interface AppConfig {
  database: {
    type: "mysql";
    host: string;
    port: number;
    user: string;
    databases: string[] | "all";
  };
  backup: {
    directory: string;
    compression: CompressionKind;
    retentionLocalDays: number;
  };
  remote: {
    enabled: boolean;
    target?: string;
  };
  restoreTest: {
    enabled: boolean;
    sqlChecks: string[];
  };
  healthcheckUrl?: string;
}

export interface Secrets {
  mysqlPassword: string;
}

export interface CommandResult {
  exitCode: number;
}

export interface ProcessResult {
  exitCode: number;
  stdout: string;
  stderr: string;
}

export interface ProcessRunner {
  run(command: string, args: readonly string[], options?: ProcessOptions): Promise<ProcessResult>;
}

export interface ProcessOptions {
  cwd?: string;
  env?: Readonly<Record<string, string>>;
  stdinFile?: string;
  stdoutFile?: string;
}

export interface FileInfo {
  path: string;
  name: string;
  mtimeMs: number;
  size: number;
  isFile: boolean;
  isDirectory: boolean;
}

export interface FileSystem {
  exists(path: string): Promise<boolean>;
  ensureDir(path: string): Promise<void>;
  readText(path: string): Promise<string>;
  writeText(path: string, contents: string, mode?: number): Promise<void>;
  chmod(path: string, mode: number): Promise<void>;
  list(path: string): Promise<FileInfo[]>;
  rename(from: string, to: string): Promise<void>;
  remove(path: string): Promise<void>;
  isWritableDir(path: string): Promise<boolean>;
}

export interface Logger {
  info(message: string, meta?: Readonly<Record<string, unknown>>): void;
  warn(message: string, meta?: Readonly<Record<string, unknown>>): void;
  error(message: string, meta?: Readonly<Record<string, unknown>>): void;
}

export interface PromptProvider {
  ask(questions: readonly PromptQuestion[]): Promise<Record<string, unknown>>;
}

export interface PromptQuestion {
  name: string;
  message: string;
  type: "text" | "password" | "number" | "confirm" | "select";
  initial?: string | number | boolean;
  choices?: { title: string; value: string }[];
}

export interface Clock {
  now(): Date;
}
