import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { finished } from "node:stream/promises";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import {
  CodexInvocation,
  SandboxMode,
  ServerConfig,
  resolveCodexInvocation,
} from "./config.js";
import { canLaunchForegroundTerminal, defaultForegroundLauncher, ForegroundSession, type ForegroundLauncher } from "./foreground.js";
import { detectRateLimit, isBenignConfigWarning, validatePromptNoResetCard } from "./guards.js";
import { captureGitSnapshot, collectGitSummary, findGitRoot, GitSnapshot } from "./git.js";
import { CodexEventAccumulator, TokenUsage } from "./jsonl.js";
import { ChildExit, CodexChild, readLines } from "./process.js";

export type TaskStatus = "running" | "completed" | "failed" | "rate_limited" | "cancelled";
export type RunMode = "exec" | "resume" | "review";

export interface RunCodexOptions {
  prompt: string;
  cwd: string;
  sessionId?: string;
  sandbox?: SandboxMode;
  model?: string;
  reasoningEffort?: string;
  waitSeconds?: number;
  foreground?: boolean;
  worktree?: boolean;
  addDirs?: string[];
  images?: string[];
  skipGitRepoCheck?: boolean;
}

export interface ReviewCodexOptions {
  cwd: string;
  prompt?: string;
  uncommitted?: boolean;
  base?: string;
  commit?: string;
  title?: string;
  sandbox?: SandboxMode;
  model?: string;
  reasoningEffort?: string;
  waitSeconds?: number;
  foreground?: boolean;
  worktree?: boolean;
  skipGitRepoCheck?: boolean;
}

export type SteerMode = "interrupt" | "queue";

export interface SteerCodexOptions {
  prompt: string;
  taskId?: string;
  sessionId?: string;
  mode?: SteerMode;
  cwd?: string;
  sandbox?: SandboxMode;
  model?: string;
  reasoningEffort?: string;
  waitSeconds?: number;
  foreground?: boolean;
  worktree?: boolean;
  images?: string[];
  skipGitRepoCheck?: boolean;
  queueResume?: boolean;
}

export type SteerInterruptResult = TaskSummary & {
  steer_mode: "interrupt";
  interrupted_task_id?: string;
  reused_session: boolean;
  steer_note?: string;
};

export interface SteerQueueResult {
  steer_mode: "queue";
  status: "queued" | "failed" | "rate_limited";
  task_id?: string;
  session_id: string;
  cwd: string;
  exit_code: number | null;
  stdout?: string;
  stderr?: string;
  rate_limited: boolean;
  error?: string;
  next_hint: string;
}

export type SteerResult = SteerInterruptResult | SteerQueueResult;

export interface RunningTaskSummary {
  task_id: string;
  status: "running";
  session_id?: string;
  elapsed_ms: number;
  stopping?: true;
  new_messages?: string[];
}

export interface CompletedTaskSummary {
  task_id: string;
  mode: RunMode;
  status: Exclude<TaskStatus, "running">;
  session_id?: string;
  cwd: string;
  model?: string;
  reasoning_effort?: string;
  sandbox?: SandboxMode;
  elapsed_ms: number;
  rate_limited: boolean;
  rate_limit_reason?: string;
  final_message?: string;
  new_messages?: string[];
  changed_files?: string[];
  git_diff_stat?: string;
  token_usage?: TokenUsage;
  recent_output?: string;
  last_activity: string;
  event_count: number;
  exit_code?: number | null;
  error?: string;
  log_path: string;
  next_hint?: string;
}

export type TaskSummary = RunningTaskSummary | CompletedTaskSummary;

export interface BuiltCommand {
  mode: RunMode;
  args: string[];
  stdinPrompt?: string;
}

export function tomlQuote(value: string): string {
  return JSON.stringify(value);
}

interface CommandOptions {
  mode: RunMode;
  cwd: string;
  foreground?: boolean;
  model?: string;
  reasoningEffort?: string;
  sandbox?: SandboxMode;
  prompt?: string;
  sessionId?: string;
  worktree?: boolean;
  addDirs?: string[];
  images?: string[];
  skipGitRepoCheck?: boolean;
  uncommitted?: boolean;
  base?: string;
  commit?: string;
  title?: string;
}

