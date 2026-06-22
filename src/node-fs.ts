import { promises as fs } from "node:fs";
import type { FileInfo, FileSystem } from "./types.js";

export class NodeFileSystem implements FileSystem {
  async exists(path: string): Promise<boolean> {
    try {
      await fs.access(path);
      return true;
    } catch {
      return false;
    }
  }

  async ensureDir(path: string): Promise<void> {
    await fs.mkdir(path, { recursive: true });
  }

  async readText(path: string): Promise<string> {
    return fs.readFile(path, "utf8");
  }

  async writeText(path: string, contents: string, mode?: number): Promise<void> {
    await fs.writeFile(path, contents, mode === undefined ? undefined : { mode });
  }

  async chmod(path: string, mode: number): Promise<void> {
    await fs.chmod(path, mode);
  }

  async list(path: string): Promise<FileInfo[]> {
    const names = await fs.readdir(path);
    return Promise.all(names.map(async (name) => {
      const full = `${path}/${name}`;
      const stat = await fs.stat(full);
      return { path: full, name, mtimeMs: stat.mtimeMs, size: stat.size, isFile: stat.isFile(), isDirectory: stat.isDirectory() };
    }));
  }

  async rename(from: string, to: string): Promise<void> {
    await fs.rename(from, to);
  }

  async remove(path: string): Promise<void> {
    await fs.rm(path, { recursive: true, force: true });
  }

  async isWritableDir(path: string): Promise<boolean> {
    try {
      await this.ensureDir(path);
      await fs.access(path, fs.constants.W_OK);
      return true;
    } catch {
      return false;
    }
  }
}
