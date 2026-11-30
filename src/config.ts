import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

export type SandboxMode = "danger-full-access" | "read-only" | "workspace-write";

export interface UserConfigFile {
  defaultForeground?: boolean;
  foregroundAutoClose?: boolean;
  foregroundAutoCloseDelaySeconds?: number;
  foregroundCloseCancelsTask?: boolean;
  defaultSandbox?: SandboxMode;
  defaultModel?: string;
  defaultReasoningEffort?: string;
  defaultWaitSeconds?: number;
  defaultPollWaitSeconds?: number;
  disableResetCardGuard?: boolean;
  maxTasks?: number;
  maxConcurrentTasks?: number;
  maxLogFiles?: number;
  logDir?: string;
  codexCliPath?: string;
  extraRateLimitPatterns?: string[];
}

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

function readInteger(value: unknown, min: number, max: number): number | undefined {
  if (typeof value !== "number" || !Number.isInteger(value)) return undefined;
  return Math.min(max, Math.max(min, value));
}

function parseBoundedInt(raw: string | undefined, fallback: number, min: number, max: number): number {
  return readInteger(Number.parseInt(raw ?? "", 10), min, max) ?? fallback;
}

function readString(value: unknown): string | undefined {
  return typeof value === "string" && !value.includes("\0") ? value.trim() || undefined : undefined;
}

function readSandboxMode(value: unknown): SandboxMode | undefined {
  const mode = readString(value) as SandboxMode | undefined;
  return mode && VALID_SANDBOX_MODES.has(mode) ? mode : undefined;
}

function readBoolean(value: unknown): boolean | undefined {
  return typeof value === "boolean" ? value : undefined;
}

function readPatterns(values: unknown[]): string[] {
  return values.map(readString).filter((value) => value !== undefined);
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

export function resolveConfigPath(env: NodeJS.ProcessEnv = process.env): string | undefined {
  const explicit = env.CODEX_CONFIG_PATH?.trim();
  if (explicit) return path.resolve(explicit);

  let base: string | undefined;
  if (process.platform === "win32") {
    base = env.APPDATA?.trim() || env.LOCALAPPDATA?.trim();
  } else {
    const xdg = env.XDG_CONFIG_HOME?.trim();
    const home = env.HOME?.trim();
    if (xdg && path.isAbsolute(xdg)) {
      base = xdg;
    } else if (home && path.isAbsolute(home)) {
      base = path.join(home, ".config");
    } else if (env === process.env) {
      try {
        const systemHome = os.homedir();
        if (path.isAbsolute(systemHome)) base = path.join(systemHome, ".config");
      } catch {
        return undefined;
      }
    }
  }
  return base ? path.join(base, "agent-codexcli", "config.json") : undefined;
}

function sanitizeUserConfig(data: unknown): UserConfigFile {
  if (!data || typeof data !== "object" || Array.isArray(data)) return {};
  const raw = data as Record<string, unknown>;
  const config: UserConfigFile = {
    defaultForeground: readBoolean(raw.defaultForeground),
    foregroundAutoClose: readBoolean(raw.foregroundAutoClose),
    foregroundAutoCloseDelaySeconds: readInteger(raw.foregroundAutoCloseDelaySeconds, 0, 60),
    foregroundCloseCancelsTask: readBoolean(raw.foregroundCloseCancelsTask),
    defaultSandbox: readSandboxMode(raw.defaultSandbox),
    defaultModel: readString(raw.defaultModel),
    defaultReasoningEffort: readString(raw.defaultReasoningEffort),
    defaultWaitSeconds: readInteger(raw.defaultWaitSeconds, 0, 600),
    defaultPollWaitSeconds: readInteger(raw.defaultPollWaitSeconds, 0, 600),
    disableResetCardGuard: readBoolean(raw.disableResetCardGuard),
    maxTasks: readInteger(raw.maxTasks, 5, 500),
    maxConcurrentTasks: readInteger(raw.maxConcurrentTasks, 1, 50),
    maxLogFiles: readInteger(raw.maxLogFiles, 0, 10000),
    logDir: readString(raw.logDir),
    codexCliPath: readString(raw.codexCliPath),
    extraRateLimitPatterns: Array.isArray(raw.extraRateLimitPatterns)
      ? readPatterns(raw.extraRateLimitPatterns)
      : undefined,
  };
  return Object.fromEntries(Object.entries(config).filter(([, value]) => value !== undefined));
}

export function loadUserConfigFileStrict(configPath: string): { exists: boolean; config: UserConfigFile } {
  try {
    const raw = fs.readFileSync(configPath, "utf8");
    const data: unknown = JSON.parse(raw.replace(/^\uFEFF/, ""));
    if (!data || typeof data !== "object" || Array.isArray(data)) throw new Error("Expected a JSON object.");
    return { exists: true, config: sanitizeUserConfig(data) };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT" && !fs.lstatSync(configPath, { throwIfNoEntry: false })) {
      return { exists: false, config: {} };
    }
    throw new Error(`Cannot read config file "${configPath}": ${(error as Error).message}`, { cause: error });
  }
}