export function buildCodexArgs(params: CommandOptions & { lastMessagePath: string }): BuiltCommand {
  assertArgv([
    params.cwd, params.model, params.reasoningEffort, params.lastMessagePath, params.sessionId,
    params.base, params.commit, params.title, ...(params.addDirs ?? []), ...(params.images ?? []),
  ]);
  if (params.worktree && params.mode !== "exec") {
    throw new Error(`worktree is only supported for new exec sessions, not ${params.mode}.`);
  }
  const commonTail = [
    "--json",
    "--disable",
    "unbounded_connection_retries",
  ];
  if (params.model) {
    commonTail.push(`--model=${params.model}`);
  }
  if (params.reasoningEffort) {
    commonTail.push("-c", `model_reasoning_effort=${tomlQuote(params.reasoningEffort)}`);
  }

  if (params.mode === "resume") {
    if (!params.sessionId) {
      throw new Error("session_id is required for resume mode");
    }
    if (params.addDirs?.length) throw new Error("add_dirs is only supported for new exec sessions.");
    if (params.images?.some((image) => image.includes(","))) {
      throw new Error("Codex resume does not support image paths containing commas.");
    }
    const args: string[] = [
      "exec", "-C", params.cwd,
      "resume",
      ...commonTail,
    ];
    if (params.sandbox) {
      args.push("-c", `sandbox_mode=${tomlQuote(params.sandbox)}`);
    }
    if (params.skipGitRepoCheck !== false) args.push("--skip-git-repo-check");
    if (params.images) {
      for (const img of params.images) {
        args.push(`--image=${img}`);
      }
    }
    args.push("-o", params.lastMessagePath, "--", params.sessionId, "-");
    return { mode: "resume", args, stdinPrompt: params.prompt ?? "" };
  }

  if (params.mode === "review") {
    const sandbox = params.sandbox ?? "read-only";
    const args: string[] = [
      "exec",
      "review",
      ...commonTail,
      "-c",
      `sandbox_mode=${tomlQuote(sandbox)}`,
    ];
    if (params.model) {
      args.push("-c", `review_model=${tomlQuote(params.model)}`);
    }
    if (params.skipGitRepoCheck !== false) args.push("--skip-git-repo-check");

    const targets = [params.uncommitted, params.base, params.commit, params.prompt?.trim()].filter(Boolean);
    if (targets.length > 1) throw new Error("Provide only one review target or a custom prompt.");
    if (params.title && !params.commit) throw new Error("A review title requires a commit target.");
    if (params.uncommitted) args.push("--uncommitted");
    if (params.base) args.push(`--base=${params.base}`);
    if (params.commit) args.push(`--commit=${params.commit}`);
    if (params.title) args.push(`--title=${params.title}`);

    // If caller passed neither a target flag nor custom prompt, default to --uncommitted
    if (targets.length === 0) {
      args.push("--uncommitted");
    }

    args.push("-o", params.lastMessagePath);

    let stdinPrompt: string | undefined;
    if (params.prompt?.trim()) {
      args.push("-");
      stdinPrompt = params.prompt;
    }
    return { mode: "review", args, stdinPrompt };
  }

  // mode === "exec"
  const sandbox = params.sandbox ?? "workspace-write";
  const args: string[] = [
    "exec",
    "--color",
    "never",
    ...commonTail,
    "-s",
    sandbox,
    "-C",
    params.cwd,
  ];
  if (params.worktree) args.push("--worktree");
  if (params.skipGitRepoCheck !== false) args.push("--skip-git-repo-check");
  if (params.addDirs) {
    for (const dir of params.addDirs) {
      args.push(`--add-dir=${dir}`);
    }
  }
  if (params.images) {
    for (const img of params.images) {
      args.push(`--image=${img}`);
    }
  }
  args.push("-o", params.lastMessagePath, "-");
  return { mode: "exec", args, stdinPrompt: params.prompt ?? "" };
}

export function buildCodexQueueArgs(params: {
  sessionId: string;
  message: string;
  cwd: string;
  resume?: boolean;
}): string[] {
  assertArgv([params.sessionId, params.message, params.cwd]);
  const args = [
    "queue",
    `--thread=${params.sessionId}`,
    `--message=${params.message}`,
    "--disable",
    "unbounded_connection_retries",
    "-C",
    params.cwd,
  ];
  if (params.resume) {
    args.push("--resume");
  }
  return args;
}

interface GitLease {
  root: string;
  overlapping: boolean;
  snapshot?: GitSnapshot;
}

interface InternalTask {
  id: string;
  options: CommandOptions;
  status: TaskStatus;
  startedAt: number;
  finishedAt?: number;
  exitCode?: number | null;
  error?: string;
  logError?: string;
  rateLimitReason?: string;
  stopReason?: "cancelled" | "rate_limited";
  stopOperation?: Promise<void>;
  stopError?: string;
  logPath: string;
  lastMessagePath: string;
  finalMessage?: string;
  changedFiles?: string[];
  gitDiffStat?: string;
  git?: GitLease;
  accumulator: CodexEventAccumulator;
  foreground?: ForegroundSession;
  process?: CodexChild;
  processClosed?: boolean;
  done: Promise<void>;
  resolveDone: () => void;
  successor?: InternalTask;
}

export class CodexTaskManager {
  private readonly invocation: CodexInvocation;
  private readonly tasks = new Map<string, InternalTask>();
  private readonly queues = new Set<CodexChild>();
  private readonly foregroundStarts = new Set<Promise<ForegroundSession | undefined>>();
  private readonly foregroundSessions = new Set<ForegroundSession>();
  private readonly steerLocks = new Map<string, Promise<void>>();
  private readonly gitLeases = new Set<GitLease>();
  private shuttingDown = false;

