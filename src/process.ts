import path from "node:path";
import { ChildProcess, execFile, spawn } from "node:child_process";
import { setTimeout as sleep } from "node:timers/promises";
import { Readable } from "node:stream";
import { promisify } from "node:util";
import { CodexInvocation } from "./config.js";

const execFileAsync = promisify(execFile);

export interface ChildExit {
  code: number | null;
  signal: NodeJS.Signals | null;
  error?: Error;
}

const EXIT_PIPE_DRAIN_MS = 1500;
const STOP_CLOSE_TIMEOUT_MS = 3000;

export class CodexChild {
  readonly child: ChildProcess;
  readonly closed: Promise<ChildExit>;
  readonly spawnedAt = Date.now();
  private stopOperation?: Promise<void>;
  private exited = false;

  constructor(invocation: CodexInvocation, args: string[], cwd: string) {
    this.child = spawn(invocation.command, [...invocation.prefixArgs, ...args], {
      cwd,
      stdio: ["pipe", "pipe", "pipe"],
      detached: process.platform !== "win32",
      shell: false,
      windowsHide: true,
    });
    this.closed = new Promise((resolve) => {
      let error: Error | undefined;
      let exitCode: number | null = null;
      let exitSignal: NodeJS.Signals | null = null;
      let settled = false;
      let drainTimer: NodeJS.Timeout | undefined;

      const finish = (code: number | null, signal: NodeJS.Signals | null) => {
        if (settled) return;
        settled = true;
        if (drainTimer) clearTimeout(drainTimer);
        resolve({ code, signal, error });
      };

      this.child.on("error", (reason) => {
        error = reason;
      });
      this.child.once("exit", (code, signal) => {
        this.exited = true;
        exitCode = code;
        exitSignal = signal;
        // If a detached descendant inherited stdio pipes, "close" may never fire on its own.
        drainTimer = setTimeout(() => {
          this.destroyPipes();
          finish(exitCode, exitSignal);
        }, EXIT_PIPE_DRAIN_MS);
        drainTimer.unref();
      });
      this.child.once("close", (code, signal) => {
        finish(code ?? exitCode, signal ?? exitSignal);
      });
    });
    this.child.stdin?.on("error", () => {
      // A CLI that rejects its arguments may close stdin before the prompt is delivered.
    });
  }

  private destroyPipes(): void {
    this.child.stdin?.destroy();
    this.child.stdout?.destroy();
    this.child.stderr?.destroy();
  }

  stop(): Promise<void> {
    if (this.stopOperation) return this.stopOperation;
    const operation = this.terminate();
    this.stopOperation = operation;
    void operation.catch(() => {
      if (this.stopOperation === operation) this.stopOperation = undefined;
    });
    return operation;
  }

  private async terminate(): Promise<void> {
    if (this.child.pid !== undefined && !this.exited) {
      if (process.platform === "win32") {
        await stopWindowsTree(this.child.pid, this.spawnedAt);
      } else {
        // POSIX cleanup targets the detached process group rooted at -pid.
        await stopPosixGroup(this.child.pid);
      }
    }
    const drained = await Promise.race([
      this.closed.then(() => true),
      sleep(STOP_CLOSE_TIMEOUT_MS).then(() => false),
    ]);
    if (!drained) {
      this.destroyPipes();
      await Promise.race([this.closed, sleep(250)]);
    }
  }
}

export interface StopPosixGroupDeps {
  kill?: (target: number, signal: NodeJS.Signals | 0) => void;
  findLiveGroupPids?: (pgid: number) => Promise<number[]>;
  wait?: (ms: number) => Promise<void>;
}

async function findLivePosixGroupPids(pgid: number): Promise<number[]> {
  // A reparented zombie can retain the process group ID until its new parent reaps it.
  const { stdout } = await execFileAsync("ps", ["-axo", "pid=,pgid=,stat="], { timeout: 3000 });
  const live: number[] = [];
  for (const line of stdout.split("\n")) {
    const [rawPid, rawGroup, state] = line.trim().split(/\s+/);
    const memberPid = Number(rawPid);
    const group = Number(rawGroup);
    if (Number.isInteger(memberPid) && memberPid > 0 && group === pgid && !state?.startsWith("Z")) {
      live.push(memberPid);
    }
  }
  return live;
}

