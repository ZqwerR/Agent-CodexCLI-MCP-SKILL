import fs from "node:fs";
import path from "node:path";
import { createInterface } from "node:readline/promises";
import { fileURLToPath } from "node:url";
import { loadConfig, loadUserConfigFileStrict, resolveConfigPath, writeUserConfigFile, type UserConfigFile } from "./config.js";

const usage = `Usage: agent-codexcli setup [--config <path>] [--show | --reset]
  --config <path>  Select the config file (also accepts --config=<path>).
  --show           Print the saved settings and effective server config.
  --reset          Delete the saved settings file.
  -h, --help       Show this help.
`;

async function promptForConfig(
  configPath: string,
  input: NodeJS.ReadableStream,
  output: NodeJS.WritableStream,
): Promise<UserConfigFile> {
  const readline = createInterface({ input, output, crlfDelay: Infinity });
  const lines = readline[Symbol.asyncIterator]();

  async function ask(label: string, fallback: string | number): Promise<string> {
    output.write(`${label} [${fallback}] `);
    const line = await lines.next();
    if (line.done) throw new Error("Setup ended before all answers were received.");
    return line.value.trim() || String(fallback);
  }

  async function askChoice<const T extends string>(label: string, fallback: T, choices: readonly T[]): Promise<T> {
    for (;;) {
      const answer = (await ask(label, fallback)).toLowerCase();
      const choice = choices.find((option) => option === answer);
      if (choice !== undefined) return choice;
      output.write(`Choose ${choices.join(", ")}.\n`);
    }
  }

  async function askToggle(label: string, fallback: boolean, on = "y", off = "n"): Promise<boolean> {
    for (;;) {
      const answer = (await ask(`${label} (${on}/${off})`, fallback ? on : off)).toLowerCase();
      if ([on, "y", "yes", "true", "1", "on"].includes(answer)) return true;
      if ([off, "n", "no", "false", "0", "off"].includes(answer)) return false;
      output.write(`Enter ${on} or ${off}.\n`);
    }
  }

  async function askSeconds(label: string, fallback: number, max: number): Promise<number> {
    for (;;) {
      const answer = await ask(`${label} (0-${max})`, fallback);
      const seconds = Number(answer);
      if (/^\d+$/.test(answer) && seconds <= max) return seconds;
      output.write(`Enter a whole number from 0 to ${max}.\n`);
    }
  }

  try {
    output.write(`Config file: ${configPath}\nPress Enter to keep the value shown in brackets.\n`);
    let saved: UserConfigFile = {};
    try {
      saved = loadUserConfigFileStrict(configPath).config;
    } catch (error) {
      output.write(`Warning: ${error instanceof Error ? error.message : String(error)}\n`);
      if (await askChoice("Overwrite unreadable config file? (y/n)", "n", ["y", "n"]) === "n") {
        throw new Error("Setup cancelled. The config file was preserved.");
      }
    }
    const current = loadConfig({}, saved);
    saved.defaultForeground = await askToggle("Open a live terminal viewer", current.defaultForeground);
    saved.foregroundAutoClose = await askToggle("Auto-close the viewer after completion", current.foregroundAutoClose);
    if (saved.foregroundAutoClose) {
      saved.foregroundAutoCloseDelaySeconds = await askSeconds("Viewer auto-close delay in seconds", current.foregroundAutoCloseDelaySeconds, 60);
    }
    saved.foregroundCloseCancelsTask = await askToggle("Cancel the running task when its viewer is closed", current.foregroundCloseCancelsTask);

    const generic = { defaultWaitSeconds: 300, defaultPollWaitSeconds: 180 };
    const antigravity = { defaultWaitSeconds: 165, defaultPollWaitSeconds: 165 };
    const matches = (preset: typeof generic) => (
      current.defaultWaitSeconds === preset.defaultWaitSeconds && current.defaultPollWaitSeconds === preset.defaultPollWaitSeconds
    );
    const defaultPreset = matches(generic) ? "1" : matches(antigravity) ? "2" : "3";
    const preset = await askChoice("Host timeout preset (1=Generic 300s/180s, 2=Antigravity 165s/165s, 3=Custom)", defaultPreset, ["1", "2", "3"]);
    if (preset === "3") {
      saved.defaultWaitSeconds = await askSeconds("Initial wait in seconds", current.defaultWaitSeconds, 600);
      saved.defaultPollWaitSeconds = await askSeconds("Poll wait in seconds", current.defaultPollWaitSeconds, 600);
    } else {
      Object.assign(saved, preset === "1" ? generic : antigravity);
    }

    saved.defaultSandbox = await askChoice("Default sandbox for new codex_run tasks (workspace-write/danger-full-access/read-only)",
      current.defaultSandbox, ["workspace-write", "danger-full-access", "read-only"]);
    const model = await ask("Default model override (enter inherit to use ~/.codex/config.toml)", current.defaultModel ?? "inherit");
    saved.defaultModel = model.toLowerCase() === "inherit" ? undefined : model;
    const effort = await ask("Default reasoning effort override (enter inherit to use ~/.codex/config.toml)", current.defaultReasoningEffort ?? "inherit");
    saved.defaultReasoningEffort = effort.toLowerCase() === "inherit" ? undefined : effort;
    saved.disableResetCardGuard = !(await askToggle("Best-effort reset-card prompt guard", !current.disableResetCardGuard, "enabled", "disabled"));
    return saved;
  } finally {
    readline.close();
  }
}