  constructor(
    private readonly config: ServerConfig,
    customInvocation?: CodexInvocation,
    private readonly foregroundLauncher?: ForegroundLauncher,
  ) {
    this.invocation = customInvocation ?? resolveCodexInvocation(config);
    assertArgv([this.invocation.command, ...this.invocation.prefixArgs]);
  }

  getConfig(): ServerConfig {
    return this.config;
  }

  getInvocation(): CodexInvocation {
    return this.invocation;
  }

  async run(options: RunCodexOptions, signal?: AbortSignal): Promise<TaskSummary> {
    const plan = this.prepareRun(options);
    if (options.sessionId) {
      const task = await this.withSteerLocks(new Set([`session:${options.sessionId}`]), async () => {
        const active = this.findRunningSession(options.sessionId!);
        if (active) {
          throw new Error(
            `Session ${options.sessionId} already has a running task (${active.id}). Use codex_wait or codex_steer instead of starting a concurrent resume.`
          );
        }
        return this.spawnTask(plan, signal);
      });
      return this.waitForLaunch(task, options.waitSeconds, signal);
    }
    const task = await this.spawnTask(plan, signal);
    return this.waitForLaunch(task, options.waitSeconds, signal);
  }

  async review(options: ReviewCodexOptions, signal?: AbortSignal): Promise<TaskSummary> {
    this.validatePrompt(options.prompt);
    const task = await this.spawnTask({
      ...options,
      mode: "review",
      cwd: resolveDirectory(options.cwd),
      sandbox: options.sandbox ?? "read-only",
      model: options.model?.trim() || this.config.defaultModel,
      reasoningEffort: options.reasoningEffort?.trim() || this.config.defaultReasoningEffort,
    }, signal);
    return this.waitForLaunch(task, options.waitSeconds, signal);
  }

  private prepareRun(options: RunCodexOptions): CommandOptions {
    this.validatePrompt(options.prompt);
    const isResume = Boolean(options.sessionId);
    return {
      ...options,
      mode: isResume ? "resume" : "exec",
      cwd: resolveDirectory(options.cwd),
      // Preserve saved permissions on resume unless explicitly overridden.
      sandbox: isResume ? options.sandbox : (options.sandbox ?? this.config.defaultSandbox),
      model: options.model?.trim() || this.config.defaultModel,
      reasoningEffort: options.reasoningEffort?.trim() || this.config.defaultReasoningEffort,
    };
  }

  private validatePrompt(prompt?: string): void {
    if (!prompt || this.config.disableResetCardGuard) return;
    const guard = validatePromptNoResetCard(prompt);
    if (!guard.allowed) throw new Error(guard.reason || "Prompt blocked by reset-card filter.");
  }

  private async waitForLaunch(task: InternalTask, waitSeconds?: number, signal?: AbortSignal): Promise<TaskSummary> {
    const seconds = clampWaitSeconds(waitSeconds, this.config.defaultWaitSeconds);
    try {
      return await this.wait(task, seconds, signal);
    } catch (error) {
      if (signal?.aborted) {
        const stop = this.stopTask(task, "cancelled", "Cancelled before the MCP request returned a task ID.");
        void stop.catch(() => {});
      }
      throw error;
    }
  }

  async waitForTask(taskId: string, waitSeconds?: number, signal?: AbortSignal): Promise<TaskSummary> {
    return this.wait(this.findTask(taskId), clampWaitSeconds(waitSeconds, this.config.defaultPollWaitSeconds), signal);
  }

  private async wait(task: InternalTask, seconds: number, signal?: AbortSignal): Promise<TaskSummary> {
    signal?.throwIfAborted();
    if (task.finishedAt === undefined && seconds > 0) {
      const abortTimer = new AbortController();
      const abort = () => abortTimer.abort(signal?.reason);
      signal?.addEventListener("abort", abort, { once: true });
      try {
        await Promise.race([task.done, sleep(seconds * 1000, undefined, { signal: abortTimer.signal })]);
      } finally {
        signal?.removeEventListener("abort", abort);
        abortTimer.abort();
      }
    }
    signal?.throwIfAborted();
    return this.toSummary(task, { consumeMessages: true });
  }

  getStatus(taskId?: string): TaskSummary | TaskSummary[] {
    if (taskId) return this.toSummary(this.findTask(taskId), { consumeMessages: false });
    return [...this.tasks.values()].sort((a, b) => b.startedAt - a.startedAt)
      .map((task) => this.toSummary(task, { consumeMessages: false }));
  }

  async cancelTask(taskId: string): Promise<TaskSummary> {
    const task = this.findTask(taskId);
    await this.stopTask(task, "cancelled", "Cancelled by Orchestrator via codex_cancel.");
    return this.toSummary(task, { consumeMessages: true });
  }

  private findTask(taskId: string): InternalTask {
    const task = this.tasks.get(taskId);
    if (!task) throw new Error(`Unknown task_id: ${taskId}`);
    return task;
  }

