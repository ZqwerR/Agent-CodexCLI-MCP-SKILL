import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

export type SandboxMode = "danger-full-access" | "read-only" | "workspace-write";

export interface ServerConfig {
  defaultModel?: string;
  defaultReasoningEffort?: string;
  defaultSandbox: SandboxMode;
  disableResetCardGuard: boolean;
  defaultWaitSeconds: number;
  defaultPollWaitSeconds: number;
  defaultForeground: boolean;
  foregroundAutoClose: boolean;
  foregroundAutoCloseDelaySeconds: number;
  foregroundCloseCancelsTask: boolean;
  maxTasks: number;
  maxConcurrentTasks: number;
  maxLogFiles: number;
  logDir: string;
  codexCliPath?: string;
  extraRateLimitPatterns: string[];
}

export interface CodexInvocation {
  command: string;
  prefixArgs: string[];
}

const VALID_SANDBOX_MODES = new Set<SandboxMode>([
  "workspace-write",
  "danger-full-access",
  "read-only",
]);

function parsePositiveInt(raw: string | undefined, fallback: number, min: number, max: number): number {
  if (!raw) return fallback;
  const parsed = Number.parseInt(raw, 10);
  if (!Number.isFinite(parsed)) return fallback;
  return Math.min(max, Math.max(min, parsed));
}

function parseSandboxMode(raw: string | undefined, fallback: SandboxMode): SandboxMode {
  const normalized = raw?.trim();
  if (normalized && VALID_SANDBOX_MODES.has(normalized as SandboxMode)) {
    return normalized as SandboxMode;
  }
  return fallback;
}

function parseBooleanFlag(raw: string | undefined): boolean {
  const normalized = raw?.trim().toLowerCase();
  return normalized === "1" || normalized === "true";
}

export function parseBooleanSetting(raw: string | undefined, fallback: boolean): boolean {
  switch (raw?.trim().toLowerCase()) {
    case "1":
    case "true":
    case "yes":
    case "on":
      return true;
    case "0":
    case "false":
    case "no":
    case "off":
      return false;
    default:
      return fallback;
  }
}

function defaultLogDir(env: NodeJS.ProcessEnv): string {
  if (process.platform === "win32") {
    const base = env.LOCALAPPDATA?.trim() || os.tmpdir();
    return path.join(base, "agent-codexcli", "logs");
  }
  let base = env.XDG_STATE_HOME?.trim();
  if (!base) {
    try {
      const home = os.homedir();
      if (home) base = path.join(home, ".local", "state");
    } catch {
      base = undefined;
    }
  }
  return path.join(base || os.tmpdir(), "agent-codexcli", "logs");
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): ServerConfig {
  const defaultModel = env.CODEX_DEFAULT_MODEL?.trim() || undefined;
  const defaultReasoningEffort = env.CODEX_DEFAULT_REASONING_EFFORT?.trim() || undefined;
  const defaultSandbox = parseSandboxMode(env.CODEX_DEFAULT_SANDBOX, "workspace-write");
  const disableResetCardGuard = parseBooleanFlag(env.CODEX_DISABLE_RESET_CARD_GUARD);
  const defaultWaitSeconds = parsePositiveInt(env.CODEX_DEFAULT_WAIT_SECONDS, 300, 0, 600);
  const defaultPollWaitSeconds = parsePositiveInt(env.CODEX_DEFAULT_POLL_WAIT_SECONDS, 180, 0, 600);
  const maxTasks = parsePositiveInt(env.CODEX_MAX_TASKS, 50, 5, 500);
  const maxConcurrentTasks = parsePositiveInt(env.CODEX_MAX_CONCURRENT_TASKS, 8, 1, 50);
  const maxLogFiles = parsePositiveInt(env.CODEX_MAX_LOG_FILES, 100, 0, 10000);
  const logDir = env.CODEX_LOG_DIR?.trim()
    ? path.resolve(env.CODEX_LOG_DIR.trim())
    : defaultLogDir(env);
  const codexCliPath = env.CODEX_CLI_PATH?.trim() || undefined;
  const extraRateLimitPatterns = (env.CODEX_EXTRA_RATE_LIMIT_PATTERNS || "")
    .split(",")
    .map((item) => item.trim())
    .filter((item) => item.length > 0);

  return {
    defaultModel,
    defaultReasoningEffort,
    defaultSandbox,
    disableResetCardGuard,
    defaultWaitSeconds,
    defaultPollWaitSeconds,
    defaultForeground: parseBooleanSetting(env.CODEX_FOREGROUND, true),
    foregroundAutoClose: parseBooleanSetting(env.CODEX_FOREGROUND_AUTO_CLOSE, false),
    foregroundAutoCloseDelaySeconds: parsePositiveInt(env.CODEX_FOREGROUND_AUTO_CLOSE_DELAY_SECONDS, 8, 0, 60),
    foregroundCloseCancelsTask: parseBooleanSetting(env.CODEX_FOREGROUND_CLOSE_CANCELS_TASK, true),
    maxTasks,
    maxConcurrentTasks,
    maxLogFiles,
    logDir,
    codexCliPath,
    extraRateLimitPatterns,
  };
}