export async function runSetupCli(
  argv: string[],
  options: { env?: NodeJS.ProcessEnv; input?: NodeJS.ReadableStream; output?: NodeJS.WritableStream } = {},
): Promise<number> {
  const { env = process.env, input = process.stdin, output = process.stdout } = options;
  let configOverride: string | undefined;
  let show = false;
  let reset = false;

  try {
    for (let i = 0; i < argv.length; i++) {
      const arg = argv[i];
      if (arg === "--help" || arg === "-h") {
        output.write(usage);
        return 0;
      }
      if (arg === "--show") {
        show = true;
      } else if (arg === "--reset") {
        reset = true;
      } else if (arg === "--config" || arg.startsWith("--config=")) {
        const value = arg === "--config" ? argv[++i]?.trim() : arg.slice("--config=".length).trim();
        if (!value || (arg === "--config" && value.startsWith("-"))) throw new Error("--config requires a path.");
        configOverride = path.resolve(value);
      } else {
        throw new Error(`Unknown option ${arg}. Use --help for usage.`);
      }
    }
    if (show && reset) throw new Error("Use either --show or --reset.");

    const configPath = configOverride ?? resolveConfigPath(env) ?? resolveConfigPath();
    if (!configPath) throw new Error("Could not locate the user config directory. Select a file with --config <path>.");

    if (show) {
      const saved = loadUserConfigFileStrict(configPath).config;
      const effective = loadConfig(env, saved);
      output.write(`Config file: ${configPath}\nSaved settings:\n${JSON.stringify(saved, null, 2)}\n`);
      output.write(`Effective config:\n${JSON.stringify(effective, null, 2)}\n`);
      return 0;
    }
    if (reset) {
      fs.rmSync(configPath, { force: true });
      output.write(`Reset saved configuration at ${configPath}\n`);
      return 0;
    }

    writeUserConfigFile(configPath, await promptForConfig(configPath, input, output));
    const snippet = {
      mcpServers: {
        "agent-codexcli": {
          command: "node",
          args: [fileURLToPath(new URL("./index.js", import.meta.url))],
          env: { CODEX_CONFIG_PATH: path.resolve(configPath) },
        },
      },
    };
    output.write(`\nSaved configuration to ${configPath}\n`);
    output.write(`\nPaste this into mcp_config.json:\n${JSON.stringify(snippet, null, 2)}\n`);
    output.write("\nThe server loads saved preferences automatically. Environment variables and per-call arguments can override them.\n");
    return 0;
  } catch (error) {
    output.write(`Setup error: ${error instanceof Error ? error.message : String(error)}\n`);
    return 1;
  }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  process.exitCode = await runSetupCli(process.argv.slice(2));
}