  private findRunningSession(sessionId: string): InternalTask | undefined {
    return [...this.tasks.values()].reverse().find(
      (task) => task.status === "running" && task.accumulator.sessionId === sessionId
    );
  }

  private findLatestTaskBySession(sessionId: string): InternalTask | undefined {
    const running = this.findRunningSession(sessionId);
    if (running) return running;
    return [...this.tasks.values()].reverse().find(
      (task) => task.accumulator.sessionId === sessionId
    );
  }

  async steer(options: SteerCodexOptions, signal?: AbortSignal): Promise<SteerResult> {
    this.ensureCanLaunch(signal);
    this.validatePrompt(options.prompt);
    assertArgv([options.taskId, options.sessionId, options.cwd, options.model, options.reasoningEffort, ...(options.images ?? [])]);
    if (!options.taskId && !options.sessionId) {
      throw new Error("Either task_id or session_id must be provided to codex_steer.");
    }
    const anchor = options.taskId ? this.findTask(options.taskId) : undefined;
    const queue = options.mode === "queue";
    if (queue && (options.sandbox || options.model || options.reasoningEffort ||
        options.waitSeconds !== undefined || options.worktree || options.images?.length ||
        options.skipGitRepoCheck !== undefined || options.foreground !== undefined)) {
      throw new Error("Queue mode only accepts text and queue_resume. It uses the saved session settings.");
    }
    if (!queue && options.queueResume !== undefined) {
      throw new Error("queue_resume requires queue mode.");
    }

    const steerTask = async () => {
      this.ensureCanLaunch(signal);
      let tracked = anchor;
      while (tracked?.successor) tracked = tracked.successor;
      if (tracked?.status === "running" && !tracked.accumulator.sessionId) {
        await waitForSessionId(tracked, 5000, signal);
      }
      if (tracked && options.sessionId && tracked.accumulator.sessionId && tracked.accumulator.sessionId !== options.sessionId) {
        throw new Error("task_id and session_id must identify the same session.");
      }
      const sessionId = options.sessionId || tracked?.accumulator.sessionId;
      if (tracked?.status === "running" && !sessionId) {
        throw new Error("Cannot steer yet: the active task has not emitted a session_id. Wait briefly and retry, or cancel explicitly with codex_cancel.");
      }
      this.ensureCanLaunch(signal);
      const sessionMatch = sessionId ? this.findLatestTaskBySession(sessionId) : undefined;
      tracked = (sessionId ? this.findRunningSession(sessionId) : undefined) ?? tracked ?? sessionMatch;
      const cwd = options.cwd ?? tracked?.options.cwd;
      if (!cwd) throw new Error("cwd is required when there is no tracked task.");
      if (queue) {
        if (!sessionId) throw new Error("Cannot queue until a session ID is available.");
        return this.runQueueCommand({
          taskId: tracked?.id,
          cwd: resolveDirectory(cwd),
          sessionId,
          message: options.prompt,
          resume: options.queueResume,
        }, signal);
      }

      const plan = this.prepareRun({
        ...options,
        cwd,
        sessionId,
        sandbox: options.sandbox ?? tracked?.options.sandbox,
        model: options.model?.trim() || tracked?.options.model,
        reasoningEffort: options.reasoningEffort?.trim() || tracked?.options.reasoningEffort,
        foreground: options.foreground ?? tracked?.options.foreground,
      });
      // Validate the command before interrupting the current task.
      buildCodexArgs({ ...plan, lastMessagePath: this.config.logDir });
      let interruptedTaskId: string | undefined;
      if (tracked?.status === "running") {
        interruptedTaskId = tracked.id;
        await this.stopTask(tracked, "cancelled", "Interrupted by Orchestrator via codex_steer.");
      }
      const task = await this.spawnTask(plan, signal);
      if (tracked) tracked.successor = task;
      return { task, sessionId, interruptedTaskId };
    };

    const keys = new Set<string>();
    if (anchor) keys.add(`task:${anchor.id}`);
    const knownSession = options.sessionId ?? anchor?.accumulator.sessionId;
    if (knownSession) {
      keys.add(`session:${knownSession}`);
      for (const task of this.tasks.values()) {
        const key = `task:${task.id}`;
        if (task.accumulator.sessionId === knownSession &&
            (task.status === "running" || this.steerLocks.has(key))) {
          keys.add(key);
        }
      }
    }
    const result = await this.withSteerLocks(keys, steerTask);
    if ("steer_mode" in result) return result;
    const summary = await this.waitForLaunch(result.task, options.waitSeconds, signal);
    const observedSessionId = summary.session_id;
    return {
      ...summary,
      steer_mode: "interrupt",
      interrupted_task_id: result.interruptedTaskId,
      reused_session: Boolean(result.sessionId && (!observedSessionId || observedSessionId === result.sessionId)),
      steer_note: result.sessionId ? undefined : "The task had no session ID yet. Started a new session.",
    };
  }

