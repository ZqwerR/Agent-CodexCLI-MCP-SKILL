# Agent-CodexCLI-MCP-SKILL

[English](./README.md) | 简体中文

**Agent-CodexCLI-MCP-SKILL**（MCP Server 和 Agent Skill 的标识符均为 `agent-codexcli`）是一个面向任意 MCP 兼容 AI Agent 的 **MCP Server + Agent Skill**，用于编排本地 [OpenAI Codex CLI](https://github.com/openai/codex) 作为执行器（Executor）——支持会话复用、异步轮询、运行中途纠偏（Steer）、有界进程树与管道清理、Git 变更摘要以及配额安全保护。

## 核心特性

- **会话复用（`session_id`）**：通过 `codex exec resume` 延续已有会话，保留上下文、Prompt Cache 以及原有会话权限（除非显式覆写）。
- **异步执行与进度通知**：耗时任务超过 `wait_seconds` 后会返回精简的 `running` 状态（`task_id`、`status`、`session_id`、`elapsed_ms`），并在客户端提供 `progressToken` 时每 15 秒发送一次 MCP 进度通知；随后可通过 `codex_wait` 或 `codex_status` 跟踪结果。
- **前台实时终端窗口**在桌面终端可用时默认开启。传入 `foreground: false` 可在后台运行。
- **增量未读对话输出**通过运行中和终态摘要的 `new_messages` 返回。轮询期间可用 `codex_status` 查看未读消息。
- **中途纠偏（`codex_steer`）**：默认 `mode: "interrupt"` 在获取到 `session_id` 后终止当前运行并在同一会话上带着新指令恢复；也支持 `mode: "queue"` 独立排队。
- **代码审查（`codex_review`）**：默认以 `read-only` 沙箱执行 `codex exec review`（也支持显式覆写 `sandbox`），支持未提交改动、对比基准分支（`base`）、指定提交（`commit`）或自定义审查指令。
- **进程树与管道有界清理**：在 Windows（`taskkill` + CIM 创建时间边界防 PID 复用）和 POSIX（独立进程组 `-pid`）下清理 Codex 及其子进程，并对残留 stdio 管道设置超时兜底，避免孤儿孙进程卡死调用。
- **安全可执行文件查找与 Git 摘要**：仅从受信任的绝对 `PATH` 解析 `git` 与 `codex`（忽略当前工作目录及相对 `PATH` 项，且探测时禁用 `core.fsmonitor`）；在可写任务前拍摄快照以汇总 `changed_files` 与 `git_diff_stat`。
- **配额熔断与防重置卡守卫**：检测到 HTTP 429 或结构化/文本配额错误时立即终止进程并保留 `status: "rate_limited"`；默认提供防 `/usage` 与防配额重置卡提示词拦截。

## 环境要求

- **Node.js** `>= 22.0.0`
- **Git**（已加入 `PATH`，用于基于快照的变更统计与 Git 回归测试）
- 本地已安装并完成认证的 **Codex CLI**（`@openai/codex`，例如已执行 `codex login` 或配置好 `~/.codex/config.toml`）

## 安装与构建

```bash
git clone https://github.com/ZqwerR/Agent-CodexCLI-MCP-SKILL.git
cd Agent-CodexCLI-MCP-SKILL
npm install
npm run build
```

## 客户端接入

### 交互式配置向导

在源码目录中运行 `npm run setup`，或在安装 CLI 后运行 `agent-codexcli setup`。直接按回车可保留提示中显示的值。向导可保存终端窗口设置、等待时长、新任务的沙箱、模型与推理强度覆写以及防重置卡守卫设置。保存后会输出可直接粘贴到 `mcp_config.json` 的配置片段，指向 `dist/index.js` 和所选配置文件。

配置的优先级由高到低为 **单次调用参数 > 环境变量 > `config.json` > 内置默认值**。MCP 服务启动时读取文件，修改后需重启服务。

- Windows 优先使用 `%APPDATA%/agent-codexcli/config.json`，其次使用 `%LOCALAPPDATA%/agent-codexcli/config.json`。
- macOS 和 Linux 在 `XDG_CONFIG_HOME` 为绝对路径时使用 `$XDG_CONFIG_HOME/agent-codexcli/config.json`，否则使用 `~/.config/agent-codexcli/config.json`。
- 可用 `CODEX_CONFIG_PATH` 指定其他配置文件，也可运行 `agent-codexcli setup --config <path>` 在向导中选择文件。
- 运行 `agent-codexcli setup --show` 可查看已保存的配置和实际生效的服务配置。运行 `agent-codexcli setup --reset` 可删除已保存的文件。通过 npm 调用时，将参数放在 `--` 后，例如 `npm run setup -- --show`。

### 通用 MCP 客户端配置

在你的 MCP 客户端配置文件中添加 `agent-codexcli`（将 `/path/to/Agent-CodexCLI-MCP-SKILL` 替换为实际路径）：

```json
{
  "mcpServers": {
    "agent-codexcli": {
      "command": "node",
      "args": ["/path/to/Agent-CodexCLI-MCP-SKILL/dist/index.js"]
    }
  }
}
```

### 安装 Agent Skill

将仓库中的 `skills/agent-codexcli` 目录复制到你的 Agent Skill 目录（例如 `~/.agents/skills/agent-codexcli` 或 `~/.gemini/config/skills/agent-codexcli`），即可让编排 Agent 自动遵循最佳实践。

---

## Antigravity 专项配置与最佳实践

Antigravity 对单次 MCP 工具调用的默认超时上限为 **180 秒**，可通过 `timeoutSeconds` 调整。在向导中选择 **Antigravity** 预设，或按下例在 `~/.gemini/config/mcp_config.json` 中将初始等待和轮询等待均设为 **165 秒**，为启动、Git 快照和中断纠偏留出时间。

```json
{
  "mcpServers": {
    "agent-codexcli": {
      "command": "node",
      "args": ["C:/path/to/Agent-CodexCLI-MCP-SKILL/dist/index.js"],
      "env": {
        "CODEX_DEFAULT_WAIT_SECONDS": "165",
        "CODEX_DEFAULT_POLL_WAIT_SECONDS": "165"
      }
    }
  }
}
```

- 在严格宿主超时要求下，推荐先传 `wait_seconds: 0` 立即拿回 `task_id`，再用有界 `codex_wait(task_id, wait_seconds: 150)` 分段轮询。
- 在 Antigravity 中不要传入 `wait_seconds >= 180`（除非你在 `mcp_config.json` 中调高了 `timeoutSeconds`）。
- 将 `skills/agent-codexcli` 复制到 `~/.gemini/config/skills/agent-codexcli`，即可通过 `/agent-codexcli` 触发配套编排规范。
- **Windows 用户**如需在受信任仓库中使用全权限沙箱，请先阅读下方 [沙箱、权限与 Windows 兼容性](#沙箱权限与-windows-兼容性)。

---

## 前台实时终端窗口与开关

`codex_run`、`codex_review` 和 `interrupt` 模式的 `codex_steer` 可以在独立终端窗口中显示实时任务输出。在 Windows 上，启动器优先使用 Windows Terminal（`wt.exe`）打开新窗口来运行 PowerShell，优先选用 `pwsh.exe`，其次是 `powershell.exe`。如果 Windows Terminal 不可用或启动失败，则直接启动 PowerShell，由系统默认终端承载。macOS 使用 Terminal，Linux 自动检测受支持的终端模拟器。在 CI、无桌面会话或终端启动失败时，任务会继续在后台运行。

单次传入 `foreground: false` 可在后台运行，传入 `foreground: true` 可请求打开窗口。任务完成后，窗口默认保持打开。可在向导中或通过下方的环境变量启用自动关闭并设置延迟。在 macOS 上，`foregroundAutoClose` 会退出查看器和 shell。窗口是否关闭取决于 Terminal.app 描述文件中的 “When the shell exits” 设置。前台查看器连接后，在任务运行期间手动关闭窗口默认会取消任务。将 `CODEX_FOREGROUND_CLOSE_CANCELS_TASK` 设为 `0` 可让关闭窗口后的任务继续运行。

## 增量未读对话输出

如果有未读的对话类 `agent_message` 文本，运行中和终态的摘要均可包含 `new_messages`。每次轮询最多返回 4,000 个字符，优先保留最新消息。`codex_run` 和 `codex_wait` 等会消耗未读更新的调用，也会将超出上限而省略的消息标记为已送达。完整记录请查看 `log_path`。`codex_status` 可只读查看未读消息，适用于查询单个任务或列出全部任务。任务完成后的最终回复见 `final_message`。

## 模型与推理强度继承策略

默认情况下，**Agent-CodexCLI-MCP-SKILL 不会强行指定模型或推理强度**：

- 模型与推理强度默认继承本地 `~/.codex/config.toml`。Codex CLI 也会继续使用其中配置的 Provider、鉴权、MCP 与插件。在向导中输入 `inherit` 可清除相应的已保存覆写值。
- 通过单次调用、环境变量或 `config.json` 设置模型覆写值后，`codex_run` 和 `interrupt` 模式的 `codex_steer` 会传递 `--model=...`，`codex_review` 会同时设置 `--model=...` 与 `-c review_model=...`。
- 任务返回摘要中的 `model` 和 `reasoning_effort` 字段代表“本次请求的覆写值”（继承配置时则会省略）。

## 沙箱、权限与 Windows 兼容性

- **新建 `codex_run` 任务**默认使用 **`workspace-write`**。可通过向导或 `CODEX_DEFAULT_SANDBOX` 更改默认值，也可单次传入 `sandbox` 参数。显式传入沙箱参数会覆盖 `config.toml` 中的命名权限 Profile。
- **恢复已有会话（`codex_run(session_id=...)`）**：若恢复时未显式传入 `sandbox`，`agent-codexcli` 会省略 `-c sandbox_mode=...`，从而保留该会话原有的权限边界，避免把 `read-only` 会话静默放大为可写。
- **`codex_review`**：不受 `CODEX_DEFAULT_SANDBOX` 影响，始终默认 **`read-only`**（如确有需要也支持单次传入 `sandbox` 覆写）。
- **Windows 受信任环境提示**：Codex CLI 的 `workspace-write` 沙箱在 Windows 上容易拦截子命令或工具调用。在受信任仓库中排查确认是沙箱导致失败后，可按需显式传入 `sandbox: "danger-full-access"`，或在 MCP 配置的 `env` 中设置 `"CODEX_DEFAULT_SANDBOX": "danger-full-access"`。

## 运行限制、日志与安全守卫

- **限流自动熔断**：当 Codex 的 stdout/stderr 或 JSONL 错误事件中出现 HTTP 429 或配额耗尽（`insufficient_quota`、`usage_limit_reached` 等）时，`agent-codexcli` 会立即终止进程树，并**始终保留** `status: "rate_limited"`（`rate_limited: true`）与 `rate_limit_reason`。遇到此状态切勿自动重试，应立即向用户报告。
- **内建防重置卡守卫（Best-Effort）**：默认拦截要求 Codex 执行 `/usage` 或兑换/点击配额重置卡的提示词（否定语境如“不要执行 `/usage`”及正常路径如 `docs/usage.md` 不会被误拦）。若确需关闭，可设置 `CODEX_DISABLE_RESET_CARD_GUARD=1`（或 `true`）。
- **`codex_steer` 的 `queue` 模式**使用会话已有配置，拒绝单次 `model`、`reasoning_effort`、`sandbox` 和 `foreground` 覆写。消息通过 CLI 参数传递，会受到系统命令行长度上限与本机进程列表可见性的约束。
- **Git 变更统计边界**：基于快照的对比属于尽力而为的统计，可能包含任务期间外部编辑器产生的改动；未跟踪文件会出现在 `changed_files` 中，但不会出现在 `git_diff_stat` 中。
- **诊断日志与清理**：默认写入按用户隔离的私有状态目录（Windows 为 `%LOCALAPPDATA%/agent-codexcli/logs`，macOS/Linux 为 `$XDG_STATE_HOME/agent-codexcli/logs` 或 `~/.local/state/agent-codexcli/logs`），且在启动 Codex 前完成建文件校验。`.log` 文件会记录完整提示词与命令输出（可能含敏感代码/数据），默认通过 `CODEX_MAX_LOG_FILES`（默认 `100`）自动清理旧日志。

## 工具列表

| 工具名 | 作用 | 主要参数 |
| --- | --- | --- |
| `codex_run` | 启动新任务或通过 `session_id` 恢复会话 | `prompt`, `cwd`, `session_id`, `sandbox`, `model`, `reasoning_effort`, `wait_seconds`, `foreground`, `worktree`, `add_dirs`, `images`, `skip_git_repo_check` |
| `codex_review` | 执行代码审查（`codex exec review`，默认只读） | `cwd`, `uncommitted`, `base`, `commit`, `prompt`, `title`, `sandbox`, `model`, `reasoning_effort`, `wait_seconds`, `foreground` |
| `codex_wait` | 等待运行中的任务完成，超时则返回精简状态 | `task_id`, `wait_seconds` |
| `codex_status` | 非阻塞查询单个任务或列出全部受管任务，可只读查看 `new_messages` | `task_id`（可选） |
| `codex_steer` | 中断并恢复会话（默认），或向会话排队追加消息 | `prompt`, `task_id` / `session_id`, `mode`（`interrupt` \| `queue`）, `cwd`, `sandbox`, `model`, `reasoning_effort`, `wait_seconds`, `foreground`（仅限 `interrupt`）, `queue_resume` |
| `codex_cancel` | 强制终止运行中的任务及其子进程树 | `task_id` |

## 环境变量

| 变量名 | 默认值 | 说明 |
| --- | --- | --- |
| `CODEX_DEFAULT_MODEL` | *（未设置 — 继承 `~/.codex/config.toml`）* | 未显式传参时使用的默认 `--model`（审查模式同步设置 `review_model`）。 |
| `CODEX_DEFAULT_REASONING_EFFORT` | *（未设置 — 继承 `~/.codex/config.toml`）* | 未显式传参时使用的默认 `model_reasoning_effort`。 |
| `CODEX_DEFAULT_SANDBOX` | `workspace-write` | 新建 `codex_run` 任务的默认沙箱模式（`workspace-write`、`danger-full-access` 或 `read-only`）。 |
| `CODEX_DEFAULT_WAIT_SECONDS` | `300` | `codex_run`、`codex_review` 与 `interrupt` 模式 `codex_steer` 的首次同步等待秒数（0–600；Antigravity 建议设为 `165`）。 |
| `CODEX_DEFAULT_POLL_WAIT_SECONDS` | `180` | `codex_wait` 的等待秒数（0–600；Antigravity 建议设为 `165`）。 |
| `CODEX_FOREGROUND` | `true` | 桌面终端可用时默认打开前台实时窗口。 |
| `CODEX_FOREGROUND_AUTO_CLOSE` | `false` | 任务完成后自动关闭窗口。 |
| `CODEX_FOREGROUND_AUTO_CLOSE_DELAY_SECONDS` | `8` | 自动关闭前的延迟（0–60 秒）。 |
| `CODEX_FOREGROUND_CLOSE_CANCELS_TASK` | `true` | 运行中手动关闭前台窗口时取消任务。 |
| `CODEX_CONFIG_PATH` | 平台的用户配置路径 | 指定 `config.json` 的路径。 |
| `CODEX_CLI_PATH` | 自动探测 | 显式指定或从绝对 `PATH` 查找 `codex` / `codex.exe` / npm `codex.js`。 |
| `CODEX_LOG_DIR` | 私有用户状态目录 | 存放各任务 `.log` 诊断日志的目录（会在启动 Codex 前预先打开）。 |
| `CODEX_MAX_TASKS` | `50` | 内存中保留的已完成任务数量上限（5–500）。 |
| `CODEX_MAX_CONCURRENT_TASKS` | `8` | 允许同时运行的最大 Codex 任务并发数（1–50）。 |
| `CODEX_MAX_LOG_FILES` | `100` | `CODEX_LOG_DIR` 中保留的 `codex_*.log` 文件数量上限（`0` 表示不自动清理，上限 `10000`）。 |
| `CODEX_EXTRA_RATE_LIMIT_PATTERNS` | *（空）* | 逗号分隔的额外正则或子串，用于自定义 Provider 限流识别。 |
| `CODEX_DISABLE_RESET_CARD_GUARD` | `0` | 设为 `1` 或 `true` 可关闭内建的 `/usage` 与重置卡提示词拦截。 |

## 开发与测试

```bash
npm install
npm run typecheck
npm run build
npm test
```

`npm test` 会依次执行 TypeScript 类型检查、构建 `dist/`，并基于内置模拟 Codex CLI（`tests/fake-codex.mjs`）运行 `tests/regression.test.mjs` 全量回归测试。

## 开源协议

[MIT](./LICENSE)
