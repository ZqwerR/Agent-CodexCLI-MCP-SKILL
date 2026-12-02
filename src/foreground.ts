import { execFile, spawn } from "node:child_process";
import { randomBytes, timingSafeEqual } from "node:crypto";
import { once } from "node:events";
import fs from "node:fs";
import net, { type AddressInfo, type Socket } from "node:net";
import path from "node:path";
import { promisify } from "node:util";
import { findOnAbsolutePath } from "./config.js";
import { isBenignConfigWarning } from "./guards.js";
import {
  asOptionalNumber, extractChangedPaths, extractErrorDiagnostic, extractMessageText, type ParsedLineOutcome,
} from "./jsonl.js";
import type { CompletedTaskSummary } from "./runner.js";

export interface ForegroundLaunchSpec {
  handshakePath: string;
  title: string;
  viewerScriptPath: string;
  nodePath: string;
}

export type ForegroundLauncher = (spec: ForegroundLaunchSpec) => Promise<boolean> | boolean;

const execFileAsync = promisify(execFile);

export function canLaunchForegroundTerminal(env = process.env, platform = process.platform): boolean {
  if (env.CI === "1" || env.CI?.toLowerCase() === "true") return false;
  if (platform === "linux") return Boolean(env.DISPLAY || env.WAYLAND_DISPLAY);
  return platform === "win32" || platform === "darwin";
}

function spawnTerminal(command: string, args: string[], env: NodeJS.ProcessEnv): Promise<boolean> {
  return new Promise((resolve) => {
    const child = spawn(command, args, { detached: true, windowsHide: false, stdio: "ignore", env });
    let timer: NodeJS.Timeout | undefined;
    const settle = (launched: boolean) => {
      clearTimeout(timer);
      child.off("exit", onExit);
      child.unref();
      resolve(launched);
    };
    const onExit = (code: number | null) => settle(code === 0);
    child.once("exit", onExit);
    child.once("error", () => settle(false));
    child.once("spawn", () => {
      timer = setTimeout(() => settle(true), 200).unref();
    });
  });
}

function powerShellQuote(value: string): string {
  return `'${value.replace(/['\u2018-\u201b]/g, "$&$&")}'`;
}

function powerShellArgs(script: string): string[] {
  return [
    "-NoLogo", "-NoProfile", "-ExecutionPolicy", "Bypass", "-EncodedCommand",
    Buffer.from(script, "utf16le").toString("base64"),
  ];
}