  private async withSteerLocks<T>(keys: Set<string>, action: () => Promise<T>): Promise<T> {
    const previous = [...keys].map((key) => this.steerLocks.get(key));
    let release!: () => void;
    const lock = new Promise<void>((resolve) => { release = resolve; });
    for (const key of keys) this.steerLocks.set(key, lock);
    try {
      await Promise.all(previous);
      return await action();
    } finally {
      release();
      for (const key of keys) {
        if (this.steerLocks.get(key) === lock) this.steerLocks.delete(key);
      }
    }
  }

  private async runQueueCommand(params: {
    taskId?: string;
    sessionId: string;
    message: string;
    cwd: string;
    resume?: boolean;
  }, signal?: AbortSignal): Promise<SteerQueueResult> {
    this.ensureCanLaunch(signal);
    const child = new CodexChild(this.invocation, buildCodexQueueArgs(params), params.cwd);
    this.queues.add(child);
    child.child.stdin?.end();

    let stdout = "";
    let stderr = "";
    let rateLimitReason: string | undefined;
    let stopError: string | undefined;
    let stop: Promise<void> | undefined;
    let timedOut = false;
    let triggerStop!: () => void;
    const stopTriggered = new Promise<void>((resolve) => { triggerStop = resolve; });
    const stopQueue = () => {
      if (!stop) {
        stop = child.stop().catch((error: unknown) => { stopError = errorText(error); });
        triggerStop();
      }
    };
    const checkDiagnostic = (line: string) => {
      const match = detectRateLimit(line, this.config.extraRateLimitPatterns);
      if (!rateLimitReason && match.matched) {
        rateLimitReason = match.reason;
        stopQueue();
      }
    };
    readLines(child.child.stdout, checkDiagnostic, (chunk) => { stdout = (stdout + chunk).slice(-8192); });
    readLines(child.child.stderr, checkDiagnostic, (chunk) => { stderr = (stderr + chunk).slice(-8192); });
    const timer = setTimeout(() => {
      timedOut = true;
      stopQueue();
    }, 15000);
    signal?.addEventListener("abort", stopQueue, { once: true });
    try {
      const exit = await Promise.race([
        child.closed,
        stopTriggered.then(async () => {
          await stop;
          await sleep(1000);
          return { code: null, signal: null } as ChildExit;
        }),
      ]);
      await stop;
      if (!rateLimitReason) signal?.throwIfAborted();
      const rateLimited = Boolean(rateLimitReason);
      const ok = exit.code === 0 && !timedOut && !exit.error && !rateLimitReason && !stopError;
      const status = rateLimited ? "rate_limited" : ok ? "queued" : "failed";
      const quotaError = rateLimited
        ? [`Codex reported quota exhaustion while queueing: ${rateLimitReason}`, stopError].filter(Boolean).join(" ")
        : undefined;
      const error = quotaError ?? (stopError
        ?? (timedOut ? "Timed out while queueing the message."
          : exit.error?.message ?? (stderr.trim() || stdout.trim() || `codex queue exited with code ${exit.code}`)));
      return {
        steer_mode: "queue",
        status,
        task_id: params.taskId,
        session_id: params.sessionId,
        cwd: params.cwd,
        exit_code: exit.code,
        stdout: stdout.trim() || undefined,
        stderr: stderr.trim() || undefined,
        rate_limited: rateLimited,
        error: ok ? undefined : error,
        next_hint: rateLimited ? "Stop and report the quota error to the user before retrying."
          : ok ? "The message was enqueued independently of the tracked codex exec process. Check the session or daemon for delivery."
          : "Check the enqueue error before sending the message again.",
      };
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener("abort", stopQueue);
      this.queues.delete(child);
    }
  }

  async shutdownAll(): Promise<void> {
    this.shuttingDown = true;
    const tasks = [...this.tasks.values()];
    for (const session of this.foregroundSessions) session.closeIfUnconnected();
    const results = await Promise.allSettled([
      ...tasks.map((task) => this.stopTask(task, "cancelled", "MCP server shut down.")),
      ...[...this.queues].map((child) => child.stop()),
      ...[...this.foregroundStarts].map(async (start) => {
        const session = await start;
        session?.closeIfUnconnected();
        await session?.close();
      }),
    ]);
    await Promise.all([...this.foregroundSessions].map((session) => session.close()));
    const errors = results.flatMap((result) => result.status === "rejected" ? [result.reason] : []);
    if (errors.length) throw new AggregateError(errors, "Some Codex processes could not be stopped.");
  }

  private ensureCanLaunch(signal?: AbortSignal): void {
    signal?.throwIfAborted();
    if (this.shuttingDown) throw new Error("MCP server is shutting down.");
  }

  private countActiveTasks(): number {
    let active = 0;
    for (const task of this.tasks.values()) {
      if (task.status === "running") active += 1;
    }
    return active;
  }