export function readUserConfigFile(configPath: string | undefined): UserConfigFile {
  if (!configPath) return {};
  try {
    return loadUserConfigFileStrict(configPath).config;
  } catch {
    return {};
  }
}

export function writeUserConfigFile(configPath: string, data: UserConfigFile): void {
  let targetPath = configPath;
  if (fs.lstatSync(configPath, { throwIfNoEntry: false })?.isSymbolicLink()) {
    try {
      targetPath = fs.realpathSync(configPath);
    } catch (error) {
      throw new Error(`Cannot resolve config symlink "${configPath}": ${(error as Error).message}`, { cause: error });
    }
  }
  const directory = path.dirname(targetPath);
  fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
  const temporaryDir = fs.mkdtempSync(path.join(directory, ".config-"));
  const temporaryFile = path.join(temporaryDir, "config.json");
  try {
    fs.writeFileSync(temporaryFile, `${JSON.stringify(sanitizeUserConfig(data), null, 2)}\n`, { mode: 0o600 });
    fs.renameSync(temporaryFile, targetPath);
  } finally {
    fs.rmSync(temporaryDir, { recursive: true, force: true });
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

export function loadConfig(
  env: NodeJS.ProcessEnv = process.env,
  file = readUserConfigFile(resolveConfigPath(env)),
): ServerConfig {
  const logDir = readString(env.CODEX_LOG_DIR) ?? file.logDir;

  return {
    defaultModel: env.CODEX_DEFAULT_MODEL === undefined ? file.defaultModel : readString(env.CODEX_DEFAULT_MODEL),
    defaultReasoningEffort: env.CODEX_DEFAULT_REASONING_EFFORT === undefined
      ? file.defaultReasoningEffort : readString(env.CODEX_DEFAULT_REASONING_EFFORT),
    defaultSandbox: readSandboxMode(env.CODEX_DEFAULT_SANDBOX) ?? file.defaultSandbox ?? "workspace-write",
    disableResetCardGuard: parseBooleanSetting(env.CODEX_DISABLE_RESET_CARD_GUARD, file.disableResetCardGuard ?? false),
    defaultWaitSeconds: parseBoundedInt(env.CODEX_DEFAULT_WAIT_SECONDS, file.defaultWaitSeconds ?? 300, 0, 600),
    defaultPollWaitSeconds: parseBoundedInt(env.CODEX_DEFAULT_POLL_WAIT_SECONDS, file.defaultPollWaitSeconds ?? 180, 0, 600),
    defaultForeground: parseBooleanSetting(env.CODEX_FOREGROUND, file.defaultForeground ?? true),
    foregroundAutoClose: parseBooleanSetting(env.CODEX_FOREGROUND_AUTO_CLOSE, file.foregroundAutoClose ?? false),
    foregroundAutoCloseDelaySeconds: parseBoundedInt(
      env.CODEX_FOREGROUND_AUTO_CLOSE_DELAY_SECONDS, file.foregroundAutoCloseDelaySeconds ?? 8, 0, 60
    ),
    foregroundCloseCancelsTask: parseBooleanSetting(env.CODEX_FOREGROUND_CLOSE_CANCELS_TASK, file.foregroundCloseCancelsTask ?? true),
    maxTasks: parseBoundedInt(env.CODEX_MAX_TASKS, file.maxTasks ?? 50, 5, 500),
    maxConcurrentTasks: parseBoundedInt(env.CODEX_MAX_CONCURRENT_TASKS, file.maxConcurrentTasks ?? 8, 1, 50),
    maxLogFiles: parseBoundedInt(env.CODEX_MAX_LOG_FILES, file.maxLogFiles ?? 100, 0, 10000),
    logDir: logDir === undefined ? defaultLogDir(env) : path.resolve(logDir),
    codexCliPath: env.CODEX_CLI_PATH === undefined ? file.codexCliPath : readString(env.CODEX_CLI_PATH),
    extraRateLimitPatterns: env.CODEX_EXTRA_RATE_LIMIT_PATTERNS === undefined
      ? file.extraRateLimitPatterns ?? [] : readPatterns(env.CODEX_EXTRA_RATE_LIMIT_PATTERNS.split(",")),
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