export function quoteWindowsArg(arg: string): string {
  if (arg && !/[\s"]/.test(arg)) return arg;
  // Escape literal quotes and double backslashes that precede a closing quote.
  const escaped = arg.replace(/(\\*)"/g, '$1$1\\"').replace(/\\+$/, "$&$&");
  return `"${escaped}"`;
}

export function formatWindowsArguments(args: readonly string[]): string {
  return args.map(quoteWindowsArg).join(" ");
}

function isAbsoluteWindowsPath(dir: string): boolean {
  // A single leading slash is relative to the current drive.
  return path.win32.isAbsolute(dir) && path.win32.parse(dir).root.length > 1;
}

function windowsExecutableExists(candidate: string): boolean {
  // lstat inspects WindowsApps aliases without following their protected targets.
  try {
    if (fs.lstatSync(candidate).isDirectory()) return false;
    fs.accessSync(candidate);
    return true;
  } catch {
    return false;
  }
}

interface WindowsForegroundLaunch {
  launcherPowerShell: string;
  command: string;
  args: string[];
}

export function planWindowsForegroundLaunches(
  spec: ForegroundLaunchSpec,
  env: NodeJS.ProcessEnv = process.env,
  existsSync: (candidate: string) => boolean = windowsExecutableExists,
): WindowsForegroundLaunch[] {
  const pathDirs = (env.PATH ?? env.Path ?? "").split(";")
    .map((entry) => entry.trim().replace(/^"+|"+$/g, ""))
    .filter(isAbsoluteWindowsPath);
  const findOnPath = (name: string) => pathDirs.map((dir) => path.win32.join(dir, name)).find(existsSync);
  const systemPowerShell = path.win32.join(
    env.SystemRoot || "C:\\Windows", "System32", "WindowsPowerShell", "v1.0", "powershell.exe",
  );
  const shells = [
    findOnPath("pwsh.exe"),
    findOnPath("powershell.exe"),
    existsSync(systemPowerShell) ? systemPowerShell : undefined,
  ];

  let terminal = findOnPath("wt.exe");
  if (!terminal && env.LOCALAPPDATA && isAbsoluteWindowsPath(env.LOCALAPPDATA)) {
    const alias = path.win32.join(env.LOCALAPPDATA, "Microsoft", "WindowsApps", "wt.exe");
    if (existsSync(alias)) terminal = alias;
  }

  const title = spec.title.replace(/[;\p{Cc}]+/gu, " ").trim() || "Codex";
  const viewerArgs = [spec.nodePath, spec.viewerScriptPath, spec.handshakePath];
  const args = powerShellArgs([
    "try { chcp 65001 > $null } catch {}",
    "[Console]::InputEncoding = [System.Text.UTF8Encoding]::new($false)",
    "[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)",
    `$Host.UI.RawUI.WindowTitle = ${powerShellQuote(title)}`,
    `& ${viewerArgs.map(powerShellQuote).join(" ")}`,
  ].join("\n"));
  const seenShells = new Set<string>();
  const candidates: WindowsForegroundLaunch[] = [];
  for (const launcherPowerShell of shells) {
    if (!launcherPowerShell) continue;
    const key = launcherPowerShell.toLowerCase();
    if (seenShells.has(key)) continue;
    seenShells.add(key);

    if (terminal) {
      candidates.push({
        launcherPowerShell,
        command: terminal,
        args: ["-w", "new", "new-tab", "--title", title, "--", launcherPowerShell, ...args],
      });
    }
    candidates.push({ launcherPowerShell, command: launcherPowerShell, args });
  }
  return candidates;
}

export async function defaultForegroundLauncher(spec: ForegroundLaunchSpec, env = process.env): Promise<boolean> {
  if (!canLaunchForegroundTerminal(env)) return false;
  try {
    if (process.platform === "win32") {
      const candidates = planWindowsForegroundLaunches(spec, env);
      // Shell execution starts the console independently with its own input and output handles.
      for (const { launcherPowerShell, command, args } of candidates) {
        const launch = [
          "$ErrorActionPreference = 'Stop'",
          "$startInfo = [System.Diagnostics.ProcessStartInfo]::new()",
          `$startInfo.FileName = ${powerShellQuote(command)}`,
          `$startInfo.Arguments = ${powerShellQuote(formatWindowsArguments(args))}`,
          "$startInfo.UseShellExecute = $true",
          "$proc = [System.Diagnostics.Process]::Start($startInfo)",
          "if ($proc) {",
          "  try {",
          "    if ($proc.WaitForExit(300) -and $proc.ExitCode -ne 0) { exit $proc.ExitCode }",
          "  } finally {",
          "    $proc.Dispose()",
          "  }",
          "}",
        ].join("\n");
        try {
          await execFileAsync(launcherPowerShell, powerShellArgs(launch), { windowsHide: true, env, timeout: 5000 });
          return true;
        } catch {
          // Try the next terminal when shell execution fails.
        }
      }
      return false;
    }

    const viewerArgs = [spec.nodePath, spec.viewerScriptPath, spec.handshakePath];
    const quotedCommand = viewerArgs.map((arg) => "'" + arg.replace(/'/g, "'\\''") + "'").join(" ");
    if (process.platform === "darwin") {
      const command = `${quotedCommand}; exit`.replace(/\\/g, "\\\\").replace(/"/g, '\\"');
      return await spawnTerminal("/usr/bin/osascript", [
        "-e", 'tell application "Terminal"',
        "-e", `do script "${command}"`,
        "-e", "activate",
        "-e", "end tell",
      ], env);
    }

    for (const name of ["x-terminal-emulator", "gnome-terminal", "konsole", "xfce4-terminal", "kitty", "alacritty", "xterm"]) {
      const terminal = findOnAbsolutePath([name], env)[0];
      if (!terminal) continue;
      const args = name === "gnome-terminal" ? ["--", ...viewerArgs]
        : name === "xfce4-terminal" ? ["-e", quotedCommand]
        : ["-e", ...viewerArgs];
      if (await spawnTerminal(terminal, args, env)) return true;
    }
  } catch {
    // Foreground display is optional on every platform.
  }
  return false;
}

export interface ViewerHandshake {
  port: number;
  token: string;
  title: string;
  autoClose: boolean;
  autoCloseDelaySeconds: number;
}

type LineKind = "header" | "session" | "agent" | "command" | "command_error" | "files" | "error" | "rate_limit";
type Completion = Pick<CompletedTaskSummary,
  "status" | "elapsed_ms" | "token_usage" | "changed_files" | "final_message" | "log_path" | "error">;

export type ViewerFrame =
  | { type: "line"; kind: LineKind; text: string }
  | { type: "done"; status: Completion["status"]; summary: string; autoClose: boolean; autoCloseDelaySeconds: number };

interface SessionOptions extends Pick<ViewerHandshake, "title" | "autoClose" | "autoCloseDelaySeconds"> {
  handshakePath: string;
  onEarlyClose: () => void;
}

interface TaskHeader {
  id: string;
  mode: string;
  cwd: string;
  model?: string;
  reasoningEffort?: string;
  sandbox?: string;
  prompt?: string;
}

interface BufferedFrame {
  data: string;
  bytes: number;
  agentMessage?: string;
}

const LOOPBACK = "127.0.0.1";
const MAX_BUFFER_BYTES = 128 * 1024;
const MAX_BUFFER_FRAMES = 500;
const CONNECT_GRACE_MS = 10_000;
const AUTH_TIMEOUT_MS = 3_000;
const SEND_TIMEOUT_MS = 2_000;

function encodeFrame(frame: ViewerFrame): string {
  return JSON.stringify(frame) + "\n";
}

function formatCommandSummary(command: string, maxLen = 220): string {
  const summary = command.replace(/\s+/g, " ").trim();
  return summary.length > maxLen ? summary.slice(0, maxLen - 1) + "…" : summary;
}

export class ForegroundSession {
  private readonly server = net.createServer((socket) => this.accept(socket));
  private readonly token = randomBytes(32).toString("hex");
  private readonly buffered: BufferedFrame[] = [];
  private bufferedBytes = 0;
  private hasHandshake = false;
  private socket?: Socket;
  private viewerConnected = false;
  private graceTimer?: NodeJS.Timeout;
  private authTimer?: NodeJS.Timeout;
  private sendTimer?: NodeJS.Timeout;
  private lastAgentMessage?: string;
  private completion?: Completion;
  private closing = false;
  private resolveClosed!: () => void;
  readonly closed = new Promise<void>((resolve) => { this.resolveClosed = resolve; });

  private constructor(private readonly options: SessionOptions) {}

  static async start(options: SessionOptions): Promise<ForegroundSession> {
    const session = new ForegroundSession(options);
    const listening = once(session.server, "listening");
    try {
      session.server.listen(0, LOOPBACK).unref();
      await listening;
      session.server.on("error", () => { void session.close(); });
      const { port } = session.server.address() as AddressInfo;
      const { handshakePath, title, autoClose, autoCloseDelaySeconds } = options;
      const handshake: ViewerHandshake = { port, token: session.token, title, autoClose, autoCloseDelaySeconds };
      const handle = await fs.promises.open(handshakePath, "wx", 0o600);
      session.hasHandshake = true;
      try {
        await handle.writeFile(JSON.stringify(handshake), "utf8");
      } finally {
        await handle.close();
      }
      session.graceTimer = setTimeout(() => { void session.close(); }, CONNECT_GRACE_MS).unref();
      return session;
    } catch (error) {
      await session.close();
      throw error;
    }
  }

  writeHeader(task: TaskHeader): void {
    const prompt = task.prompt?.replace(/\s+/g, " ").trim() || "(none)";
    this.line("header", [
      `Task: ${task.id}`,
      `Mode: ${task.mode}`,
      `CWD: ${task.cwd}`,
      `Model: ${task.model ?? "(inherited)"} | Effort: ${task.reasoningEffort ?? "(inherited)"}`,
      `Sandbox: ${task.sandbox ?? "(saved session permissions)"}`,
      `Prompt: ${prompt.length > 240 ? prompt.slice(0, 239) + "…" : prompt}`,
    ].join("\n"));
  }

  handleJsonlEvent(outcome: ParsedLineOutcome): void {
    if (this.closing || this.completion) return;
    const { event, rateLimited, rateLimitReason } = outcome;
    if (rateLimited || event?.type === "rate_limited") {
      this.line("rate_limit", `[Rate limit] ${rateLimitReason || (event && extractErrorDiagnostic(event)) || "Quota or rate limit reached"}`);
      return;
    }
    if (!event) return;
    if (event.type === "thread.started" && outcome.sessionId) this.line("session", `[Session] ${outcome.sessionId}`);

    const item = event.item && typeof event.item === "object" ? event.item as Record<string, unknown> : undefined;
    if (event.type === "error" || event.type === "turn.failed" || item?.type === "error") {
      const diagnostic = event.type === "error" || event.type === "turn.failed" ? event : item!;
      const message = extractErrorDiagnostic(diagnostic) || JSON.stringify(diagnostic);
      if (!isBenignConfigWarning(message)) this.line("error", `[Error] ${message}`);
      return;
    }
    if (!item) return;

    if (event.type === "item.started" && item.type === "command_execution" && typeof item.command === "string") {
      this.line("command", `[Cmd] ${formatCommandSummary(item.command)}`);
    }
    if (event.type !== "item.completed") return;
    if (item.type === "agent_message") {
      const message = extractMessageText(item);
      if (message.trim()) this.line("agent", `[Codex]\n${message}`, message);
    } else if (item.type === "command_execution" && typeof item.command === "string") {
      const code = asOptionalNumber(item.exit_code);
      const failed = code !== undefined && code !== 0;
      const output = [item.aggregated_output, item.output, item.stderr, item.stdout]
        .find((value): value is string => typeof value === "string" && Boolean(value.trim()))?.trim();
      const tail = failed && output
        ? `\n${output.length > 600 ? "…" + output.slice(-599) : output}` : "";
      this.line(failed ? "command_error" : "command",
        `[Cmd exit=${code ?? "?"}] ${formatCommandSummary(item.command)}${tail}`);
    } else if (item.type === "file_change") {
      const paths = extractChangedPaths(item);
      if (paths.length) this.line("files", `[Files] ${paths.join(", ")}`);
    }
  }

  handleStderrLine(rateLimitDiagnostic: string): void {
    this.line("rate_limit", `[Rate limit] ${rateLimitDiagnostic}`);
  }

  finish(summary: Completion): Promise<void> {
    if (!this.closing && !this.completion) {
      this.completion = summary;
      if (this.viewerConnected) this.sendCompletion();
      // A fast task can finish before its terminal has started. The grace timer bounds this wait.
    }
    return this.closed;
  }

  closeIfUnconnected(): void {
    if (!this.viewerConnected) void this.close();
  }

  close(): Promise<void> {
    if (this.closing) return this.closed;
    this.closing = true;
    clearTimeout(this.graceTimer);
    clearTimeout(this.authTimer);
    clearTimeout(this.sendTimer);
    this.socket?.destroy();
    this.buffered.length = 0;
    const serverClosed = new Promise<void>((resolve) => this.server.close(() => resolve()));
    const handshakeRemoved = this.hasHandshake
      ? fs.promises.unlink(this.options.handshakePath).catch(() => {}) : undefined;
    void Promise.all([serverClosed, handshakeRemoved]).then(() => this.resolveClosed());
    return this.closed;
  }

  private accept(socket: Socket): void {
    socket.on("error", () => socket.destroy());
    if (this.closing || this.socket) {
      socket.destroy();
      return;
    }
    this.socket = socket;
    socket.unref();
    socket.setEncoding("utf8");
    this.authTimer = setTimeout(() => socket.destroy(), AUTH_TIMEOUT_MS).unref();
    socket.once("end", () => {
      if (this.viewerConnected && !this.completion) socket.destroy();
    });
    socket.once("close", () => {
      clearTimeout(this.authTimer);
      this.socket = undefined;
      if (this.viewerConnected && !this.closing) {
        void this.close();
        if (!this.completion) this.options.onEarlyClose();
      }
    });

    let input = "";
    const authenticate = (chunk: string) => {
      const newline = chunk.indexOf("\n");
      const firstLine = newline < 0 ? chunk : chunk.slice(0, newline);
      if (input.length + firstLine.length > 512) {
        socket.destroy();
        return;
      }
      input += firstLine;
      if (newline < 0) return;
      socket.off("data", authenticate);
      if (!this.validAuth(input)) {
        socket.destroy();
        return;
      }

      clearTimeout(this.authTimer);
      clearTimeout(this.graceTimer);
      this.viewerConnected = true;
      socket.cork();
      for (const frame of this.buffered) {
        socket.write(frame.data);
        if (frame.agentMessage !== undefined) this.lastAgentMessage = frame.agentMessage;
      }
      socket.uncork();
      this.buffered.length = 0;
      this.bufferedBytes = 0;
      if (this.completion) this.sendCompletion();
    };
    socket.on("data", authenticate);
  }

  private validAuth(input: string): boolean {
    try {
      const auth = JSON.parse(input);
      if (auth?.type !== "auth" || typeof auth.token !== "string") return false;
      const token = Buffer.from(auth.token, "utf8");
      return token.length === this.token.length && timingSafeEqual(token, Buffer.from(this.token, "utf8"));
    } catch {
      return false;
    }
  }

  private line(kind: LineKind, text: string, agentMessage?: string): void {
    if (this.closing || this.completion) return;
    if (this.viewerConnected) {
      // Do not let a stalled terminal build an unbounded write queue.
      if (this.socket && this.socket.writableLength < MAX_BUFFER_BYTES) {
        this.socket.write(encodeFrame({ type: "line", kind, text }));
        if (agentMessage !== undefined) this.lastAgentMessage = agentMessage;
      }
      return;
    }

    const data = encodeFrame({ type: "line", kind, text });
    const bytes = Buffer.byteLength(data);
    if (bytes > MAX_BUFFER_BYTES) return;
    while (this.buffered.length >= MAX_BUFFER_FRAMES || this.bufferedBytes + bytes > MAX_BUFFER_BYTES) {
      // Keep the first frame (the task header) when dropping older output, if the new frame fits alongside it.
      const index = this.buffered.length > 1 && this.buffered[0].bytes + bytes <= MAX_BUFFER_BYTES ? 1 : 0;
      this.bufferedBytes -= this.buffered.splice(index, 1)[0].bytes;
    }
    this.buffered.push({ data, bytes, agentMessage });
    this.bufferedBytes += bytes;
  }

  private sendCompletion(): void {
    const socket = this.socket;
    if (!socket || !this.completion) {
      void this.close();
      return;
    }
    const { autoClose, autoCloseDelaySeconds } = this.options;
    const summary = formatCompletion(this.completion, this.lastAgentMessage);
    this.sendTimer = setTimeout(() => { void this.close(); }, SEND_TIMEOUT_MS).unref();
    socket.end(encodeFrame({ type: "done", status: this.completion.status, summary, autoClose, autoCloseDelaySeconds }));
    socket.destroySoon();
  }
}

function formatCompletion(task: Completion, lastAgentMessage?: string): string {
  const tokens = Object.entries(task.token_usage ?? {}).flatMap(([name, count]) =>
    count === undefined ? [] : [`${name.replace(/_tokens$/, "").replaceAll("_", " ")} ${count}`]
  );
  const lines = [
    "── Codex task finished ──",
    `Status: ${task.status}`,
    `Elapsed: ${(task.elapsed_ms / 1000).toFixed(1)}s`,
    `Tokens: ${tokens.join(", ") || "(unavailable)"}`,
    `Changed files: ${task.changed_files?.join(", ") || "(none)"}`,
  ];
  if (task.error) lines.push(`Error: ${task.error}`);
  if (task.final_message && task.final_message.trim() !== lastAgentMessage?.trim()) {
    lines.push(`Final message:\n${task.final_message}`);
  }
  lines.push(`Log path: ${task.log_path}`);
  return lines.join("\n");
}