  private async spawnTask(options: CommandOptions, signal?: AbortSignal): Promise<InternalTask> {
    this.ensureCanLaunch(signal);
    if (this.countActiveTasks() >= this.config.maxConcurrentTasks) {
      throw new Error(
        `Maximum concurrent Codex tasks (${this.config.maxConcurrentTasks}) reached. Wait for or cancel an active task before starting another.`
      );
    }
    const id = `codex_${Date.now().toString(36)}_${crypto.randomBytes(8).toString("hex")}`;
    const logPath = path.join(this.config.logDir, `${id}.log`);
    const lastMessagePath = path.join(this.config.logDir, `${id}.last_message.txt`);
    const built = buildCodexArgs({ ...options, lastMessagePath });

    let resolveDone!: () => void;
    const done = new Promise<void>((resolve) => { resolveDone = resolve; });
    const accumulator = new CodexEventAccumulator(this.config.extraRateLimitPatterns);
    accumulator.sessionId = options.sessionId;
    const task: InternalTask = {
      id, options, status: "running", startedAt: Date.now(), logPath, lastMessagePath,
      accumulator, done, resolveDone,
    };

    // Establish log directory and open the log file before spawning Codex.
    let logHandle: fs.promises.FileHandle | undefined;
    try {
      await fs.promises.mkdir(this.config.logDir, { recursive: true, mode: 0o700 });
      logHandle = await fs.promises.open(logPath, "wx", 0o600);
    } catch (error) {
      this.tasks.set(id, task);
      task.logError = `Cannot write Codex log: ${errorText(error)}`;
      await this.finalizeTask(task, { code: null, signal: null });
      return task;
    }

    const log = logHandle.createWriteStream({ encoding: "utf8", autoClose: true });
    log.on("error", (error) => { task.logError = `Cannot write Codex log: ${error.message}`; });
    const logClosed = finished(log).catch(() => {});

    const git = await this.beginGitLease(options);
    const useForeground = options.foreground ?? this.config.defaultForeground;
    const title = `Codex CLI — ${id}`;
    const handshakePath = path.join(this.config.logDir, `${id}.viewer.json`);
    try {
      this.ensureCanLaunch(signal);
      if (useForeground && (this.foregroundLauncher || canLaunchForegroundTerminal())) {
        const start = ForegroundSession.start({
          handshakePath,
          title,
          autoClose: this.config.foregroundAutoClose,
          autoCloseDelaySeconds: this.config.foregroundAutoCloseDelaySeconds,
          onEarlyClose: () => {
            if (this.config.foregroundCloseCancelsTask) {
              void this.stopTask(task, "cancelled", "Cancelled because the foreground viewer window was closed.").catch(() => {});
            }
          },
        }).then((session) => {
          this.foregroundSessions.add(session);
          void session.closed.then(() => { this.foregroundSessions.delete(session); });
          return session;
        }, () => undefined);
        this.foregroundStarts.add(start);
        task.foreground = await start.finally(() => this.foregroundStarts.delete(start));
        this.ensureCanLaunch(signal);
      }
    } catch (error) {
      await task.foreground?.close();
      if (git) this.gitLeases.delete(git);
      log.end();
      await logClosed;
      await fs.promises.unlink(logPath).catch(() => {});
      throw error;
    }
    task.git = git;
    this.tasks.set(id, task);

    const foreground = task.foreground;
    if (foreground) {
      foreground.writeHeader({ id, ...options });
      const launch = this.foregroundLauncher ?? defaultForegroundLauncher;
      void Promise.resolve().then(() => launch({
        handshakePath, title, viewerScriptPath: fileURLToPath(new URL("./viewer.js", import.meta.url)),
        nodePath: process.execPath,
      })).then((launched) => { if (!launched) return foreground.close(); }, () => foreground.close());
    }

    try {
      const child = new CodexChild(this.invocation, built.args, options.cwd);
      task.process = child;
      this.observeTask(task, child, log);
      child.child.stdin?.end(built.stdinPrompt, "utf8");
      void child.closed.then((exit) => {
        task.processClosed = true;
        return this.finalizeTask(task, exit, log, logClosed);
      });
    } catch (error) {
      await this.finalizeTask(task, { code: null, signal: null, error: error instanceof Error ? error : new Error(String(error)) }, log, logClosed);
    }
    return task;
  }