function isExecutableFile(candidate: string): boolean {
  const stat = fs.statSync(candidate, { throwIfNoEntry: false });
  if (!stat?.isFile()) return false;
  if (process.platform === "win32") return true;
  try {
    fs.accessSync(candidate, fs.constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

export function findOnAbsolutePath(names: string[], env: NodeJS.ProcessEnv = process.env): string[] {
  const rawPath = env.PATH ?? env.Path ?? "";
  const seen = new Set<string>();
  const matches: string[] = [];

  for (const rawEntry of rawPath.split(path.delimiter)) {
    const dir = rawEntry.trim().replace(/^"+|"+$/g, "");
    if (!dir || !path.isAbsolute(dir)) continue;
    for (const name of names) {
      const candidate = path.join(dir, name);
      if (seen.has(candidate)) continue;
      if (isExecutableFile(candidate)) {
        seen.add(candidate);
        matches.push(candidate);
      }
    }
  }

  return matches;
}

export function resolveGitExecutable(env: NodeJS.ProcessEnv = process.env): string | undefined {
  const names = process.platform === "win32" ? ["git.exe"] : ["git"];
  return findOnAbsolutePath(names, env)[0];
}

function resolveWindowsNpmCodex(baseDir: string): CodexInvocation | undefined {
  const scope = path.join(baseDir, "node_modules", "@openai");
  const codexDir = path.join(scope, "codex");
  const arch = process.env.PROCESSOR_ARCHITEW6432 || process.env.PROCESSOR_ARCHITECTURE;
  const preferred = arch?.toLowerCase() === "arm64" || process.arch === "arm64" ? "arm64" : "x64";
  for (const target of [preferred, preferred === "arm64" ? "x64" : "arm64"]) {
    const pkg = `codex-win32-${target}`;
    const triple = target === "arm64" ? "aarch64-pc-windows-msvc" : "x86_64-pc-windows-msvc";
    for (const base of [path.join(codexDir, "node_modules", "@openai", pkg), path.join(scope, pkg), codexDir]) {
      const candidate = path.join(base, "vendor", triple, "bin", "codex.exe");
      if (fs.statSync(candidate, { throwIfNoEntry: false })?.isFile()) {
        return { command: candidate, prefixArgs: [] };
      }
    }
  }
  const launcher = path.join(codexDir, "bin", "codex.js");
  if (fs.statSync(launcher, { throwIfNoEntry: false })?.isFile()) {
    return { command: process.execPath, prefixArgs: [launcher] };
  }
  return undefined;
}

export function resolveCodexInvocation(
  config: ServerConfig,
  env: NodeJS.ProcessEnv = process.env
): CodexInvocation {
  const explicit = config.codexCliPath;
  const isWin = process.platform === "win32";

  if (explicit) {
    const lower = explicit.toLowerCase();
    const hasPathSep = /[\\/]/.test(explicit) || path.isAbsolute(explicit);

    if (lower.endsWith(".js") || lower.endsWith(".mjs") || lower.endsWith(".cjs")) {
      return { command: process.execPath, prefixArgs: [path.resolve(explicit)] };
    }
    if (isWin && /\.(cmd|bat|ps1)$/i.test(explicit)) {
      const candidates = hasPathSep ? [path.resolve(explicit)] : findOnAbsolutePath([explicit], env);
      for (const shim of candidates) {
        const invocation = resolveWindowsNpmCodex(path.dirname(shim));
        if (invocation) return invocation;
      }
      throw new Error(`Cannot resolve Codex from "${explicit}". Set CODEX_CLI_PATH to codex.exe or the npm codex.js entry point.`);
    }
    if (hasPathSep) {
      return { command: path.resolve(explicit), prefixArgs: [] };
    }

    if (isWin) {
      const names = path.extname(explicit)
        ? [explicit]
        : [`${explicit}.exe`, `${explicit}.cmd`, `${explicit}.bat`, `${explicit}.ps1`];
      let jsFallback: CodexInvocation | undefined;
      for (const command of findOnAbsolutePath(names, env)) {
        if (/\.exe$/i.test(command)) {
          return { command, prefixArgs: [] };
        }
        if (/\.(cmd|bat|ps1)$/i.test(command)) {
          const invocation = resolveWindowsNpmCodex(path.dirname(command));
          if (invocation?.command.toLowerCase().endsWith("codex.exe")) return invocation;
          jsFallback ??= invocation;
        }
      }
      if (jsFallback) return jsFallback;
      throw new Error(`Cannot resolve Codex from "${explicit}" on absolute PATH. Set CODEX_CLI_PATH to codex.exe or the npm codex.js entry point.`);
    }

    const found = findOnAbsolutePath([explicit], env)[0];
    if (found) return { command: found, prefixArgs: [] };
    throw new Error(`Cannot resolve Codex from "${explicit}" on absolute PATH.`);
  }

  if (isWin) {
    // 1. Standard npm global install on Windows (%APPDATA%\npm\node_modules\@openai\codex\bin\codex.js)
    const appData = env.APPDATA;
    let jsFallback: CodexInvocation | undefined;
    if (appData) {
      const invocation = resolveWindowsNpmCodex(path.join(appData, "npm"));
      if (invocation?.command.toLowerCase().endsWith("codex.exe")) return invocation;
      jsFallback = invocation;
    }

    // 2. Probe absolute PATH entries only (never search cwd) for a native executable or npm shim.
    for (const command of findOnAbsolutePath(["codex.exe", "codex.cmd", "codex.bat", "codex.ps1"], env)) {
      if (/\.exe$/i.test(command)) {
        return { command, prefixArgs: [] };
      }
      if (/\.(cmd|bat|ps1)$/i.test(command)) {
        const invocation = resolveWindowsNpmCodex(path.dirname(command));
        if (invocation?.command.toLowerCase().endsWith("codex.exe")) return invocation;
        jsFallback ??= invocation;
      }
    }

    if (jsFallback) return jsFallback;
    throw new Error("Cannot find Codex on Windows. Set CODEX_CLI_PATH to codex.exe or the npm codex.js entry point.");
  }

  const found = findOnAbsolutePath(["codex"], env)[0];
  return { command: found ?? "codex", prefixArgs: [] };
}

export function getPackageVersion(): string {
  try {
    const __dirname = path.dirname(fileURLToPath(import.meta.url));
    const pkgPath = path.resolve(__dirname, "..", "package.json");
    const raw = fs.readFileSync(pkgPath, "utf8");
    const parsed = JSON.parse(raw) as { version?: unknown };
    if (typeof parsed.version === "string" && parsed.version.trim()) {
      return parsed.version.trim();
    }
  } catch {
    // Fallback below if package.json cannot be read.
  }
  return "1.0.0";
}
