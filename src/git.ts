import fs from "node:fs/promises";
import path from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { resolveGitExecutable } from "./config.js";

const execFileAsync = promisify(execFile);

export interface GitSnapshot {
  root: string;
  head?: string;
  files: Map<string, string>;
}

export interface GitSummary {
  changedFiles: string[];
  diffStat?: string;
}

async function runGit(cwd: string, args: string[]): Promise<string | undefined> {
  const gitBin = resolveGitExecutable();
  if (!gitBin) return undefined;
  try {
    const { stdout } = await execFileAsync(
      gitBin,
      ["-c", "core.fsmonitor=false", "--no-optional-locks", ...args],
      {
        cwd,
        timeout: 4000,
        maxBuffer: 4 * 1024 * 1024,
        windowsHide: true,
      }
    );
    return stdout;
  } catch {
    return undefined;
  }
}

export async function findGitRoot(cwd: string): Promise<string | undefined> {
  const result = await runGit(cwd, ["rev-parse", "--show-toplevel"]);
  if (!result) return;
  const root = result.replace(/\r?\n$/, "");
  return fs.realpath(root).catch(() => root);
}

function parseStatus(stdout: string): Map<string, string> {
  const records = stdout.split("\0");
  const files = new Map<string, string>();
  for (let i = 0; i < records.length - 1; i++) {
    const record = records[i];
    const status = record.slice(0, 2);
    const target = record.slice(3);
    if (!target) continue;
    files.set(target, status);
    if (/[RC]/.test(status)) {
      const source = records[++i];
      if (source && status.includes("R")) files.set(source, status);
    }
  }
  return files;
}

async function fingerprint(root: string, file: string): Promise<string> {
  try {
    const stat = await fs.lstat(path.join(root, file), { bigint: true });
    return `${stat.mtimeNs}:${stat.ctimeNs}:${stat.size}`;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return "missing";
    throw error;
  }
}

export async function captureGitSnapshot(root: string): Promise<GitSnapshot | undefined> {
  const [status, head, index] = await Promise.all([
    runGit(root, ["status", "--porcelain=v1", "-z", "-uall"]),
    runGit(root, ["rev-parse", "--verify", "HEAD"]),
    runGit(root, ["diff", "--cached", "--raw", "--no-renames", "--no-abbrev", "-z"]),
  ]);
  if (status === undefined || index === undefined) return;
  const files = parseStatus(status);
  const staged = new Map<string, string>();
  const records = index.split("\0");
  for (let i = 0; i + 1 < records.length - 1; i += 2) {
    staged.set(records[i + 1], records[i]);
  }
  const paths = [...files.keys()];
  try {
    for (let offset = 0; offset < paths.length; offset += 64) {
      await Promise.all(paths.slice(offset, offset + 64).map(async (file) => {
        files.set(file, `${files.get(file)}:${staged.get(file) ?? ""}:${await fingerprint(root, file)}`);
      }));
    }
  } catch {
    return;
  }
  return { root, head: head?.trim(), files };
}

function normalizeEventPath(entry: string, root?: string): string {
  const trimmed = entry.trim();
  if (!trimmed) return trimmed;
  if (root && path.isAbsolute(trimmed)) {
    const rel = path.relative(root, trimmed);
    if (rel && !rel.startsWith("..") && !path.isAbsolute(rel)) {
      return rel.split(path.sep).join("/");
    }
    return trimmed;
  }
  if (!path.isAbsolute(trimmed)) {
    return trimmed.replace(/^\.[\\/]/, "").replaceAll("\\", "/");
  }
  return trimmed;
}

export async function collectGitSummary(
  before: GitSnapshot | undefined,
  eventChangedFiles: Iterable<string>
): Promise<GitSummary> {
  const changed = new Set<string>();
  for (const entry of eventChangedFiles) {
    const normalized = normalizeEventPath(entry, before?.root);
    if (normalized) changed.add(normalized);
  }
  if (!before) return { changedFiles: [...changed].sort() };
  const after = await captureGitSnapshot(before.root);
  if (!after) return { changedFiles: [...changed].sort() };

  for (const file of new Set([...before.files.keys(), ...after.files.keys()])) {
    if (before.files.get(file) !== after.files.get(file)) changed.add(file);
  }
  if (after.head && before.head !== after.head) {
    const committed = await runGit(before.root, before.head
      ? ["diff", "--name-only", "--no-renames", "-z", before.head, after.head]
      : ["ls-tree", "-r", "--name-only", "-z", after.head]);
    for (const file of committed?.split("\0") ?? []) {
      if (file) changed.add(file);
    }
  }

  // An aggregate stat against a dirty baseline includes changes that predate this task.
  const stat = before.head && before.files.size === 0 && changed.size > 0
    ? await runGit(before.root, ["diff", "--stat", before.head, "--"])
    : undefined;
  const lines = stat?.trim().split(/\r?\n/);
  const diffStat = lines && lines.length > 40
    ? [...lines.slice(0, 38), `... (${lines.length - 38} more lines)`].join("\n")
    : stat?.trim() || undefined;
  return { changedFiles: [...changed].sort(), diffStat };
}