  private observeTask(task: InternalTask, child: CodexChild, log: fs.WriteStream): void {
    const streams = [child.child.stdout, child.child.stderr];
    const resume = () => { for (const stream of streams) stream?.resume(); };
    log.on("drain", resume);
    log.on("error", resume);
    const write = (chunk: string) => {
      if (!log.destroyed && !log.write(chunk)) {
        for (const stream of streams) stream?.pause();
      }
    };
    const limit = (reason: string) => {
      if (task.stopReason) return;
      task.rateLimitReason = reason;
      void this.stopTask(task, "rate_limited", `Codex reported quota exhaustion: ${reason}`).catch(() => {});
    };
    readLines(child.child.stdout, (line) => {
      const event = task.accumulator.feedLine(line);
      task.foreground?.handleJsonlEvent(event);
      if (event.rateLimited) limit(event.rateLimitReason ?? "Quota or rate limit reached");
    }, write);
    readLines(child.child.stderr, (line) => {
      const match = detectRateLimit(line, this.config.extraRateLimitPatterns);
      if (match.matched) {
        const diagnostic = match.reason ?? line;
        task.foreground?.handleStderrLine(diagnostic);
        limit(diagnostic);
      }
      if (!isBenignConfigWarning(line)) task.accumulator.recordCommandOutput(line);
    }, (chunk) => write(`[stderr] ${chunk}`));
  }

  private stopTask(task: InternalTask, status: "cancelled" | "rate_limited", reason: string): Promise<void> {
    if (task.status !== "running") return task.done;
    if (task.stopOperation) return task.stopOperation.then(() => task.done);
    if (!task.process || task.processClosed) return task.done;

    if (!task.stopReason) {
      task.stopReason = status;
      task.error = reason;
    }
    const operation = task.process.stop().then(() => {
      task.stopError = undefined;
    }, (error: unknown) => {
      task.stopError = `Could not confirm Codex process tree exited: ${errorText(error)}`;
      if (task.stopOperation === operation) task.stopOperation = undefined;
      throw new Error(task.stopError);
    });
    task.stopOperation = operation;
    return operation.then(() => task.done);
  }

  private async beginGitLease(options: CommandOptions): Promise<GitLease | undefined> {
    if (options.mode === "review" || options.sandbox === "read-only" || options.worktree) return;
    const root = await findGitRoot(options.cwd);
    if (!root) return;
    const lease: GitLease = { root, overlapping: false };
    for (const other of this.gitLeases) {
      if (other.root === root) lease.overlapping = other.overlapping = true;
    }
    this.gitLeases.add(lease);
    if (!lease.overlapping) lease.snapshot = await captureGitSnapshot(root);
    return lease;
  }

  private async finalizeTask(
    task: InternalTask,
    exit: ChildExit,
    log?: fs.WriteStream,
    logClosed?: Promise<void>
  ): Promise<void> {
    try {
      await task.stopOperation?.catch(() => {});
      task.exitCode = exit.code;
      log?.end();
      await logClosed;

      let changed = await collectGitSummary(
        task.git?.overlapping ? undefined : task.git?.snapshot, task.accumulator.changedFiles
      );
      if (task.git?.overlapping) changed = await collectGitSummary(undefined, task.accumulator.changedFiles);
      task.changedFiles = changed.changedFiles;
      task.gitDiffStat = changed.diffStat;

      if (task.stopReason === "rate_limited" || task.rateLimitReason) {
        task.status = "rate_limited";
        task.error = [
          task.error || `Codex reported quota exhaustion: ${task.rateLimitReason}`,
          task.stopError,
          task.logError,
        ].filter(Boolean).join(" ");
      } else if (task.stopError) {
        task.error = task.stopError;
        task.status = "failed";
      } else if (task.stopReason) {
        task.status = task.stopReason;
        if (task.logError) task.error = [task.error, task.logError].filter(Boolean).join(" ");
      } else if (exit.code === 0 && !exit.error && !task.accumulator.turnFailed && !task.logError) {
        const message = await fs.promises.readFile(task.lastMessagePath, "utf8").catch(() => "");
        task.finalMessage = message.trim() || task.accumulator.lastCompletedAgentMessage || undefined;
        task.status = "completed";
      } else {
        task.status = "failed";
        task.error = exit.error ? `Unable to run Codex CLI: ${exit.error.message}`
          : task.logError || task.accumulator.errors.at(-1) ||
            `Codex exited ${exit.signal ? `with signal ${exit.signal}` : `with code ${exit.code}`}`;
      }
    } catch (error) {
      task.status = task.rateLimitReason ? "rate_limited" : "failed";
      task.error = `Could not finalize Codex task: ${errorText(error)}`;
    } finally {
      if (task.git) this.gitLeases.delete(task.git);
      task.accumulator.lastCompletedAgentMessage = "";
      await fs.promises.unlink(task.lastMessagePath).catch(() => {});
      const finishedAt = Date.now();
      task.finishedAt = finishedAt;
      task.resolveDone();
      const foreground = task.foreground;
      task.foreground = undefined;
      if (foreground) {
        void foreground.finish({
          status: task.status as CompletedTaskSummary["status"],
          elapsed_ms: finishedAt - task.startedAt,
          token_usage: task.accumulator.tokenUsage,
          changed_files: task.changedFiles,
          final_message: task.finalMessage,
          log_path: task.logPath,
          error: task.error,
        });
      }
      this.evictOldTasks();
      void this.pruneOldLogs().catch(() => {});
    }
  }

