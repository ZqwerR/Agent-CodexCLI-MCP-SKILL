---
name: agent-codexcli
description: >-
  Orchestrate local OpenAI Codex CLI via the `agent-codexcli` MCP server.
  Use when delegating coding, debugging, refactoring, testing, or code review tasks from an
  orchestrator agent to Codex CLI while enforcing session reuse, cross-platform sandbox rules,
  async polling limits, and quota safeguards.
---

# Agent-CodexCLI Playbook

When operating with the `agent-codexcli` MCP server, the calling agent acts as the **Orchestrator** and local **Codex CLI** acts as the **Executor**.

## Division of Responsibilities

- **Orchestrator (Host Agent)**: Clarify requirements with the user, decompose complex work into well-scoped tasks, review Codex's returned summaries and diffs, run final checks or cross-verification, and coordinate next steps.
- **Executor (Codex CLI)**: Perform deep codebase edits, run build/test commands, investigate implementation details, and conduct focused code reviews via `codex_run` and `codex_review`.

## Tool Usage Guidelines

1. **Always pass an explicit `cwd`**: Provide the exact absolute path of the target workspace or repository.
2. **Choose the right sandbox**:
   - New `codex_run` tasks default to `workspace-write` (or `CODEX_DEFAULT_SANDBOX` if configured).
   - Use `sandbox: "read-only"` for pure investigation, architecture analysis, or auditing (`codex_review` defaults to `read-only` independently of `CODEX_DEFAULT_SANDBOX`, though it accepts overrides when requested).
   - **Windows trusted-use note**: On Windows, `workspace-write` can break tool and command execution inside Codex CLI. In trusted repositories after troubleshooting `workspace-write` failures, opt in by passing `sandbox: "danger-full-access"` or setting `CODEX_DEFAULT_SANDBOX=danger-full-access`.
   - **Resuming sessions**: Omit `sandbox` on `codex_run(session_id=...)` unless you intentionally want to change permissions; omitting it preserves the session's saved sandbox permissions.
3. **Model & reasoning effort inheritance**:
   - Omit `model` and `reasoning_effort` by default so Codex inherits `~/.codex/config.toml` (or `CODEX_DEFAULT_MODEL` / `CODEX_DEFAULT_REASONING_EFFORT` if configured).
   - Only override them when the user requests a different model/effort or a tiny mechanical check warrants a lighter setting. Note that `codex_review` applies explicit `model` overrides to `review_model` as well.
4. **Reuse sessions (`session_id`) for iterative work**:
   - Capture `session_id` from `codex_run`'s response and pass it into follow-up `codex_run` calls for bug fixes, refinements, or follow-up tests in the same task (never start concurrent `codex_run` calls for the same active `session_id`).
   - Start a fresh session (omit `session_id`) when switching to an unrelated task or following up after `codex_review`.
   - Pass `worktree: true` only on new `codex_run` sessions when parallelizing independent coding tasks in the same Git repo (`resume` and `review` do not support `--worktree`).
5. **Polling & mid-flight steering**:
   - Poll directly via `codex_wait(task_id)` rather than wrapping polls in extra watcher subagents.
   - While `status === "running"`, `codex_run` / `codex_wait` / `codex_status` intentionally return minimal metadata (`task_id`, `status`, `session_id`, `elapsed_ms`). Call `codex_wait(task_id)` until the task reaches a terminal state and returns the full structured output.
   - **Antigravity hosts**: Antigravity enforces a 180s (3m0s) default per-call MCP timeout (configurable via `timeoutSeconds`). Set `CODEX_DEFAULT_WAIT_SECONDS=165` and `CODEX_DEFAULT_POLL_WAIT_SECONDS=165` in `mcp_config.json` to leave a margin (launch/steering overhead can add time, so for strict deadlines pass `wait_seconds: 0` first and poll with bounded `codex_wait`). Never pass `wait_seconds >= 180` unless `timeoutSeconds` was raised.
   - When requirements change while a Codex task is running, call `codex_steer(task_id, prompt)` — it defaults to `mode: "interrupt"` (waits briefly for `session_id`, then cancels the obsolete run and resumes the same `session_id`). If `codex_steer` fails because `session_id` has not been emitted yet, wait briefly and retry or cancel explicitly with `codex_cancel`.
   - Only pass `mode: "queue"` when queueing without interrupting is explicitly requested (note `queue` rejects per-call model/effort/sandbox overrides and passes the message via CLI args).
   - If detailed diagnostics are needed beyond the terminal summary, inspect the returned `log_path`.

## Quota & Reset-Card Safeguard

- **NEVER** instruct Codex to run `/usage` or redeem any quota reset card (the MCP server applies a best-effort prompt guard unless opted out with `CODEX_DISABLE_RESET_CARD_GUARD=1` or `true`).
- If any `codex_*` tool returns `status: "rate_limited"` (`rate_limited: true`):
  1. **STOP immediately** — do not retry, do not spawn another Codex task, and do not try to work around the limit.
  2. Report the exact `rate_limit_reason` / `error` to the user and ask how they want to proceed.
