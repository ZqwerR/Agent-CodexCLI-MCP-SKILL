#!/usr/bin/env node
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import type { RequestHandlerExtra } from "@modelcontextprotocol/sdk/shared/protocol.js";
import type { ServerNotification, ServerRequest } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import { getPackageVersion, loadConfig } from "./config.js";
import { CodexTaskManager, TaskSummary } from "./runner.js";

async function main(): Promise<void> {
  if (process.argv[2] === "setup") {
    const { runSetupCli } = await import("./setup.js");
    process.exitCode = await runSetupCli(process.argv.slice(3));
    return;
  }

  const config = loadConfig();
  const manager = new CodexTaskManager(config);

  const server = new McpServer({
    name: "agent-codexcli",
    version: getPackageVersion(),
  });

  const defaultModelLabel = config.defaultModel
    ? `"${config.defaultModel}"`
    : "(inherited from ~/.codex/config.toml)";
  const defaultEffortLabel = config.defaultReasoningEffort
    ? `"${config.defaultReasoningEffort}"`
    : "(inherited from ~/.codex/config.toml)";
  const foregroundDefault = `The default display is ${config.defaultForeground ? "a live foreground terminal when available" : "background execution"}. Override it with foreground=true or false.`;
  const ForegroundSchema = z.boolean().optional().describe(foregroundDefault);

  const SandboxSchema = z
    .enum(["workspace-write", "danger-full-access", "read-only"])
    .describe(
      'Codex CLI sandbox mode: "workspace-write", "read-only" (for inspection/review), or "danger-full-access" (explicit trusted opt-in, e.g. on Windows if workspace-write breaks tool execution).'
    );

  function formatToolResult(payload: unknown, isError = false) {
    return {
      content: [{ type: "text" as const, text: JSON.stringify(payload, null, 2) }],
      isError,
    };
  }

  function isErrorStatus(summary: TaskSummary): boolean {
    return summary.status === "failed" || summary.status === "rate_limited";
  }

  type ToolRequest = RequestHandlerExtra<ServerRequest, ServerNotification>;
  const PROGRESS_INTERVAL_MS = 15_000;

  async function withProgress<T>(extra: ToolRequest, operation: () => Promise<T>): Promise<T> {
    const progressToken = extra._meta?.progressToken;
    if (progressToken === undefined) return operation();

    let progress = 0;
    const report = () => {
      if (extra.signal.aborted) return;
      void extra.sendNotification({
        method: "notifications/progress",
        params: { progressToken, progress: progress++, message: "Waiting for Codex." },
      }).catch(() => {});
    };
    report();
    const timer = setInterval(report, PROGRESS_INTERVAL_MS);
    try {
      return await operation();
    } finally {
      clearInterval(timer);
    }
  }

  server.tool(
    "codex_run",
    `Run Codex CLI (Executor) on a task or continue an existing Codex session via session_id.
Inherits ~/.codex/config.toml (model, reasoning effort, custom provider, auth, MCPs, plugins, notify), disables unbounded_connection_retries, and applies a best-effort reset-card prompt guard when enabled.
Defaults for new runs: model=${defaultModelLabel}, reasoning_effort=${defaultEffortLabel}, sandbox="${config.defaultSandbox}", wait_seconds=${config.defaultWaitSeconds}.
${foregroundDefault}
When session_id is provided and sandbox is omitted, saved session permissions are preserved.
Progress notifications are emitted every 15s when the client supplies a progressToken.
If execution exceeds wait_seconds, returns status="running" with task_id so you can call codex_wait / codex_status / codex_cancel.
Running and terminal summaries include new_messages when there is unread conversational agent_message text. This call consumes those updates.
If status="rate_limited", STOP immediately and ask the user; never retry or trigger a reset card.`,
    {
      prompt: z
        .string()
        .min(1)
        .describe("Clear, self-contained instructions for the Codex CLI executor."),
      cwd: z
        .string()
        .min(1)
        .describe("Absolute path of the working directory where Codex should execute."),
      session_id: z
        .string()
        .min(1)
        .optional()
        .describe(
          "Optional Codex session_id returned from an earlier codex_run call to continue that conversation via `codex exec resume`."
        ),
      sandbox: SandboxSchema.optional().describe(
        `Defaults to "${config.defaultSandbox}" for new runs; omitted on resume to preserve saved session permissions unless explicitly set.`
      ),
      foreground: ForegroundSchema,
      model: z
        .string()
        .min(1)
        .optional()
        .describe(
          config.defaultModel
            ? `Optional model override. Defaults to "${config.defaultModel}".`
            : "Optional model override. Omit to inherit the model configured in ~/.codex/config.toml."
        ),
      reasoning_effort: z
        .string()
        .min(1)
        .optional()
        .describe(
          config.defaultReasoningEffort
            ? `Optional reasoning effort override (e.g. low, medium, high, xhigh, max). Defaults to "${config.defaultReasoningEffort}".`
            : "Optional reasoning effort override (e.g. low, medium, high, xhigh, max). Omit to inherit ~/.codex/config.toml."
        ),
      wait_seconds: z
        .number()
        .int()
        .min(0)
        .max(600)
        .optional()
        .describe(
          `Seconds to wait synchronously before returning a background task_id. Default: ${config.defaultWaitSeconds}. Pass 0 to return immediately.`
        ),
      worktree: z
        .boolean()
        .optional()
        .describe("If true, passes --worktree to run Codex in a new managed Git worktree."),
      add_dirs: z
        .array(z.string().min(1))
        .optional()
        .describe("Additional writable directories passed via --add-dir (only applies to new exec sessions)."),
      images: z
        .array(z.string().min(1))
        .optional()
        .describe("Optional local image file paths attached via -i."),
      skip_git_repo_check: z
        .boolean()
        .optional()
        .describe("Defaults to true so Codex can run cleanly even outside a Git repository."),
    },
    async (args, extra) => {
      try {
        const summary = await withProgress(extra, () => manager.run({
          prompt: args.prompt,
          cwd: args.cwd,
          sessionId: args.session_id,
          sandbox: args.sandbox,
          model: args.model,
          reasoningEffort: args.reasoning_effort,
          waitSeconds: args.wait_seconds,
          foreground: args.foreground,
          worktree: args.worktree,
          addDirs: args.add_dirs,
          images: args.images,
          skipGitRepoCheck: args.skip_git_repo_check,
        }, extra.signal));
        return formatToolResult(summary, isErrorStatus(summary));
      } catch (err) {
        return formatToolResult(
          {
            error: err instanceof Error ? err.message : String(err),
          },
          true
        );
      }
    }
  );

  server.tool(
    "codex_review",
    `Run a code review with Codex CLI (\`codex exec review\`), read-only by default (accepts sandbox override).
Defaults: sandbox="read-only", model=${defaultModelLabel}, reasoning_effort=${defaultEffortLabel}, wait_seconds=${config.defaultWaitSeconds}.
${foregroundDefault}
When a model override comes from a tool argument or server configuration, it also sets Codex's review_model override.
If no review target (uncommitted/base/commit/prompt) is provided, defaults to uncommitted changes.
Running and terminal summaries include new_messages when unread conversational text is available.`,
    {
      cwd: z
        .string()
        .min(1)
        .describe("Absolute path of the repository directory to review."),
      prompt: z
        .string()
        .min(1)
        .optional()
        .describe("Optional custom review instructions."),
      uncommitted: z
        .boolean()
        .optional()
        .describe("Review staged, unstaged, and untracked changes (--uncommitted)."),
      base: z
        .string()
        .min(1)
        .optional()
        .describe("Review changes against a base branch (--base)."),
      commit: z
        .string()
        .min(1)
        .optional()
        .describe("Review changes introduced by a specific commit SHA (--commit)."),
      title: z
        .string()
        .min(1)
        .optional()
        .describe("Optional title displayed in the review summary (--title)."),
      sandbox: SandboxSchema.optional().describe('Defaults to "read-only" (accepts writable overrides if requested).'),
      foreground: ForegroundSchema,
      model: z
        .string()
        .min(1)
        .optional()
        .describe(
          config.defaultModel
            ? `Optional model / review_model override. Defaults to "${config.defaultModel}".`
            : "Optional model / review_model override. Omit to inherit ~/.codex/config.toml."
        ),
      reasoning_effort: z
        .string()
        .min(1)
        .optional()
        .describe(
          config.defaultReasoningEffort
            ? `Optional reasoning effort override. Defaults to "${config.defaultReasoningEffort}".`
            : "Optional reasoning effort override. Omit to inherit ~/.codex/config.toml."
        ),
      wait_seconds: z
        .number()
        .int()
        .min(0)
        .max(600)
        .optional()
        .describe(`Seconds to wait synchronously. Default: ${config.defaultWaitSeconds}.`),
      worktree: z.boolean().optional().describe("Not supported for review mode by Codex CLI."),
      skip_git_repo_check: z.boolean().optional(),
    },
    async (args, extra) => {
      try {
        const summary = await withProgress(extra, () => manager.review({
          cwd: args.cwd,
          prompt: args.prompt,
          uncommitted: args.uncommitted,
          base: args.base,
          commit: args.commit,
          title: args.title,
          sandbox: args.sandbox,
          model: args.model,
          reasoningEffort: args.reasoning_effort,
          waitSeconds: args.wait_seconds,
          foreground: args.foreground,
          worktree: args.worktree,
          skipGitRepoCheck: args.skip_git_repo_check,
        }, extra.signal));
        return formatToolResult(summary, isErrorStatus(summary));
      } catch (err) {
        return formatToolResult(
          {
            error: err instanceof Error ? err.message : String(err),
          },
          true
        );
      }
    }
  );

  server.tool(
    "codex_wait",
    `Wait up to wait_seconds (default ${config.defaultPollWaitSeconds}) for a background Codex task to finish. Returns minimal status while still running and full structured output once finished. Running and terminal summaries include and consume unread conversational agent_message text in new_messages when available. Emits progress notifications every 15s when the client supplies a progressToken.`,
    {
      task_id: z.string().min(1).describe("The task_id returned by codex_run or codex_review."),
      wait_seconds: z
        .number()
        .int()
        .min(0)
        .max(600)
        .optional()
        .describe(`Maximum seconds to wait. Default: ${config.defaultPollWaitSeconds}.`),
    },
    async (args, extra) => {
      try {
        const summary = await withProgress(extra, () => manager.waitForTask(args.task_id, args.wait_seconds, extra.signal));
        return formatToolResult(summary, isErrorStatus(summary));
      } catch (err) {
        return formatToolResult(
          { error: err instanceof Error ? err.message : String(err) },
          true
        );
      }
    }
  );

  server.tool(
    "codex_status",
    "Non-blocking check of a specific Codex task_id, or omit task_id to list all active and recent Codex tasks managed by this server. Running and terminal summaries can include new_messages as a read-only peek at unread conversational agent_message text.",
    {
      task_id: z
        .string()
        .min(1)
        .optional()
        .describe("Optional task_id. Omit to list all tracked tasks."),
    },
    async (args) => {
      try {
        const result = manager.getStatus(args.task_id);
        return formatToolResult(result, false);
      } catch (err) {
        return formatToolResult(
          { error: err instanceof Error ? err.message : String(err) },
          true
        );
      }
    }
  );

  server.tool(
    "codex_steer",
    `Send a new or updated instruction to an in-progress or existing Codex session.
Two modes:
- "interrupt" (DEFAULT): Cancels the running Codex task (if active and session_id is known) and resumes the same session_id with the new prompt so Codex stops obsolete work right away. The new task's summary includes new_messages when unread conversational text is available.
- "queue": Enqueues a follow-up independently via CLI arguments (subject to platform command-line length and process visibility limits) using saved session settings; rejects per-call model, reasoning_effort, sandbox, and foreground overrides. Use only when explicitly requested.
In interrupt mode, the replacement inherits a tracked task's foreground setting when provided. ${foregroundDefault}
Applies the best-effort reset-card prompt guard when enabled.`,
    {
      prompt: z
        .string()
        .min(1)
        .describe("The new, adjusted, or follow-up instruction for Codex."),
      task_id: z
        .string()
        .min(1)
        .optional()
        .describe("Tracked task_id to steer (auto-resolves session_id, cwd, model, effort, and sandbox)."),
      session_id: z
        .string()
        .min(1)
        .optional()
        .describe("Optional explicit Codex session_id (required if task_id is not provided)."),
      mode: z
        .enum(["interrupt", "queue"])
        .optional()
        .describe('Defaults to "interrupt" (cancel active turn and resume immediately). Use "queue" only when explicitly requested.'),
      cwd: z
        .string()
        .min(1)
        .optional()
        .describe("Working directory. Optional if task_id or a tracked session_id is provided; required for untracked sessions."),
      sandbox: SandboxSchema.optional().describe(
        "Optional sandbox override for interrupt mode. Defaults to the tracked task's sandbox or preserves saved session permissions."
      ),
      model: z.string().min(1).optional().describe("Optional model override for interrupt mode."),
      reasoning_effort: z
        .string()
        .min(1)
        .optional()
        .describe("Optional reasoning effort override for interrupt mode."),
      wait_seconds: z
        .number()
        .int()
        .min(0)
        .max(600)
        .optional()
        .describe(`Seconds to wait synchronously in interrupt mode. Default: ${config.defaultWaitSeconds}.`),
      worktree: z.boolean().optional().describe("Only supported if interrupt starts a new session."),
      images: z.array(z.string().min(1)).optional().describe("Optional image attachments for interrupt mode."),
      skip_git_repo_check: z.boolean().optional(),
      foreground: z.boolean().optional().describe("Foreground display override for interrupt mode. Omit to inherit the tracked task's setting or use the server default."),
      queue_resume: z
        .boolean()
        .optional()
        .describe("Only for mode='queue': passes --resume to `codex queue` to trigger daemon resume after queueing."),
    },
    async (args, extra) => {
      try {
        const result = await withProgress(extra, () => manager.steer({
          prompt: args.prompt,
          taskId: args.task_id,
          sessionId: args.session_id,
          mode: args.mode,
          cwd: args.cwd,
          sandbox: args.sandbox,
          model: args.model,
          reasoningEffort: args.reasoning_effort,
          waitSeconds: args.wait_seconds,
          foreground: args.foreground,
          worktree: args.worktree,
          images: args.images,
          skipGitRepoCheck: args.skip_git_repo_check,
          queueResume: args.queue_resume,
        }, extra.signal));
        const isErr = result.status === "failed" || result.status === "rate_limited";
        return formatToolResult(result, isErr);
      } catch (err) {
        return formatToolResult(
          { error: err instanceof Error ? err.message : String(err) },
          true
        );
      }
    }
  );

  server.tool(
    "codex_cancel",
    "Terminate a running Codex background task and its child process tree.",
    {
      task_id: z.string().min(1).describe("The task_id to cancel."),
    },
    async (args) => {
      try {
        const summary = await manager.cancelTask(args.task_id);
        return formatToolResult(summary, false);
      } catch (err) {
        return formatToolResult(
          { error: err instanceof Error ? err.message : String(err) },
          true
        );
      }
    }
  );

  let shutdownOperation: Promise<void> | undefined;
  function shutdown(): Promise<void> {
    shutdownOperation ??= (async () => {
      await server.close();
      await manager.shutdownAll();
    })().catch((error: unknown) => {
      console.error(error);
      process.exitCode = 1;
    });
    return shutdownOperation;
  }

  process.on("SIGINT", () => {
    void shutdown();
  });
  process.on("SIGTERM", () => {
    void shutdown();
  });
  process.stdin.once("end", shutdown);
  process.stdin.once("close", shutdown);

  const transport = new StdioServerTransport();
  await server.connect(transport);
}

await main();