  private evictOldTasks(): void {
    const finishedTasks = [...this.tasks.values()]
      .filter((task) => task.finishedAt !== undefined)
      .sort((a, b) => (b.finishedAt ?? 0) - (a.finishedAt ?? 0));
    for (const task of finishedTasks.slice(this.config.maxTasks)) {
      this.tasks.delete(task.id);
    }
  }

  private async pruneOldLogs(): Promise<void> {
    if (this.config.maxLogFiles <= 0) return;
    const entries = await fs.promises.readdir(this.config.logDir, { withFileTypes: true }).catch(() => []);
    const activeLogs = new Set(
      [...this.tasks.values()]
        .filter((task) => task.status === "running")
        .map((task) => path.basename(task.logPath))
    );
    const logs = entries
      .filter((entry) => entry.isFile() && /^codex_.*\.log$/i.test(entry.name) && !activeLogs.has(entry.name))
      .map((entry) => path.join(this.config.logDir, entry.name));
    if (logs.length <= this.config.maxLogFiles) return;

    const stats = await Promise.all(
      logs.map(async (file) => {
        const stat = await fs.promises.stat(file).catch(() => undefined);
        return stat ? { file, mtimeMs: stat.mtimeMs } : undefined;
      })
    );
    const sorted = stats
      .filter((item): item is { file: string; mtimeMs: number } => Boolean(item))
      .sort((a, b) => b.mtimeMs - a.mtimeMs);
    for (const item of sorted.slice(this.config.maxLogFiles)) {
      await fs.promises.unlink(item.file).catch(() => {});
    }
  }

  private toSummary(task: InternalTask, { consumeMessages = true }: { consumeMessages?: boolean } = {}): TaskSummary {
    if (task.finishedAt === undefined) {
      const running: RunningTaskSummary = {
        task_id: task.id,
        status: "running",
        elapsed_ms: Date.now() - task.startedAt,
      };
      if (task.accumulator.sessionId) running.session_id = task.accumulator.sessionId;
      if (task.stopReason) running.stopping = true;
      const newMessages = task.accumulator.drainUnreadAgentMessages({ consume: consumeMessages });
      if (newMessages.length) running.new_messages = newMessages;
      return running;
    }

    const { mode, cwd, model, reasoningEffort, sandbox } = task.options;
    const status = task.status as Exclude<TaskStatus, "running">;
    const newMessages = task.accumulator.drainUnreadAgentMessages({
      consume: consumeMessages,
      excludeFinalMessage: status === "completed" ? task.finalMessage : undefined,
    });
    const nextHint =
      status === "rate_limited"
        ? "Stop and report the quota error to the user before retrying."
        : status === "completed" && task.accumulator.sessionId && mode !== "review"
          ? `Continue this session with codex_run(session_id="${task.accumulator.sessionId}").`
          : undefined;
    const recentOutput =
      task.accumulator.recentOutput &&
      (status !== "completed" || task.accumulator.recentOutput !== task.finalMessage)
        ? task.accumulator.recentOutput
        : undefined;
    return {
      task_id: task.id,
      mode,
      status,
      cwd,
      model,
      sandbox,
      session_id: task.accumulator.sessionId,
      reasoning_effort: reasoningEffort,
      elapsed_ms: task.finishedAt - task.startedAt,
      log_path: task.logPath,
      rate_limited: status === "rate_limited",
      rate_limit_reason: status === "rate_limited" ? task.rateLimitReason : undefined,
      last_activity: task.accumulator.lastActivity,
      recent_output: recentOutput,
      event_count: task.accumulator.eventCount,
      final_message: status === "completed" ? task.finalMessage : undefined,
      ...(newMessages.length ? { new_messages: newMessages } : {}),
      changed_files: task.changedFiles?.length ? task.changedFiles : undefined,
      git_diff_stat: task.gitDiffStat,
      token_usage: task.accumulator.tokenUsage,
      exit_code: task.exitCode,
      error: task.error,
      next_hint: nextHint,
    };
  }
}

function clampWaitSeconds(value: number | undefined, fallback: number): number {
  if (value === undefined || !Number.isFinite(value)) return fallback;
  return Math.min(600, Math.max(0, Math.floor(value)));
}

function assertArgv(values: Array<string | undefined>): void {
  if (values.some((value) => value?.includes("\0"))) {
    throw new Error("Codex command arguments must not contain NUL bytes.");
  }
}

function resolveDirectory(directory: string): string {
  assertArgv([directory]);
  const cwd = path.resolve(directory);
  if (!fs.statSync(cwd, { throwIfNoEntry: false })?.isDirectory()) {
    throw new Error(`Working directory does not exist or is not a directory: ${cwd}`);
  }
  return cwd;
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

async function waitForSessionId(task: InternalTask, timeout: number, signal?: AbortSignal): Promise<void> {
  const deadline = Date.now() + timeout;
  while (task.status === "running" && !task.accumulator.sessionId && Date.now() < deadline) {
    await sleep(100, undefined, { signal });
  }
}