export async function stopPosixGroup(pid: number, deps: StopPosixGroupDeps = {}): Promise<void> {
  const kill = deps.kill ?? ((target: number, signal: NodeJS.Signals | 0) => {
    process.kill(target, signal);
  });
  const findLiveGroupPids = deps.findLiveGroupPids ?? findLivePosixGroupPids;
  const wait = deps.wait ?? ((ms: number) => sleep(ms));

  function send(target: number, signal: NodeJS.Signals | 0): "sent" | "gone" | "eperm" {
    try {
      kill(target, signal);
      return "sent";
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === "ESRCH") return "gone";
      // macOS/Darwin can return EPERM for kill(-pgid, ...) while group members are exiting/zombied.
      if (code === "EPERM") return "eperm";
      throw error;
    }
  }

  async function signalGroupOrMembers(signal: NodeJS.Signals): Promise<boolean> {
    const outcome = send(-pid, signal);
    if (outcome === "sent") return true;
    if (outcome === "gone") return false;
    const live = await findLiveGroupPids(pid);
    if (live.length === 0) return false;
    for (const memberPid of live) {
      send(memberPid, signal);
    }
    return true;
  }

  if (!(await signalGroupOrMembers("SIGTERM"))) return;
  await wait(300);
  if (!(await signalGroupOrMembers("SIGKILL"))) return;
  for (let attempt = 0; attempt < 20; attempt++) {
    const probe = send(-pid, 0);
    if (probe === "gone") return;
    if (probe === "eperm") {
      const live = await findLiveGroupPids(pid);
      if (live.length === 0) return;
      for (const memberPid of live) {
        send(memberPid, "SIGKILL");
      }
    }
    await wait(50);
  }

  if ((await findLiveGroupPids(pid)).length > 0) {
    throw new Error(`Codex process group ${pid} did not exit`);
  }
}

async function stopWindowsTree(pid: number, spawnedAtMs: number): Promise<void> {
  const system32 = path.join(process.env.SystemRoot || "C:\\Windows", "System32");
  const powershell = path.join(system32, "WindowsPowerShell", "v1.0", "powershell.exe");
  const minCreationMs = Math.max(0, spawnedAtMs - 2000);
  // Keep PID and creation-time pairs and enforce spawn timestamp bounds so PID reuse cannot match older processes.
  const script = `
$ErrorActionPreference = 'Stop'
$root = ${pid}
$minCreation = [DateTimeOffset]::FromUnixTimeMilliseconds(${minCreationMs}).UtcDateTime
$observed = @{}
function Snapshot {
  @(Get-CimInstance Win32_Process -Property ProcessId,ParentProcessId,CreationDate)
}
function Find-LiveTree($processes) {
  $parents = @{}
  $currentRoot = $processes | Where-Object ProcessId -eq $root | Select-Object -First 1
  if ($currentRoot) {
    if ($observed.ContainsKey($root)) {
      if ($observed[$root] -eq $currentRoot.CreationDate) { $parents[$root] = $true }
    } elseif ($currentRoot.CreationDate.ToUniversalTime() -ge $minCreation) {
      $observed[$root] = $currentRoot.CreationDate
      $parents[$root] = $true
    }
  }
  foreach ($p in $processes) {
    $id = [int]$p.ProcessId
    if ($observed.ContainsKey($id) -and $observed[$id] -eq $p.CreationDate) { $parents[$id] = $true }
  }
  do {
    $added = $false
    foreach ($p in $processes) {
      $id = [int]$p.ProcessId
      if ($parents.ContainsKey([int]$p.ParentProcessId) -and !$parents.ContainsKey($id)) {
        $parents[$id] = $true
        $added = $true
      }
    }
  } while ($added)
  foreach ($p in $processes) {
    $id = [int]$p.ProcessId
    if ($parents.ContainsKey($id) -and (!$observed.ContainsKey($id) -or $observed[$id] -eq $p.CreationDate)) {
      $observed[$id] = $p.CreationDate
      $p
    }
  }
}
$before = @(Find-LiveTree (Snapshot))
if ($before | Where-Object ProcessId -eq $root) {
  $taskkill = Join-Path $env:SystemRoot 'System32/taskkill.exe'
  try { $null = & $taskkill /PID $root /T /F 2>&1 } catch {}
}
for ($i = 0; $i -lt 6; $i++) {
  $live = @(Find-LiveTree (Snapshot))
  if ($live.Count -eq 0) { exit 0 }
  foreach ($p in $live) {
    Stop-Process -Id $p.ProcessId -Force -ErrorAction SilentlyContinue
  }
  Start-Sleep -Milliseconds 100
}
if (@(Find-LiveTree (Snapshot)).Count -eq 0) { exit 0 }
throw "Codex process tree $root did not exit"
`;
  await execFileAsync(powershell, [
    "-NoLogo", "-NoProfile", "-NonInteractive", "-EncodedCommand",
    Buffer.from(script, "utf16le").toString("base64"),
  ], { timeout: 12000, windowsHide: true });
}

export function readLines(
  stream: Readable | null,
  onLine: (line: string) => void,
  onChunk?: (chunk: string) => void
): void {
  if (!stream) return;
  let pending = "";
  let oversized = false;
  const maxLineLength = 4 * 1024 * 1024;

  stream.setEncoding("utf8");
  stream.on("data", (chunk: string) => {
    onChunk?.(chunk);
    const lines = chunk.split("\n");
    for (let i = 0; i < lines.length; i++) {
      if (!oversized) {
        if (pending.length + lines[i].length <= maxLineLength) pending += lines[i];
        else oversized = true;
      }
      if (i < lines.length - 1) {
        if (!oversized) onLine(pending.replace(/\r$/, ""));
        pending = "";
        oversized = false;
      }
    }
  });
  stream.once("end", () => {
    if (!oversized && pending) onLine(pending.replace(/\r$/, ""));
  });
}
