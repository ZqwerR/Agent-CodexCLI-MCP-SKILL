import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import { once } from "node:events";
import { createRequire, syncBuiltinESMExports } from "node:module";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { createInterface } from "node:readline";
import test from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath, pathToFileURL } from "node:url";

const project = path.resolve(
  process.env.AGENT_CODEXCLI_PROJECT ?? fileURLToPath(new URL("..", import.meta.url))
);
const fromDist = (file) => import(pathToFileURL(path.join(project, "dist", file)));
const {
  findOnAbsolutePath, getPackageVersion, loadConfig, parseBooleanSetting, readUserConfigFile,
  resolveCodexInvocation, resolveConfigPath, resolveGitExecutable, writeUserConfigFile,
} = await fromDist("config.js");
const {
  canLaunchForegroundTerminal, defaultForegroundLauncher, ForegroundSession, formatWindowsArguments,
  planWindowsForegroundLaunches,
} = await fromDist("foreground.js");
const { detectRateLimit, validatePromptNoResetCard } = await fromDist("guards.js");
const { CodexEventAccumulator } = await fromDist("jsonl.js");
const { captureGitSnapshot, collectGitSummary, findGitRoot } = await fromDist("git.js");
const { CodexChild, stopPosixGroup } = await fromDist("process.js");
const { buildCodexArgs, buildCodexQueueArgs, CodexTaskManager } = await fromDist("runner.js");
const fake = fileURLToPath(new URL("./fake-codex.mjs", import.meta.url));

const cleanups = new WeakMap();

function cleanup(t, action) {
  if (!cleanups.has(t)) {
    const actions = [];
    cleanups.set(t, actions);
    t.after(async () => {
      const failures = [];
      for (const run of actions.reverse()) {
        try { await run(); } catch (error) { failures.push(error); }
      }
      if (failures.length) throw new AggregateError(failures, failures.map(String).join("\n"));
    });
  }
  cleanups.get(t).push(action);
}

function scratch(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agent-codexcli-regression-"));
  cleanup(t, () => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5 }));
  return dir;
}

function manager(t, envOverrides = {}, foregroundLauncher) {
  const dir = scratch(t);
  const logDir = path.join(dir, "log");
  const tasks = new CodexTaskManager(loadConfig({ CODEX_LOG_DIR: logDir, CODEX_FOREGROUND: "0", ...envOverrides }), {
    command: process.execPath, prefixArgs: [fake],
  }, foregroundLauncher);
  cleanup(t, () => tasks.shutdownAll());
  return { tasks, dir, logDir, run: (prompt, options = {}) => tasks.run({
    prompt, cwd: dir, sandbox: "read-only", waitSeconds: 12, ...options,
  }) };
}

async function until(fn, timeout = 10000) {
  const end = Date.now() + timeout;
  do {
    const result = await fn();
    if (result) return result;
    await sleep(30);
  } while (Date.now() < end);
  assert.fail("condition did not become true before timeout");
}

function assertExited(pid) {
  if (process.platform !== "win32") {
    try {
      const status = execFileSync("ps", ["-p", String(pid), "-o", "stat="], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
      if (status.trim().startsWith("Z")) return;
    } catch (error) {
      if (error.status !== 1) throw error;
    }
  }
  assert.throws(() => process.kill(pid, 0), { code: "ESRCH" });
}

function assertTreeExited(output) {
  const pids = /root:(\d+) leaf:(\d+)/.exec(output);
  assert.ok(pids, output);
  assertExited(Number(pids[1]));
  assertExited(Number(pids[2]));
}

function viewerLauncher(t, nodeArgs = [], env = process.env) {
  const viewers = [];
  const launch = ({ nodePath, viewerScriptPath, handshakePath }) => {
    const child = spawn(nodePath, [...nodeArgs, viewerScriptPath, handshakePath], {
      windowsHide: true, stdio: ["pipe", "pipe", "pipe"], env,
    });
    const viewer = { child, handshakePath, output: "", stderr: "", closed: false, close: once(child, "close") };
    child.stdout.setEncoding("utf8").on("data", (chunk) => { viewer.output += chunk; });
    child.stderr.setEncoding("utf8").on("data", (chunk) => { viewer.stderr += chunk; });
    child.once("close", () => { viewer.closed = true; });
    viewers.push(viewer);
    cleanup(t, async () => {
      if (!viewer.closed) child.kill();
      await viewer.close;
    });
    return once(child, "spawn").then(() => true);
  };
  return { launch, viewers };
}

test("configuration separates initial and poll defaults, inherits model settings, uses private log dir, and clamps overrides", () => {
  const defaults = loadConfig({});
  assert.equal(defaults.defaultModel, undefined);
  assert.equal(defaults.defaultReasoningEffort, undefined);
  assert.equal(defaults.defaultSandbox, "workspace-write");
  assert.equal(defaults.disableResetCardGuard, false);
  assert.equal(defaults.defaultWaitSeconds, 300);
  assert.equal(defaults.defaultPollWaitSeconds, 180);
  assert.equal(defaults.defaultForeground, true);
  assert.equal(defaults.foregroundAutoClose, false);
  assert.equal(defaults.foregroundAutoCloseDelaySeconds, 8);
  assert.equal(defaults.foregroundCloseCancelsTask, true);
  assert.equal(defaults.maxConcurrentTasks, 8);
  assert.equal(defaults.maxLogFiles, 100);
  assert.equal(defaults.logDir.endsWith(path.join("agent-codexcli", "logs")), true);
  assert.notEqual(defaults.logDir, path.join(project, "logs"));

  const overrides = loadConfig({
    CODEX_DEFAULT_MODEL: "  gpt-5.4  ",
    CODEX_DEFAULT_REASONING_EFFORT: " high ",
    CODEX_DEFAULT_SANDBOX: "danger-full-access",
    CODEX_DISABLE_RESET_CARD_GUARD: "1",
    CODEX_DEFAULT_WAIT_SECONDS: "-2",
    CODEX_DEFAULT_POLL_WAIT_SECONDS: "999",
    CODEX_FOREGROUND: "0",
    CODEX_FOREGROUND_AUTO_CLOSE: "1",
    CODEX_FOREGROUND_AUTO_CLOSE_DELAY_SECONDS: "15",
    CODEX_FOREGROUND_CLOSE_CANCELS_TASK: "0",
    CODEX_MAX_CONCURRENT_TASKS: "0",
    CODEX_MAX_LOG_FILES: "25",
  });
  assert.equal(overrides.defaultModel, "gpt-5.4");
  assert.equal(overrides.defaultReasoningEffort, "high");
  assert.equal(overrides.defaultSandbox, "danger-full-access");
  assert.equal(overrides.disableResetCardGuard, true);
  assert.equal(overrides.defaultWaitSeconds, 0);
  assert.equal(overrides.defaultPollWaitSeconds, 600);
  assert.equal(overrides.defaultForeground, false);
  assert.equal(overrides.foregroundAutoClose, true);
  assert.equal(overrides.foregroundAutoCloseDelaySeconds, 15);
  assert.equal(overrides.foregroundCloseCancelsTask, false);
  assert.equal(loadConfig({ CODEX_FOREGROUND_AUTO_CLOSE_DELAY_SECONDS: "-1" }).foregroundAutoCloseDelaySeconds, 0);
  assert.equal(loadConfig({ CODEX_FOREGROUND_AUTO_CLOSE_DELAY_SECONDS: "99" }).foregroundAutoCloseDelaySeconds, 60);
  for (const value of ["1", "TRUE", " yes ", "on"]) assert.equal(parseBooleanSetting(value, false), true);
  for (const value of ["0", "FALSE", " no ", "off"]) assert.equal(parseBooleanSetting(value, true), false);
  assert.equal(parseBooleanSetting("invalid", true), true);
  assert.equal(parseBooleanSetting(undefined, false), false);
  assert.equal(overrides.maxConcurrentTasks, 1);
  assert.equal(overrides.maxLogFiles, 25);
  assert.equal(loadConfig({ CODEX_DEFAULT_SANDBOX: "invalid" }).defaultSandbox, "workspace-write");
  assert.equal(loadConfig({ CODEX_DISABLE_RESET_CARD_GUARD: "true" }).disableResetCardGuard, true);
});

test("user config supplies defaults for every setting and environment overrides take precedence", (t) => {
  const dir = scratch(t);
  const configPath = path.join(dir, "preferences", "config.json");
  const saved = {
    defaultForeground: false,
    foregroundAutoClose: true,
    foregroundAutoCloseDelaySeconds: 0,
    foregroundCloseCancelsTask: false,
    defaultSandbox: "read-only",
    defaultModel: "saved-model",
    defaultReasoningEffort: "high",
    defaultWaitSeconds: 165,
    defaultPollWaitSeconds: 0,
    disableResetCardGuard: true,
    maxTasks: 6,
    maxConcurrentTasks: 1,
    maxLogFiles: 0,
    logDir: "saved-logs",
    codexCliPath: "saved-codex",
    extraRateLimitPatterns: ["saved pattern"],
  };
  writeUserConfigFile(configPath, saved);
  const raw = fs.readFileSync(configPath, "utf8");
  assert.equal(raw, `${JSON.stringify(JSON.parse(raw), null, 2)}\n`);
  if (process.platform !== "win32") {
    assert.equal(fs.statSync(path.dirname(configPath)).mode & 0o777, 0o700);
    assert.equal(fs.statSync(configPath).mode & 0o777, 0o600);
  }

  const env = { CODEX_CONFIG_PATH: ` ${path.relative(process.cwd(), configPath)} ` };
  assert.equal(resolveConfigPath(env), configPath);
  assert.deepEqual(loadConfig(env), { ...saved, logDir: path.resolve(saved.logDir) });
  assert.deepEqual(loadConfig({
    ...env,
    CODEX_FOREGROUND: "true",
    CODEX_FOREGROUND_AUTO_CLOSE: "false",
    CODEX_FOREGROUND_AUTO_CLOSE_DELAY_SECONDS: "8",
    CODEX_FOREGROUND_CLOSE_CANCELS_TASK: "1",
    CODEX_DEFAULT_SANDBOX: "workspace-write",
    CODEX_DEFAULT_MODEL: " env-model ",
    CODEX_DEFAULT_REASONING_EFFORT: "  ",
    CODEX_DEFAULT_WAIT_SECONDS: "0",
    CODEX_DEFAULT_POLL_WAIT_SECONDS: "4",
    CODEX_DISABLE_RESET_CARD_GUARD: "0",
    CODEX_MAX_TASKS: "9",
    CODEX_MAX_CONCURRENT_TASKS: "2",
    CODEX_MAX_LOG_FILES: "7",
    CODEX_LOG_DIR: " env-logs ",
    CODEX_CLI_PATH: " env-codex ",
    CODEX_EXTRA_RATE_LIMIT_PATTERNS: " env pattern ,, other ",
  }), {
    defaultForeground: true,
    foregroundAutoClose: false,
    foregroundAutoCloseDelaySeconds: 8,
    foregroundCloseCancelsTask: true,
    defaultSandbox: "workspace-write",
    defaultModel: "env-model",
    defaultReasoningEffort: undefined,
    defaultWaitSeconds: 0,
    defaultPollWaitSeconds: 4,
    disableResetCardGuard: false,
    maxTasks: 9,
    maxConcurrentTasks: 2,
    maxLogFiles: 7,
    logDir: path.resolve("env-logs"),
    codexCliPath: "env-codex",
    extraRateLimitPatterns: ["env pattern", "other"],
  });
  assert.equal(loadConfig({ ...env, CODEX_DEFAULT_MODEL: "" }).defaultModel, undefined);
  assert.deepEqual(loadConfig({ ...env, CODEX_EXTRA_RATE_LIMIT_PATTERNS: "" }).extraRateLimitPatterns, []);
  assert.equal(loadConfig({ ...env, CODEX_FOREGROUND: "invalid" }).defaultForeground, false);
  assert.equal(loadConfig({ ...env, CODEX_DEFAULT_SANDBOX: "invalid" }).defaultSandbox, "read-only");
  assert.equal(loadConfig({ ...env, CODEX_DEFAULT_WAIT_SECONDS: "invalid" }).defaultWaitSeconds, 165);
});

test("config path follows platform conventions and a synthetic environment ignores the host config", (t) => {
  const dir = scratch(t);
  const configUnder = (base) => path.join(base, "agent-codexcli", "config.json");
  const preferred = path.join(dir, "preferred");
  const fallback = path.join(dir, "fallback");
  if (process.platform === "win32") {
    assert.equal(resolveConfigPath({ APPDATA: ` ${preferred} `, LOCALAPPDATA: fallback }), configUnder(preferred));
    assert.equal(resolveConfigPath({ APPDATA: " ", LOCALAPPDATA: ` ${fallback} ` }), configUnder(fallback));
  } else {
    assert.equal(resolveConfigPath({ XDG_CONFIG_HOME: ` ${preferred} `, HOME: fallback }), configUnder(preferred));
    assert.equal(resolveConfigPath({ XDG_CONFIG_HOME: " ", HOME: ` ${fallback} ` }), configUnder(path.join(fallback, ".config")));
  }
  const previousPath = process.env.CODEX_CONFIG_PATH;
  const defaults = loadConfig({});
  try {
    const hostConfig = configUnder(dir);
    writeUserConfigFile(hostConfig, { defaultModel: "host-config-model", defaultForeground: false });
    process.env.CODEX_CONFIG_PATH = hostConfig;
    assert.equal(resolveConfigPath(), hostConfig);
    assert.equal(resolveConfigPath({}), undefined);
    assert.deepEqual(loadConfig({}), defaults);
  } finally {
    if (previousPath === undefined) delete process.env.CODEX_CONFIG_PATH;
    else process.env.CODEX_CONFIG_PATH = previousPath;
  }
});

test("malformed files fall back and partially valid files retain only sanitized, bounded settings", (t) => {
  const dir = scratch(t);
  const configPath = path.join(dir, "config.json");
  const defaults = loadConfig({});
  const loadSaved = () => loadConfig({ CODEX_CONFIG_PATH: configPath });
  assert.deepEqual(readUserConfigFile(undefined), {});
  assert.deepEqual(readUserConfigFile(dir), {});
  assert.deepEqual(loadSaved(), defaults);
  for (const malformed of ['{"defaultForeground":', "null", "[]", '"text"', "42"]) {
    fs.writeFileSync(configPath, malformed);
    assert.deepEqual(readUserConfigFile(configPath), {});
    assert.deepEqual(loadSaved(), defaults);
  }
  fs.writeFileSync(configPath, JSON.stringify({
    defaultForeground: "false",
    foregroundAutoClose: true,
    foregroundAutoCloseDelaySeconds: 99,
    foregroundCloseCancelsTask: 0,
    defaultSandbox: "unrecognized",
    defaultModel: "  saved-model  ",
    defaultReasoningEffort: "  ",
    defaultWaitSeconds: "25",
    defaultPollWaitSeconds: -1,
    disableResetCardGuard: {},
    maxTasks: 5.5,
    maxConcurrentTasks: 200,
    maxLogFiles: -1,
    logDir: "bad\0path",
    codexCliPath: ["cmd"],
    extraRateLimitPatterns: ["  quota  ", 15, " ", null, "limit, retry"],
    unknown: "ignored",
  }));
  const sanitized = {
    foregroundAutoClose: true,
    foregroundAutoCloseDelaySeconds: 60,
    defaultModel: "saved-model",
    defaultPollWaitSeconds: 0,
    maxConcurrentTasks: 50,
    maxLogFiles: 0,
    extraRateLimitPatterns: ["quota", "limit, retry"],
  };
  assert.deepEqual(readUserConfigFile(configPath), sanitized);
  assert.deepEqual(loadSaved(), { ...defaults, ...sanitized });
});

test("blank log directory overrides use the saved directory or platform default", (t) => {
  const dir = scratch(t);
  const configPath = path.join(dir, "config.json");
  const savedLogDir = path.join(dir, "saved-logs");
  const env = { CODEX_CONFIG_PATH: configPath, LOCALAPPDATA: dir, XDG_STATE_HOME: dir };
  const defaultLogDir = path.join(dir, "agent-codexcli", "logs");
  for (const override of ["", " \t "]) {
    assert.equal(loadConfig({ ...env, CODEX_LOG_DIR: override }).logDir, defaultLogDir);
  }
  writeUserConfigFile(configPath, { logDir: savedLogDir });
  for (const override of ["", " \t "]) {
    assert.equal(loadConfig({ ...env, CODEX_LOG_DIR: override }).logDir, savedLogDir);
  }
});

test("POSIX config discovery ignores relative XDG and HOME paths and uses the system home as a fallback", {
  skip: process.platform === "win32",
}, (t) => {
  const dir = scratch(t);
  const tail = path.join(".config", "agent-codexcli", "config.json");
  assert.equal(resolveConfigPath({ XDG_CONFIG_HOME: " relative-dir ", HOME: ` ${dir} ` }), path.join(dir, tail));
  assert.equal(resolveConfigPath({ XDG_CONFIG_HOME: "config", HOME: "relative-home" }), undefined);
  assert.equal(resolveConfigPath({ CODEX_CONFIG_PATH: " ./config.json " }), path.resolve("config.json"));

  const configUrl = pathToFileURL(path.join(project, "dist", "config.js")).href;
  const env = { ...process.env, XDG_CONFIG_HOME: "relative-dir" };
  delete env.HOME;
  delete env.CODEX_CONFIG_PATH;
  const script = `import os from 'node:os';
    import { resolveConfigPath } from ${JSON.stringify(configUrl)};
    console.log(JSON.stringify([os.homedir(), resolveConfigPath()]));`;
  const [systemHome, resolved] = JSON.parse(execFileSync(process.execPath, ["--input-type=module", "-e", script], {
    env, encoding: "utf8", timeout: 5000,
  }));
  assert.equal(resolved, path.join(systemHome, tail));
});

test("runtime and setup accept a config file with a UTF-8 BOM", (t) => {
  const configPath = path.join(scratch(t), "config.json");
  fs.writeFileSync(configPath, '\ufeff{"defaultModel":"bom-model"}');
  assert.equal(loadConfig({ CODEX_CONFIG_PATH: configPath }).defaultModel, "bom-model");
  const shown = execFileSync(process.execPath, [path.join(project, "dist", "setup.js"), "--show", "--config", configPath], {
    encoding: "utf8", windowsHide: true, timeout: 5000,
  });
  assert.match(shown, /Saved settings:\s*{\s*"defaultModel": "bom-model"/);
});

test("writing config updates the target of a symlink and preserves dangling symlinks", (t) => {
  const dir = scratch(t);
  const configPath = path.join(dir, "config.json");
  const targetPath = path.join(dir, "target", "saved.json");
  writeUserConfigFile(targetPath, { defaultModel: "before" });
  try {
    fs.symlinkSync(targetPath, configPath, "file");
  } catch (error) {
    if (!["EPERM", "EACCES", "ENOSYS", "ENOTSUP"].includes(error.code)) throw error;
    return t.skip(`File symlink creation unavailable (${error.code})`);
  }
  writeUserConfigFile(configPath, { defaultModel: "after" });
  assert.ok(fs.lstatSync(configPath).isSymbolicLink());
  assert.deepEqual(readUserConfigFile(targetPath), { defaultModel: "after" });
  fs.unlinkSync(targetPath);
  assert.throws(() => writeUserConfigFile(configPath, {}), /config symlink/i);
  assert.ok(fs.lstatSync(configPath).isSymbolicLink());
  assert.equal(fs.existsSync(targetPath), false);
});

test("setup reports unreadable config and requires explicit consent before replacing it", (t) => {
  const dir = scratch(t);
  const configPath = path.join(dir, "config.json");
  const setup = (input, ...args) => {
    const result = spawnSync(process.execPath, [path.join(project, "dist", "setup.js"), "--config", configPath, ...args], {
      input, encoding: "utf8", windowsHide: true, timeout: 5000,
    });
    assert.ifError(result.error);
    return result;
  };
  fs.mkdirSync(configPath);
  const directoryShown = setup("", "--show");
  assert.equal(directoryShown.status, 1);
  assert.match(directoryShown.stdout, /Cannot read config file/i);
  const directoryDeclined = setup("n\n");
  assert.equal(directoryDeclined.status, 1);
  assert.match(directoryDeclined.stdout, /Overwrite unreadable config file\? \(y\/n\) \[n\]/);
  assert.ok(fs.statSync(configPath).isDirectory());
  fs.rmdirSync(configPath);

  for (const corrupt of ['{"incomplete":', '[]']) {
    fs.writeFileSync(configPath, corrupt);
    const shown = setup("", "--show");
    assert.equal(shown.status, 1);
    assert.match(shown.stdout, /Cannot read config file/i);
    for (const answer of ["n", ""]) {
      const declined = setup(`${answer}\n`);
      assert.equal(declined.status, 1);
      assert.match(declined.stdout, /Overwrite unreadable config file\? \(y\/n\) \[n\]/);
      assert.equal(fs.readFileSync(configPath, "utf8"), corrupt);
    }
  }
  const confirmed = setup(`y\n${"\n".repeat(8)}`);
  assert.equal(confirmed.status, 0, confirmed.stdout);
  assert.match(confirmed.stdout, /Cannot read config file/i);
  assert.equal(readUserConfigFile(configPath).defaultWaitSeconds, 300);
});

test("standalone setup saves piped answers, keeps saved values on Enter, and prints a usable MCP snippet", (t) => {
  const dir = scratch(t);
  const configPath = path.join(dir, "setup config", "config.json");
  writeUserConfigFile(configPath, { maxTasks: 21 });
  const env = { ...process.env, CODEX_CONFIG_PATH: configPath, CODEX_FOREGROUND: "1" };
  const setupPath = path.join(project, "dist", "setup.js");
  const runSetup = (answers, ...args) => execFileSync(process.execPath, [setupPath, ...args], {
    env, encoding: "utf8", windowsHide: true, timeout: 5000, input: `${answers.join("\r\n")}\r\n`,
  });

  const output = runSetup(["n", "y", "61", "12", "n", "2", "read-only", "saved-model", "high", "disabled"]);
  assert.match(output, /Enter a whole number from 0 to 60/);
  assert.ok(output.includes(`Saved configuration to ${configPath}`));
  const snippet = JSON.parse(output.split("Paste this into mcp_config.json:\n")[1].split("\n\n")[0]);
  assert.deepEqual(snippet.mcpServers["agent-codexcli"], {
    command: "node", args: [path.join(project, "dist", "index.js")], env: { CODEX_CONFIG_PATH: configPath },
  });
  const saved = {
    defaultForeground: false,
    foregroundAutoClose: true,
    foregroundAutoCloseDelaySeconds: 12,
    foregroundCloseCancelsTask: false,
    defaultWaitSeconds: 165,
    defaultPollWaitSeconds: 165,
    defaultSandbox: "read-only",
    defaultModel: "saved-model",
    defaultReasoningEffort: "high",
    disableResetCardGuard: true,
    maxTasks: 21,
  };
  const configEnv = { CODEX_CONFIG_PATH: configPath };
  assert.deepEqual(readUserConfigFile(configPath), saved);
  assert.deepEqual(loadConfig(configEnv), { ...loadConfig({}), ...saved });
  runSetup(Array(9).fill(""));
  assert.deepEqual(readUserConfigFile(configPath), saved);

  runSetup(["", "n", "", "3", "0", "600", "", "inherit", "INHERIT", "enabled"]);
  const custom = loadConfig(configEnv);
  assert.equal(custom.defaultWaitSeconds, 0);
  assert.equal(custom.defaultPollWaitSeconds, 600);
  assert.equal(custom.foregroundAutoClose, false);
  assert.equal(custom.foregroundAutoCloseDelaySeconds, 12);
  assert.equal(custom.defaultModel, undefined);
  assert.equal(custom.defaultReasoningEffort, undefined);
  assert.equal(custom.disableResetCardGuard, false);

  const genericPath = path.join(dir, "generic.json");
  runSetup(Array(8).fill(""), `--config=${genericPath}`);
  assert.equal(loadConfig({ CODEX_CONFIG_PATH: genericPath }).defaultWaitSeconds, 300);
  assert.equal(loadConfig({ CODEX_CONFIG_PATH: genericPath }).defaultPollWaitSeconds, 180);
  assert.equal(loadConfig({ CODEX_CONFIG_PATH: genericPath }).defaultForeground, true);
});

test("index setup --show and --reset exit successfully without speaking MCP stdio", (t) => {
  const dir = scratch(t);
  const configPath = path.join(dir, "saved config.json");
  const otherPath = path.join(dir, "other.json");
  writeUserConfigFile(configPath, { defaultModel: "saved-model", defaultPollWaitSeconds: 165 });
  writeUserConfigFile(otherPath, { defaultModel: "other-model" });
  const runSetup = (...args) => execFileSync(process.execPath, [path.join(project, "dist", "index.js"), "setup", ...args], {
    env: { ...process.env, CODEX_CONFIG_PATH: otherPath, CODEX_DEFAULT_MODEL: "env-model" },
    encoding: "utf8", windowsHide: true, timeout: 5000,
    input: '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{}}\n',
    stdio: ["pipe", "pipe", "pipe"],
  });
  const shown = runSetup("--show", "--config", configPath);
  assert.ok(shown.includes(configPath));
  assert.doesNotMatch(shown, /jsonrpc/);
  const [savedText, effectiveText] = shown.split("Saved settings:\n")[1].split("Effective config:\n");
  assert.deepEqual(JSON.parse(savedText), { defaultModel: "saved-model", defaultPollWaitSeconds: 165 });
  assert.equal(JSON.parse(effectiveText).defaultModel, "env-model");
  assert.ok(runSetup("--reset", `--config=${configPath}`).includes(`Reset saved configuration at ${configPath}`));
  assert.equal(fs.existsSync(configPath), false);
  assert.match(runSetup("--reset", "--config", configPath), /Reset saved configuration/);
  assert.equal(fs.existsSync(otherPath), true);
  assert.match(runSetup("-h"), /Usage: agent-codexcli setup/);
});

test("foreground viewer displays live events and exits immediately after completion when configured", { timeout: 20000 }, async (t) => {
  const { launch, viewers } = viewerLauncher(t);
  const { run, tasks, dir } = manager(t, {
    CODEX_FOREGROUND: "1", CODEX_FOREGROUND_AUTO_CLOSE: "1", CODEX_FOREGROUND_AUTO_CLOSE_DELAY_SECONDS: "0",
  }, launch);
  const started = await run("VIEWER", { waitSeconds: 0 });
  const viewer = viewers[0];
  await until(() => viewer.output.includes("Viewer progress"));
  assert.equal(tasks.getStatus(started.task_id).status, "running");
  assert.equal(fs.existsSync(viewer.handshakePath), false);
  assert.ok(viewer.handshakePath.endsWith(`${started.task_id}.viewer.json`));
  assert.match(viewer.output, /Task: codex_.*\r?\nMode: exec\r?\nCWD: /);
  assert.match(viewer.output, /\[Session\] session-test/);
  assert.match(viewer.output, /\[Cmd\] check files/);
  assert.match(viewer.output, /\[Cmd exit=2\] check files\r?\ncommand failed/);
  const fullCommand = `run\t\tchecks\r\non ${"folder/".repeat(40)}report.txt`;
  const abbreviated = (`run checks on ${"folder/".repeat(40)}`).slice(0, 219) + "…";
  const commandLines = viewer.output.split("\n").filter((line) => line.includes("run checks"));
  assert.deepEqual(commandLines, [`[Cmd] ${abbreviated}`, `[Cmd exit=0] ${abbreviated}`]);
  assert.match(viewer.output, /\[Files\] notes\.txt/);
  assert.match(viewer.output, /\[Codex\]\r?\nViewer progress/);
  assert.doesNotMatch(viewer.output, /unrecognized configuration settings/);
  fs.writeFileSync(path.join(dir, "conversation-viewer-finish"), "");
  const finished = await tasks.waitForTask(started.task_id, 12);
  assert.equal(finished.status, "completed", finished.error);
  const log = fs.readFileSync(finished.log_path, "utf8");
  assert.equal(log.split(JSON.stringify(fullCommand)).length - 1, 2);
  assert.deepEqual(await viewer.close, [0, null], viewer.stderr);
  assert.match(viewer.output, /Status: completed\r?\nElapsed: .*s\r?\nTokens: input 7, output 3/);
  assert.match(viewer.output, /Changed files: notes\.txt\r?\nLog path: /);
  assert.equal(viewer.output.match(/Viewer finished/g)?.length, 1);
  assert.doesNotMatch(viewer.output, /Final message:/);
  assertExited(viewer.child.pid);
});

test("viewer formats TTY output, honors NO_COLOR, and sanitizes plain and colored output", { timeout: 15000 }, async (t) => {
  const dir = scratch(t);
  const preload = path.join(dir, "tty.cjs");
  fs.writeFileSync(preload, "Object.defineProperty(process.stdout, 'isTTY', { value: true });\n");
  const env = { ...process.env };
  delete env.NO_COLOR;

  async function render(id, nodeArgs, viewerEnv) {
    const handshakePath = path.join(dir, `${id}.json`);
    const session = await ForegroundSession.start({
      handshakePath, title: "Regression", autoClose: true, autoCloseDelaySeconds: 0, onEarlyClose() {},
    });
    cleanup(t, () => session.close());
    session.writeHeader({ id: "palette", cwd: dir, mode: "exec" });
    session.handleJsonlEvent({ event: { type: "thread.started" }, sessionId: "viewer-test", rateLimited: false });
    const item = (type, properties, eventType = "item.completed") => session.handleJsonlEvent({
      event: { type: eventType, item: { type, ...properties } }, rateLimited: false,
    });
    item("command_execution", { command: "checking" }, "item.started");
    item("command_execution", { command: "pass", exit_code: 0, aggregated_output: "hidden success output" });
    item("command_execution", { command: "unknown", aggregated_output: "hidden unknown output" });
    item("command_execution", { command: "fail", exit_code: 2, stderr: "failed\x1b[2J\ntry again\x07" });
    item("command_execution", { command: "fail silently", exit_code: 1 });
    item("file_change", { changes: [{ path: "notes.txt" }] });
    item("error", { message: "Something went wrong" });
    session.handleStderrLine("Quota exhausted");
    item("agent_message", { text: "\x1b[34mDefault foreground\x1b[0m\nSecond line" });
    void session.finish({ status: "completed", elapsed_ms: 100, log_path: "viewer.log" });

    const { launch, viewers } = viewerLauncher(t, nodeArgs, viewerEnv);
    await launch({ handshakePath, nodePath: process.execPath, viewerScriptPath: path.join(project, "dist", "viewer.js") });
    const viewer = viewers[0];
    assert.deepEqual(await viewer.close, [0, null], viewer.stderr);
    return viewer.output;
  }

  const tty = await render("tty", ["--require", preload], env);
  assert.match(tty, /^\x1b\[36mTask: palette\n/);
  const styledLines = [
    "Prompt: (none)\x1b[0m", "",
    "\x1b[90m[Session] viewer-test\x1b[0m",
    "\x1b[90m[Cmd] checking\x1b[0m",
    "\x1b[90m[Cmd exit=0] pass\x1b[0m",
    "\x1b[90m[Cmd exit=?] unknown\x1b[0m",
    "\x1b[93m[Cmd exit=2] fail\x1b[0m",
    "\x1b[91mfailed", "try again\x1b[0m",
    "\x1b[93m[Cmd exit=1] fail silently\x1b[0m",
    "\x1b[35m[Files] notes.txt\x1b[0m",
    "\x1b[91m[Error] Something went wrong\x1b[0m",
    "\x1b[93m[Rate limit] Quota exhausted\x1b[0m", "",
    "\x1b[1;32m[Codex]\x1b[0m", "Default foreground", "Second line", "",
    "\x1b[32m── Codex task finished ──", "Status: completed",
  ];
  assert.ok(tty.includes(styledLines.join("\n")), JSON.stringify(tty));
  const plain = tty.replace(/\x1b\[[\d;]+m/g, "");
  assert.doesNotMatch(plain, /[\x07\x1b]/);
  assert.equal(await render("no-color", ["--require", preload], { ...env, NO_COLOR: "" }), plain);
  assert.equal(await render("non-tty", [], env), plain);
});

test("a window close cancels the entire Codex process tree by default", { timeout: 20000 }, async (t) => {
  const { launch, viewers } = viewerLauncher(t);
  const { run, tasks } = manager(t, {}, launch);
  const started = await run("TREE", { foreground: true, waitSeconds: 0 });
  const viewer = viewers[0];
  await until(() => /root:\d+ leaf:\d+/.test(viewer.output));
  assert.equal(viewer.child.kill(), true);
  await viewer.close;
  const cancelled = await tasks.waitForTask(started.task_id, 15);
  assert.equal(cancelled.status, "cancelled", cancelled.error);
  assert.match(cancelled.error, /foreground viewer window was closed/);
  assertTreeExited(viewer.output);
  assertExited(viewer.child.pid);
});

test("disabling close cancellation lets Codex finish after its viewer is killed", { timeout: 20000 }, async (t) => {
  const { launch, viewers } = viewerLauncher(t);
  const { run, tasks, dir } = manager(t, { CODEX_FOREGROUND: "1", CODEX_FOREGROUND_CLOSE_CANCELS_TASK: "0" }, launch);
  const started = await run("VIEWER", { waitSeconds: 0 });
  const viewer = viewers[0];
  await until(() => viewer.output.includes("Viewer progress"));
  assert.equal(viewer.child.kill(), true);
  await viewer.close;
  assert.equal(tasks.getStatus(started.task_id).status, "running");
  fs.writeFileSync(path.join(dir, "conversation-viewer-finish"), "");
  const completed = await tasks.waitForTask(started.task_id, 12);
  assert.equal(completed.status, "completed", completed.error);
  assert.equal(completed.final_message, "Viewer finished");
  assertExited(viewer.child.pid);
});

test("foreground false suppresses the configured default and is inherited across interrupt steer", async (t) => {
  const { launch, viewers } = viewerLauncher(t);
  const { run, tasks, dir, logDir } = manager(t, { CODEX_FOREGROUND: "1" }, launch);
  const started = await run("FAST", { foreground: false });
  assert.equal(started.status, "completed");
  const resumed = await tasks.steer({ taskId: started.task_id, prompt: "FAST", waitSeconds: 12 });
  assert.equal(resumed.status, "completed");
  assert.equal((await tasks.review({ cwd: dir, foreground: false, waitSeconds: 12 })).status, "completed");
  assert.equal(viewers.length, 0);
  assert.equal(fs.readdirSync(logDir).some((file) => file.endsWith(".viewer.json")), false);
});

test("the viewer stays open after a fast review and exits on Enter", { timeout: 20000 }, async (t) => {
  const { launch, viewers } = viewerLauncher(t);
  const { tasks, dir } = manager(t, {}, launch);
  const result = await tasks.review({ cwd: dir, foreground: true, waitSeconds: 12 });
  assert.equal(result.status, "completed", result.error);
  const viewer = viewers[0];
  await until(() => viewer.output.includes("Press Enter or close this window to exit."));
  assert.match(viewer.output, /Final message:\r?\nAuthoritative final output/);
  assert.equal(viewer.closed, false);
  viewer.child.stdin.write("\n");
  assert.deepEqual(await viewer.close, [0, null], viewer.stderr);
  assertExited(viewer.child.pid);
});

test("the viewer auto-closes after its countdown with stdin already at EOF", { timeout: 15000 }, async (t) => {
  const { launch, viewers } = viewerLauncher(t);
  const { run } = manager(t, {
    CODEX_FOREGROUND: "1", CODEX_FOREGROUND_AUTO_CLOSE: "1", CODEX_FOREGROUND_AUTO_CLOSE_DELAY_SECONDS: "1",
  }, launch);
  const result = run("FAST", { waitSeconds: 0 });
  assert.equal((await result).status, "running");
  const viewer = viewers[0];
  viewer.child.stdin.end();
  assert.deepEqual(await viewer.close, [0, null], viewer.stderr);
  assert.match(viewer.output, /Auto-closing in 1s\.\.\./);
  assertExited(viewer.child.pid);
});

test("the viewer waits for stdout drain before writing more frames and exits cleanly on EPIPE", { timeout: 15000 }, async (t) => {
  const dir = scratch(t);
  const preload = path.join(dir, "stdout.cjs");
  fs.writeFileSync(preload, `
    const readline = require('node:readline');
    const createInterface = readline.createInterface;
    let frames;
    let socket;
    readline.createInterface = (options) => {
      const reader = createInterface(options);
      if (frames) return reader;
      frames = reader;
      socket = options.input;
      let closed = false;
      reader.once('close', () => { closed = true; });
      // Catch calls after close even on Node versions that tolerate them.
      for (const method of ['pause', 'resume']) {
        const original = reader[method].bind(reader);
        reader[method] = () => {
          if (closed) throw new Error('readline.' + method + '() after close');
          return original();
        };
      }
      return reader;
    };
    require('node:module').syncBuiltinESMExports();

    const stdout = process.stdout;
    const write = stdout.write.bind(stdout);
    let waiting = false;
    stdout.write = (text) => {
      if (waiting) throw new Error('Wrote before stdout drained');
      const result = write(text);
      const summary = text.includes('Log path: summary-drain.log');
      if (!summary && (!text.includes('Task:') || text.includes('Task: summary-drain'))) return result;

      waiting = true;
      const drain = () => {
        waiting = false;
        stdout.emit('drain');
      };
      if (text.includes('socket-close-during-drain')) {
        frames.once('close', drain);
        setImmediate(() => socket.destroy());
      } else if (text.includes('broken-pipe')) {
        setImmediate(() => {
          stdout.emit('error', Object.assign(new Error('Broken pipe'), { code: 'EPIPE' }));
        });
      } else {
        setImmediate(drain);
      }
      return false;
    };
  `);
  for (const id of ["slow-stdout", "socket-close-during-drain", "summary-drain", "broken-pipe"]) {
    await t.test(id, async (t) => {
      const handshakePath = path.join(dir, `${id}.json`);
      const session = await ForegroundSession.start({
        handshakePath, title: "Regression", autoClose: id !== "summary-drain", autoCloseDelaySeconds: 0, onEarlyClose() {},
      });
      cleanup(t, () => session.close());
      session.writeHeader({ id, cwd: dir, mode: "exec" });
      const completes = id === "slow-stdout" || id === "summary-drain";
      if (completes) {
        session.handleJsonlEvent({ event: { type: "thread.started" }, sessionId: "viewer-test", rateLimited: false });
      }
      const { launch, viewers } = viewerLauncher(t, ["--require", preload]);
      await launch({ handshakePath, nodePath: process.execPath, viewerScriptPath: path.join(project, "dist", "viewer.js") });
      const viewer = viewers[0];
      if (id === "slow-stdout") await until(() => viewer.output.includes("[Session] viewer-test"));
      if (completes) void session.finish({ status: "completed", elapsed_ms: 100, log_path: `${id}.log` });
      if (id === "summary-drain") viewer.child.stdin.end("\n");
      assert.deepEqual(await viewer.close, [0, null], viewer.stderr);
      assert.match(viewer.output, new RegExp(`Task: ${id}`));
      if (completes) assert.match(viewer.output, /\[Session\] viewer-test[\s\S]*Status: completed/);
      if (id === "summary-drain") assert.match(viewer.output, /Status: completed[\s\S]*Press Enter/);
    });
  }
});

test("CI, Linux headless sessions, and launcher failures fall back to background", async (t) => {
  assert.equal(canLaunchForegroundTerminal({ CI: "TrUe", DISPLAY: ":0" }, "linux"), false);
  assert.equal(canLaunchForegroundTerminal({ CI: "1" }, "win32"), false);
  assert.equal(canLaunchForegroundTerminal({}, "linux"), false);
  assert.equal(canLaunchForegroundTerminal({ DISPLAY: ":0" }, "linux"), true);
  assert.equal(canLaunchForegroundTerminal({ WAYLAND_DISPLAY: "wayland-0" }, "linux"), true);
  assert.equal(canLaunchForegroundTerminal({}, "win32"), true);
  assert.equal(canLaunchForegroundTerminal({}, "darwin"), true);
  assert.equal(await defaultForegroundLauncher({}, { CI: "true" }), false);

  for (const launcher of [() => false, () => { throw new Error("terminal unavailable"); }, async () => {
    throw new Error("terminal launch rejected");
  }]) {
    let handshakePath;
    const { run } = manager(t, { CODEX_FOREGROUND: "1" }, (spec) => {
      handshakePath = spec.handshakePath;
      assert.ok(fs.existsSync(handshakePath));
      return launcher();
    });
    const completed = await run("FAST");
    assert.equal(completed.status, "completed", completed.error);
    assert.ok(handshakePath);
    await until(() => !fs.existsSync(handshakePath));
  }
});

test("foreground IPC rejects bad auth, delivers buffered completion to a late viewer, and closes its listener",
  { timeout: 15000 }, async (t) => {
    const handshakePath = path.join(scratch(t), "viewer.json");
    let earlyCloses = 0;
    const session = await ForegroundSession.start({
      handshakePath, title: "Regression", autoClose: true, autoCloseDelaySeconds: 0,
      onEarlyClose: () => { earlyCloses++; },
    });
    cleanup(t, () => session.close());
    if (process.platform !== "win32") assert.equal(fs.statSync(handshakePath).mode & 0o777, 0o600);
    const { port, token } = JSON.parse(fs.readFileSync(handshakePath, "utf8"));
    assert.match(token, /^[0-9a-f]{64}$/);
    const invalid = net.createConnection({ host: "127.0.0.1", port });
    cleanup(t, () => invalid.destroy());
    invalid.on("error", () => {});
    const invalidClosed = new Promise((resolve) => invalid.once("close", resolve));
    invalid.once("connect", () => invalid.write('{"type":"auth","token":"wrong"}\n'));
    await invalidClosed;
    assert.equal(earlyCloses, 0);

    session.writeHeader({ id: "late-viewer", cwd: project, mode: "exec" });
    const done = session.finish({ status: "completed", elapsed_ms: 100, log_path: "late.log" });
    const { launch, viewers } = viewerLauncher(t);
    await launch({ handshakePath, nodePath: process.execPath, viewerScriptPath: path.join(project, "dist", "viewer.js") });
    await done;
    const viewer = viewers[0];
    assert.deepEqual(await viewer.close, [0, null], viewer.stderr);
    assert.match(viewer.output, /Task: late-viewer[\s\S]*Status: completed/);
    assert.equal(earlyCloses, 0);
    assert.equal(fs.existsSync(handshakePath), false);
    const probe = net.createConnection({ host: "127.0.0.1", port });
    cleanup(t, () => probe.destroy());
    const [error] = await once(probe, "error");
    assert.equal(error.code, "ECONNREFUSED");
  });

test("shutdown cleans up foreground IPC when the launched viewer never connects", { timeout: 12000 }, async (t) => {
  let handshakePath;
  const { run, tasks } = manager(t, { CODEX_FOREGROUND: "1" }, (spec) => {
    handshakePath = spec.handshakePath;
    return true;
  });
  const started = await run("LONG", { waitSeconds: 0 });
  assert.ok(fs.existsSync(handshakePath));
  await tasks.shutdownAll();
  assert.equal(tasks.getStatus(started.task_id).status, "cancelled");
  assert.equal(fs.existsSync(handshakePath), false);
});

test("fast tasks publish completion before viewer connection and shutdown closes even evicted sessions", {
  timeout: 15000,
}, async (t) => {
  const launches = [];
  const { run, tasks } = manager(t, {
    CODEX_FOREGROUND: "1", CODEX_MAX_TASKS: "5",
    CODEX_FOREGROUND_AUTO_CLOSE: "1", CODEX_FOREGROUND_AUTO_CLOSE_DELAY_SECONDS: "0",
  }, (spec) => {
    launches.push(spec);
    return true;
  });
  const first = await run("FAST", { waitSeconds: 5 });
  assert.equal(first.status, "completed", first.error);
  assert.equal(tasks.getStatus(first.task_id).status, "completed");
  const handshakePath = launches[0].handshakePath;
  const { port } = JSON.parse(fs.readFileSync(handshakePath, "utf8"));
  for (let i = 0; i < 5; i++) {
    assert.equal((await run("FAST", { waitSeconds: 5 })).status, "completed");
  }
  assert.throws(() => tasks.getStatus(first.task_id), /Unknown task_id/);

  const { launch, viewers } = viewerLauncher(t);
  await launch(launches.at(-1));
  assert.deepEqual(await viewers[0].close, [0, null], viewers[0].stderr);
  assert.match(viewers[0].output, /Status: completed[\s\S]*Authoritative final output/);

  await tasks.shutdownAll();
  assert.ok(launches.every(({ handshakePath }) => !fs.existsSync(handshakePath)));
  const probe = net.createConnection({ host: "127.0.0.1", port });
  cleanup(t, () => probe.destroy());
  const [error] = await once(probe, "error");
  assert.equal(error.code, "ECONNREFUSED");
});

const windowsLaunchSpec = {
  nodePath: "C:\\Program Files\\nodejs\\node.exe",
  viewerScriptPath: "C:\\Test\\viewer.js",
  handshakePath: "C:\\Test\\viewer.json",
  title: "Codex task",
};

test("Windows plans Windows Terminal and direct launches for each available shell in priority order", () => {
  const terminal = "C:\\Terminal\\wt.exe";
  const shell = "C:\\Program Files\\PowerShell\\7\\pwsh.exe";
  const legacy = "C:\\Legacy\\powershell.exe";
  const system = "C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe";
  const localAppData = "C:\\Users\\Test\\AppData\\Local";
  const files = new Set([
    terminal, shell, legacy, system, "C:\\Windows\\System32\\conhost.exe",
    path.win32.join(localAppData, "Microsoft", "WindowsApps", "wt.exe"),
  ]);
  const candidates = planWindowsForegroundLaunches(windowsLaunchSpec, {
    PATH: 'C:\\Legacy; "C:\\Program Files\\PowerShell\\7" ;C:\\Terminal',
    LOCALAPPDATA: localAppData,
  }, (candidate) => files.has(candidate));

  assert.deepEqual(candidates.map(({ launcherPowerShell, command }) => [launcherPowerShell, command]), [
    [shell, terminal], [shell, shell], [legacy, terminal], [legacy, legacy], [system, terminal], [system, system],
  ]);
  const direct = candidates[1];
  assert.deepEqual(direct.args.slice(0, -1), ["-NoLogo", "-NoProfile", "-ExecutionPolicy", "Bypass", "-EncodedCommand"]);
  for (const { launcherPowerShell, args } of candidates.filter(({ command }) => command === terminal)) {
    assert.deepEqual(args, ["-w", "new", "new-tab", "--title", "Codex task", "--", launcherPowerShell, ...direct.args]);
  }
  const script = Buffer.from(direct.args.at(-1), "base64").toString("utf16le");
  assert.ok(script.includes("& 'C:\\Program Files\\nodejs\\node.exe' 'C:\\Test\\viewer.js' 'C:\\Test\\viewer.json'"));
});

test("Windows plans the WindowsApps wt alias and System32 PowerShell when PATH has neither", () => {
  const localAppData = "D:\\Test User\\AppData\\Local";
  const terminal = localAppData + "\\Microsoft\\WindowsApps\\wt.exe";
  const systemRoot = "D:\\OS";
  const shell = systemRoot + "\\System32\\WindowsPowerShell\\v1.0\\powershell.exe";
  const checked = [];
  const candidates = planWindowsForegroundLaunches(windowsLaunchSpec, {
    Path: ".;bin;C:relative;\\drive-relative;D:\\Tools", LOCALAPPDATA: localAppData, SystemRoot: systemRoot,
  }, (candidate) => {
    checked.push(candidate);
    return candidate === terminal || candidate === shell;
  });

  assert.deepEqual(candidates.map(({ command }) => command), [terminal, shell]);
  assert.ok(candidates.every(({ launcherPowerShell }) => launcherPowerShell === shell));
  assert.deepEqual(checked, ["D:\\Tools\\pwsh.exe", "D:\\Tools\\powershell.exe", shell, "D:\\Tools\\wt.exe", terminal]);
});

test("Windows deduplicates PowerShell paths case-insensitively and plans direct launches without Windows Terminal", () => {
  const pathDir = "c:\\windows\\system32\\windowspowershell\\v1.0";
  const shell = pathDir + "\\powershell.exe";
  const candidates = planWindowsForegroundLaunches(windowsLaunchSpec, {
    PATH: pathDir, LOCALAPPDATA: "C:\\Test\\Local",
  }, (candidate) => candidate.toLowerCase() === shell);

  assert.deepEqual(candidates.map(({ launcherPowerShell, command }) => [launcherPowerShell, command]), [[shell, shell]]);
  assert.deepEqual(planWindowsForegroundLaunches(windowsLaunchSpec, {}, () => false), []);
});

test("Windows discovery rejects executable-named directories and accepts app execution aliases", (t) => {
  const localAppData = "C:\\Test\\Local";
  const terminal = localAppData + "\\Microsoft\\WindowsApps\\wt.exe";
  const shell = "C:\\Tools\\powershell.exe";
  const directories = new Set(["C:\\Tools\\pwsh.exe", "C:\\Tools\\wt.exe"]);
  t.mock.method(fs, "lstatSync", (candidate) => {
    if (candidate === terminal || candidate === shell || directories.has(candidate)) {
      return { isDirectory: () => directories.has(candidate), isSymbolicLink: () => candidate === terminal };
    }
    throw Object.assign(new Error("Missing test path"), { code: "ENOENT" });
  });
  const accessed = [];
  t.mock.method(fs, "accessSync", (candidate) => {
    accessed.push(candidate);
  });

  const candidates = planWindowsForegroundLaunches(windowsLaunchSpec, { PATH: "C:\\Tools", LOCALAPPDATA: localAppData });
  assert.deepEqual(candidates.map(({ command }) => command), [terminal, shell]);
  assert.deepEqual(accessed, [shell, terminal]);
});

test("Windows sanitizes the Terminal title and quotes arguments with quotes and backslashes", () => {
  const candidates = planWindowsForegroundLaunches(
    { ...windowsLaunchSpec, title: 'Build;\r\nnext-tab\t\x00\x7f\u0085"quoted"' },
    { PATH: "C:\\Tools" },
    (candidate) => ["C:\\Tools\\wt.exe", "C:\\Tools\\pwsh.exe"].includes(candidate),
  );
  const terminalArgs = candidates[0].args;
  assert.deepEqual(terminalArgs.slice(3, 6), ["--title", 'Build next-tab "quoted"', "--"]);
  assert.equal(formatWindowsArguments(terminalArgs.slice(3, 6)), String.raw`--title "Build next-tab \"quoted\"" --`);
  assert.equal(
    formatWindowsArguments(["", "plain", "two words", 'say "hello"', 'left\\"right', "C:\\path with space\\", "C:\\plain\\"]),
    String.raw`"" plain "two words" "say \"hello\"" "left\\\"right" "C:\path with space\\"` + " C:\\plain\\",
  );
});

test("Windows retries a failed terminal launch and switches both shells when pwsh cannot start", {
  skip: process.platform !== "win32",
}, async (t) => {
  const dir = scratch(t);
  const [pwsh, powershell, terminal] = ["pwsh.exe", "powershell.exe", "wt.exe"].map((name) => path.join(dir, name));
  for (const executable of [pwsh, powershell, terminal]) fs.writeFileSync(executable, "");
  const env = { PATH: dir, SystemRoot: dir };
  const attempts = [];
  const results = [];
  const nodeChild = createRequire(import.meta.url)("node:child_process");
  const originalExecFile = nodeChild.execFile;
  nodeChild.execFile = (file, args, options, callback) => {
    attempts.push({ file, windowsHide: options.windowsHide, script: Buffer.from(args.at(-1), "base64").toString("utf16le") });
    callback(results.shift() ?? null, "", "");
  };
  syncBuiltinESMExports();

  try {
    const module = pathToFileURL(path.join(project, "dist", "foreground.js"));
    module.searchParams.set("mock", "windows-launcher");
    const { defaultForegroundLauncher: launch } = await import(module.href);
    const psEscape = (value) => value.replace(/['\u2018-\u201b]/g, "$&$&");
    const fileAssignment = (file) => "$startInfo.FileName = '" + psEscape(file) + "'";
    const immediateExit = Object.assign(new Error("Terminal exited with code 2"), { code: 2 });
    results.push(immediateExit);
    assert.equal(await launch(windowsLaunchSpec, env), true);
    assert.deepEqual(attempts.map(({ file }) => file), [pwsh, pwsh]);
    assert.ok(attempts[0].script.includes(fileAssignment(terminal)));
    assert.ok(attempts[1].script.includes(fileAssignment(pwsh)));
    assert.ok(attempts[0].windowsHide);
    assert.match(attempts[0].script, /\$startInfo\.UseShellExecute = \$true/);
    assert.match(attempts[0].script, /\$proc = \[System\.Diagnostics\.Process\]::Start\(\$startInfo\)/);
    assert.match(attempts[0].script, /\$proc\.WaitForExit\(300\) -and \$proc\.ExitCode -ne 0\) \{ exit \$proc\.ExitCode \}/);
    assert.match(attempts[0].script, /finally \{\n\s+\$proc\.Dispose\(\)/);

    attempts.length = 0;
    const brokenShell = Object.assign(new Error("pwsh could not start"), { code: "ENOENT" });
    results.push(brokenShell, brokenShell, immediateExit);
    assert.equal(await launch(windowsLaunchSpec, env), true);
    assert.deepEqual(attempts.map(({ file }) => file), [pwsh, pwsh, powershell, powershell]);
    assert.ok(attempts[2].script.includes(fileAssignment(terminal)));
    assert.ok(attempts[2].script.includes(psEscape(formatWindowsArguments([powershell]) + " -NoLogo")));
    assert.ok(attempts[3].script.includes(fileAssignment(powershell)));
  } finally {
    nodeChild.execFile = originalExecFile;
    syncBuiltinESMExports();
  }
});

test("Linux terminal launch retries after immediate failure and accepts a launcher that exits cleanly", {
  skip: process.platform !== "linux",
}, async (t) => {
  const dir = scratch(t);
  const trace = path.join(dir, "trace");
  for (const [name, code] of [["x-terminal-emulator", 1], ["kitty", 0], ["xterm", 0]]) {
    fs.writeFileSync(path.join(dir, name), `#!/bin/sh\necho ${name} >> "$TRACE"\nexit ${code}\n`, { mode: 0o700 });
  }
  assert.equal(await defaultForegroundLauncher({
    nodePath: process.execPath, viewerScriptPath: "viewer.js", handshakePath: "viewer.json", title: "Regression",
  }, { WAYLAND_DISPLAY: "wayland-0", PATH: dir, TRACE: trace }), true);
  assert.equal(fs.readFileSync(trace, "utf8"), "x-terminal-emulator\nkitty\n");
});

test("launch and poll use their distinct configured budgets when wait_seconds is omitted", async (t) => {
  const dir = scratch(t);
  const taskManager = new CodexTaskManager(loadConfig({
    CODEX_LOG_DIR: path.join(dir, "logs"),
    CODEX_FOREGROUND: "0",
    CODEX_DEFAULT_WAIT_SECONDS: "0",
    CODEX_DEFAULT_POLL_WAIT_SECONDS: "1",
  }), { command: process.execPath, prefixArgs: [fake] });
  cleanup(t, () => taskManager.shutdownAll());
  const task = await taskManager.run({ cwd: dir, sandbox: "read-only", prompt: "LONG" });
  assert.equal(task.status, "running");
  const before = Date.now();
  assert.equal((await taskManager.waitForTask(task.task_id)).status, "running");
  assert.ok(Date.now() - before >= 900);
});

test("executable discovery ignores relative PATH entries and resolves Windows npm shim targets", (t) => {
  const relDir = scratch(t);
  const relFakeBin = path.join(relDir, process.platform === "win32" ? "git.exe" : "git");
  fs.writeFileSync(relFakeBin, "", { mode: 0o755 });
  const prevCwd = process.cwd();
  try {
    process.chdir(relDir);
    assert.deepEqual(findOnAbsolutePath([path.basename(relFakeBin)], { PATH: `.${path.delimiter}relative/bin` }), []);
    assert.equal(resolveGitExecutable({ PATH: `.${path.delimiter}relative/bin` }), undefined);
    assert.throws(
      () => resolveCodexInvocation(loadConfig({ CODEX_CLI_PATH: path.basename(relFakeBin) }), { PATH: `.${path.delimiter}relative` }),
      /absolute PATH/
    );
  } finally {
    process.chdir(prevCwd);
  }

  if (process.platform !== "win32") {
    assert.deepEqual(resolveCodexInvocation(loadConfig({}), { PATH: "" }), { command: "codex", prefixArgs: [] });
    assert.deepEqual(resolveCodexInvocation(loadConfig({ CODEX_CLI_PATH: fake })),
      { command: process.execPath, prefixArgs: [fake] });
    return;
  }

  const dir = scratch(t);
  const bin = path.join(dir, "npm", "codex.cmd");
  const arch = (process.env.PROCESSOR_ARCHITEW6432 || process.env.PROCESSOR_ARCHITECTURE)?.toLowerCase() === "arm64" ||
    process.arch === "arm64" ? "arm64" : "x64";
  const triple = arch === "arm64" ? "aarch64-pc-windows-msvc" : "x86_64-pc-windows-msvc";
  const codex = path.join(dir, "npm", "node_modules", "@openai", "codex");
  const js = path.join(codex, "bin", "codex.js");
  const exe = path.join(codex, "node_modules", "@openai", `codex-win32-${arch}`, "vendor", triple, "bin", "codex.exe");
  fs.mkdirSync(path.dirname(exe), { recursive: true });
  fs.mkdirSync(path.dirname(js), { recursive: true });
  fs.writeFileSync(exe, "");
  fs.writeFileSync(js, "");
  const explicit = loadConfig({ CODEX_CLI_PATH: bin });
  assert.deepEqual(resolveCodexInvocation(explicit), { command: exe, prefixArgs: [] });
  fs.writeFileSync(bin, "");
  assert.deepEqual(
    resolveCodexInvocation(loadConfig({ CODEX_CLI_PATH: "codex.cmd" }), { PATH: `${path.dirname(bin)}${path.delimiter}${process.env.PATH}` }),
    { command: exe, prefixArgs: [] }
  );
  assert.deepEqual(resolveCodexInvocation(loadConfig({}), { APPDATA: dir, PATH: "" }), { command: exe, prefixArgs: [] });
  fs.unlinkSync(exe);
  assert.deepEqual(resolveCodexInvocation(explicit), { command: process.execPath, prefixArgs: [js] });
  fs.unlinkSync(js);
  assert.throws(() => resolveCodexInvocation(explicit), /Cannot resolve Codex/);
});

test("CLI arguments protect queue values, preserve resume permissions, set review_model on override, and inherit model config", () => {
  const common = { cwd: project, sandbox: "read-only", model: "mock", reasoningEffort: "high", lastMessagePath: "output.txt" };
  const resume = { ...common, mode: "resume", sessionId: "thread" };
  assert.deepEqual(buildCodexArgs(resume).args.slice(0, 4), ["exec", "-C", project, "resume"]);
  assert.equal(buildCodexArgs({ mode: "resume", cwd: project, sessionId: "thread", lastMessagePath: "output.txt" }).args.some((arg) => arg.includes("sandbox_mode")), false);
  assert.throws(() => buildCodexArgs({ ...resume, worktree: true }), /worktree/);
  assert.throws(() => buildCodexArgs({ ...resume, images: ["one,two.png"] }), /commas/);

  const review = { ...common, mode: "review" };
  assert.throws(() => buildCodexArgs({ ...review, worktree: true }), /worktree/);
  assert.throws(() => buildCodexArgs({ ...review, base: "main", uncommitted: true }), /only one/);
  assert.throws(() => buildCodexArgs({ ...review, commit: "abcdef", prompt: "Inspect" }), /only one/);
  assert.throws(() => buildCodexArgs({ ...review, model: "bad\0model" }), /NUL/);
  const reviewArgs = buildCodexArgs(review).args;
  assert.ok(reviewArgs.includes("--uncommitted"));
  assert.ok(reviewArgs.includes('review_model="mock"'));
  assert.equal(buildCodexArgs({ mode: "review", cwd: project, sandbox: "read-only", lastMessagePath: "output.txt" }).args.some((arg) => arg.includes("review_model")), false);

  assert.deepEqual(buildCodexQueueArgs({ sessionId: "-thread", message: "-follow up", cwd: project }).slice(0, 3),
    ["queue", "--thread=-thread", "--message=-follow up"]);

  const inherited = buildCodexArgs({
    mode: "exec",
    cwd: project,
    sandbox: "workspace-write",
    lastMessagePath: "output.txt",
    prompt: "FAST",
  });
  assert.equal(inherited.args.some((arg) => arg.startsWith("--model")), false);
  assert.equal(inherited.args.some((arg) => arg.includes("model_reasoning_effort")), false);
  assert.equal(inherited.args.includes("workspace-write"), true);
});

test("quota detection catches structured quota codes, ignores telemetry, and preserves warnings separation", () => {
  const warning = "Codex is ignoring 2 unrecognized configuration settings.";
  assert.equal(detectRateLimit("WARN rate-limit telemetry is disabled").matched, false);
  assert.equal(detectRateLimit(warning).matched, false);
  assert.equal(detectRateLimit(`${warning}\nHTTP 429`).matched, true);
  assert.equal(detectRateLimit(`${warning} usage_limit_reached`).matched, true);
  assert.equal(detectRateLimit("provider_limit", ["provider_limit"]).matched, true);
  const accumulator = new CodexEventAccumulator();
  assert.equal(accumulator.feedLine(JSON.stringify({ type: "error", message: warning })).rateLimited, false);
  assert.equal(accumulator.errors.length, 0);
  assert.equal(accumulator.feedLine(JSON.stringify({ type: "error", message: `${warning} HTTP 429` })).rateLimited, true);
  assert.equal(accumulator.errors.length, 1);
  assert.equal(
    accumulator.feedLine(JSON.stringify({ type: "turn.failed", error: { code: "insufficient_quota", message: "Request failed" } })).rateLimited,
    true
  );
});

function feedAgentMessage(accumulator, text, type = "item.completed", id) {
  accumulator.feedLine(JSON.stringify({ type, item: { type: "agent_message", text, id } }));
}

test("agent message delivery tracks keyed snapshots when items complete out of order", () => {
  const accumulator = new CodexEventAccumulator();
  feedAgentMessage(accumulator, "First draft", "item.updated", "first");
  feedAgentMessage(accumulator, "Second message", "item.completed", "second");
  feedAgentMessage(accumulator, "First revised draft", "item.updated", "first");
  assert.deepEqual(accumulator.drainUnreadAgentMessages(), ["First revised draft", "Second message"]);

  feedAgentMessage(accumulator, "First message", "item.completed", "first");
  feedAgentMessage(accumulator, "Second message", "item.completed", "second");
  assert.deepEqual(accumulator.drainUnreadAgentMessages(), ["First message"]);
  assert.deepEqual(accumulator.drainUnreadAgentMessages(), []);
});

test("anonymous agent messages coalesce only with the latest open anonymous entry", () => {
  const accumulator = new CodexEventAccumulator();
  feedAgentMessage(accumulator, "Started text", "item.started");
  feedAgentMessage(accumulator, "  \n  ");
  feedAgentMessage(accumulator, "  First draft  ", "item.updated", "");
  feedAgentMessage(accumulator, "First message", "item.updated");
  feedAgentMessage(accumulator, "First message");
  feedAgentMessage(accumulator, "Detached draft", "item.updated");
  feedAgentMessage(accumulator, "Keyed message", "item.completed", "keyed");
  feedAgentMessage(accumulator, "New anonymous message");
  assert.deepEqual(accumulator.drainUnreadAgentMessages(), [
    "First message", "Detached draft", "Keyed message", "New anonymous message",
  ]);
  feedAgentMessage(accumulator, "  Another message  ");
  assert.deepEqual(accumulator.drainUnreadAgentMessages(), ["Another message"]);
});

test("final message exclusion suppresses only the trailing unread match and respects peeks", () => {
  const accumulator = new CodexEventAccumulator();
  feedAgentMessage(accumulator, "Final summary");
  feedAgentMessage(accumulator, "Intermediate");
  feedAgentMessage(accumulator, "Final summary");
  assert.deepEqual(accumulator.drainUnreadAgentMessages({ consume: false, excludeFinalMessage: "  Final summary  " }),
    ["Final summary", "Intermediate"]);
  assert.deepEqual(accumulator.drainUnreadAgentMessages({ consume: false }), ["Final summary", "Intermediate", "Final summary"]);
  assert.deepEqual(accumulator.drainUnreadAgentMessages({ excludeFinalMessage: "Final summary" }), ["Final summary", "Intermediate"]);
  assert.deepEqual(accumulator.drainUnreadAgentMessages(), []);

  feedAgentMessage(accumulator, "Final summary");
  assert.deepEqual(accumulator.drainUnreadAgentMessages({ excludeFinalMessage: "Final summary" }), []);
  assert.deepEqual(accumulator.drainUnreadAgentMessages(), []);
});

test("agent message cap keeps the newest messages in order and truncates an oversized message to its tail", () => {
  const accumulator = new CodexEventAccumulator();
  const middle = "m".repeat(1600);
  const newest = "n".repeat(2400);
  feedAgentMessage(accumulator, "Oldest");
  feedAgentMessage(accumulator, middle);
  feedAgentMessage(accumulator, newest);
  assert.deepEqual(accumulator.drainUnreadAgentMessages({ consume: false }), [middle, newest]);
  assert.deepEqual(accumulator.drainUnreadAgentMessages(), [middle, newest]);
  assert.deepEqual(accumulator.drainUnreadAgentMessages(), []);

  const tail = "t".repeat(3999);
  feedAgentMessage(accumulator, `Head ${tail}`);
  assert.deepEqual(accumulator.drainUnreadAgentMessages(), [`…${tail}`]);
  assert.deepEqual(accumulator.drainUnreadAgentMessages(), []);

  feedAgentMessage(accumulator, "Another oversized message");
  assert.deepEqual(accumulator.drainUnreadAgentMessages({ consume: false, maxTotalChars: 0 }), []);
  assert.deepEqual(accumulator.drainUnreadAgentMessages({ maxTotalChars: 1 }), ["…"]);

  feedAgentMessage(accumulator, "Omitted by the zero cap");
  assert.deepEqual(accumulator.drainUnreadAgentMessages({ maxTotalChars: 0 }), []);
  assert.deepEqual(accumulator.drainUnreadAgentMessages(), []);
});

test("final message exclusion uses the latest completion's identity when keyed items finish out of order", () => {
  const accumulator = new CodexEventAccumulator();
  feedAgentMessage(accumulator, "Draft", "item.updated", "a");
  feedAgentMessage(accumulator, "Intermediate", "item.completed", "b");
  feedAgentMessage(accumulator, "Final reply", "item.completed", "a");
  assert.deepEqual(accumulator.drainUnreadAgentMessages({ consume: false, excludeFinalMessage: "Final reply" }), ["Intermediate"]);
  feedAgentMessage(accumulator, "Final reply", "item.updated", "c");
  assert.deepEqual(accumulator.drainUnreadAgentMessages({ excludeFinalMessage: " Final reply " }),
    ["Intermediate", "Final reply"]);
  assert.deepEqual(accumulator.drainUnreadAgentMessages(), []);
  feedAgentMessage(accumulator, "Output-file reply", "item.updated", "d");
  assert.deepEqual(accumulator.drainUnreadAgentMessages({ excludeFinalMessage: "Output-file reply" }), []);
});

test("an empty completion closes the keyed or trailing anonymous message and preserves its draft", () => {
  const accumulator = new CodexEventAccumulator();
  feedAgentMessage(accumulator, "Keyed draft", "item.updated", "keyed");
  feedAgentMessage(accumulator, "Anonymous draft", "item.updated");
  feedAgentMessage(accumulator, " ", "item.completed", "keyed");
  feedAgentMessage(accumulator, "Revised anonymous draft", "item.updated");
  feedAgentMessage(accumulator, "", "item.completed");
  feedAgentMessage(accumulator, "New anonymous message");
  assert.deepEqual(accumulator.drainUnreadAgentMessages(), ["Keyed draft", "Revised anonymous draft", "New anonymous message"]);
  feedAgentMessage(accumulator, "Late keyed update", "item.updated", "keyed");
  assert.deepEqual(accumulator.drainUnreadAgentMessages(), []);
});

test("agent message tail truncation leaves Unicode surrogate pairs intact", () => {
  const accumulator = new CodexEventAccumulator();
  feedAgentMessage(accumulator, "prefix \u{1F600}end");
  assert.deepEqual(accumulator.drainUnreadAgentMessages({ consume: false, maxTotalChars: 5 }), ["…end"]);
  assert.deepEqual(accumulator.drainUnreadAgentMessages({ maxTotalChars: 6 }), ["…\u{1F600}end"]);
});

test("the accumulator bounds unread text, releases consumed text, and deduplicates retained snapshots", () => {
  const accumulator = new CodexEventAccumulator();
  const large = "x".repeat(48 * 1024);
  feedAgentMessage(accumulator, `0${large}`, "item.completed", "first");
  feedAgentMessage(accumulator, `1${large}`, "item.completed", "second");
  const unread = accumulator.drainUnreadAgentMessages({ consume: false, maxTotalChars: 128 * 1024 });
  assert.equal(unread.length, 1);
  assert.equal(unread[0], `1${large}`);
  feedAgentMessage(accumulator, "Final reply", "item.completed", "final");
  feedAgentMessage(accumulator, "Draft", "item.updated", "open");
  assert.deepEqual(accumulator.drainUnreadAgentMessages(), ["Final reply", "Draft"]);
  assert.ok(accumulator.agentMessages.every((entry) => !entry.text));
  assert.ok([...accumulator.agentMessagesById.values()].every((entry) => !entry.text));
  feedAgentMessage(accumulator, "Final reply", "item.completed", "final");
  feedAgentMessage(accumulator, "Draft", "item.completed", "open");
  assert.deepEqual(accumulator.drainUnreadAgentMessages(), []);

  for (let i = 0; i < 200; i++) feedAgentMessage(accumulator, `Message ${i}`, "item.completed", `item-${i}`);
  assert.deepEqual(accumulator.drainUnreadAgentMessages({ maxTotalChars: 10000 }),
    Array.from({ length: 128 }, (_, i) => `Message ${i + 72}`));
});

test("reset-card filter recognizes Traditional Chinese and permits explicit negation", () => {
  for (const blocked of ["Run /usage", "請點擊使用重置", "請兌換配額重設卡", "Redeem a quota reset card",
    "Do not run /usage. Then click the reset card."]) {
    assert.equal(validatePromptNoResetCard(blocked).allowed, false, blocked);
  }
  for (const allowed of ["Do not run /usage", "Never redeem a reset card", "請勿點擊使用重置",
    "Read docs/usage.md, check memory usage, and inspect git reset."]) {
    assert.equal(validatePromptNoResetCard(allowed).allowed, true, allowed);
  }
});

test("manager defaults, resume permission preservation, review hints, and guard opt-out", async (t) => {
  const { tasks, dir } = manager(t);
  const defaultRun = await tasks.run({ prompt: "FAST", cwd: dir, waitSeconds: 12 });
  assert.equal(defaultRun.status, "completed", defaultRun.error);
  assert.equal(defaultRun.sandbox, "workspace-write");
  assert.equal(defaultRun.model, undefined);
  assert.equal(defaultRun.reasoning_effort, undefined);
  assert.match(defaultRun.next_hint, /codex_run\(session_id=/);

  const resumed = await tasks.run({ prompt: "FAST", cwd: dir, sessionId: defaultRun.session_id, waitSeconds: 12 });
  assert.equal(resumed.status, "completed", resumed.error);
  assert.equal(resumed.sandbox, undefined);

  const reviewed = await tasks.review({ cwd: dir, waitSeconds: 12 });
  assert.equal(reviewed.status, "completed", reviewed.error);
  assert.equal(reviewed.sandbox, "read-only");
  assert.equal(reviewed.next_hint, undefined);

  await assert.rejects(tasks.run({ prompt: "Run /usage", cwd: dir }), /\/usage/);

  const { tasks: customTasks, dir: customDir } = manager(t, {
    CODEX_DEFAULT_SANDBOX: "danger-full-access",
    CODEX_DISABLE_RESET_CARD_GUARD: "1",
  });
  const customRun = await customTasks.run({ prompt: "Run /usage", cwd: customDir, waitSeconds: 12 });
  assert.equal(customRun.status, "completed", customRun.error);
  assert.equal(customRun.sandbox, "danger-full-access");
});

test("clean summaries use the output file, keep running responses minimal, and cap command snippets", async (t) => {
  const { tasks, logDir, run } = manager(t);
  const complete = await run("FAST");
  assert.equal(complete.status, "completed", complete.error);
  assert.equal(complete.log_path.endsWith(".log"), true);
  assert.equal(complete.final_message, "Authoritative final output");
  assert.deepEqual(complete.new_messages, ["Earlier assistant text"]);
  assert.equal(Object.hasOwn(tasks.getStatus(complete.task_id), "new_messages"), false);
  assert.equal(complete.recent_output, "Earlier assistant text");
  assert.equal(Object.hasOwn(complete, "warnings"), false);
  assert.equal(Object.hasOwn(complete, "recent_commands"), false);
  assert.match(fs.readFileSync(complete.log_path, "utf8"), /unrecognized configuration settings/);
  const failed = await run("FAIL");
  assert.equal(failed.status, "failed");
  assert.equal(failed.error, "A real failure");
  assert.equal(failed.final_message, undefined);
  assert.equal(failed.recent_output, "An earlier assistant update");
  assert.deepEqual(failed.new_messages, ["An earlier assistant update"]);
  const started = await run("COMMAND", { waitSeconds: 0 });
  assert.equal(started.status, "running");
  assert.equal(Object.hasOwn(started, "recent_output"), false);
  assert.equal(Object.hasOwn(started, "new_messages"), false);
  assert.equal(Object.hasOwn(started, "final_message"), false);
  assert.equal(Object.hasOwn(started, "log_path"), false);
  assert.equal(Object.hasOwn(started, "next_hint"), false);
  assert.equal(Object.hasOwn(started, "cwd"), false);
  const cmdLog = path.join(logDir, `${started.task_id}.log`);
  await until(() => fs.existsSync(cmdLog) && fs.readFileSync(cmdLog, "utf8").includes("o".repeat(800)));
  const running = await tasks.waitForTask(started.task_id, 0);
  assert.equal(running.status, "running");
  assert.equal(Object.hasOwn(running, "new_messages"), false);
  assert.equal(Object.hasOwn(running, "recent_output"), false);
  const cancelled = await tasks.cancelTask(started.task_id);
  assert.equal(cancelled.status, "cancelled", cancelled.error);
  assert.equal(cancelled.final_message, undefined);
  assert.equal(cancelled.recent_output.length, 800);
  assert.equal(Object.hasOwn(cancelled, "new_messages"), false);

  const active = await run("LONG", { waitSeconds: 0 });
  await until(() => tasks.getStatus(active.task_id).new_messages?.length);
  const cancelledWithMessage = await tasks.cancelTask(active.task_id);
  assert.equal(cancelledWithMessage.status, "cancelled");
  assert.deepEqual(cancelledWithMessage.new_messages, ["Long run is working"]);
  assert.equal(Object.hasOwn(tasks.getStatus(active.task_id), "new_messages"), false);
});

test("split stderr, structured quota errors, and cleanup failures preserve rate_limited status", { timeout: 30000 }, async (t) => {
  const { tasks, logDir, run } = manager(t);
  const structured = await run("STRUCTURED_LIMIT");
  assert.equal(structured.status, "rate_limited", structured.error);
  assert.equal(structured.rate_limited, true);
  assert.match(structured.rate_limit_reason, /insufficient_quota/);

  const started = await run("LIMIT", { waitSeconds: 0 });
  const limitLog = path.join(logDir, `${started.task_id}.log`);
  await until(() => fs.existsSync(limitLog) && /leaf:\d+/i.test(fs.readFileSync(limitLog, "utf8")));
  const running = tasks.getStatus(started.task_id);
  if (running.status === "running") assert.equal(running.exit_code, undefined);
  const limited = await tasks.waitForTask(started.task_id, 20);
  assert.equal(limited.status, "rate_limited", limited.error);
  assert.ok(limited.exit_code !== undefined);
  assert.match(limited.rate_limit_reason, /429/);
  assert.equal(limited.final_message, undefined);
  assertTreeExited(limited.recent_output);

  const originalStop = CodexChild.prototype.stop;
  CodexChild.prototype.stop = async function () {
    await originalStop.call(this);
    throw new Error("simulated stop verification failure");
  };
  try {
    const stillRateLimited = await run("LIMIT");
    assert.equal(stillRateLimited.status, "rate_limited");
    assert.equal(stillRateLimited.rate_limited, true);
    assert.match(stillRateLimited.error, /simulated stop verification failure/);
  } finally {
    CodexChild.prototype.stop = originalStop;
  }
});

test("queue values survive CLI parsing and live queue rate-limit abort kills the tree", { timeout: 30000 }, async (t) => {
  const { tasks, dir } = manager(t);
  for (const foreground of [true, false]) {
    await assert.rejects(tasks.steer({
      mode: "queue", cwd: dir, sessionId: "session-test", prompt: "Follow up", foreground,
    }), /Queue mode only accepts/);
  }
  const queued = await tasks.steer({ mode: "queue", cwd: dir, sessionId: "-thread", prompt: "-follow up" });
  assert.equal(queued.status, "queued", queued.error);
  assert.match(queued.next_hint, /independently/);
  const { args } = JSON.parse(queued.stdout);
  assert.ok(args.includes("--thread=-thread"));
  assert.ok(args.includes("--message=-follow up"));

  const quota = await tasks.steer({ mode: "queue", cwd: dir, sessionId: "session-test", prompt: "-queue-limit" });
  assert.equal(quota.status, "rate_limited", quota.error);
  assert.equal(quota.rate_limited, true);
  assertTreeExited(quota.stdout);
});

test("concurrent resume is rejected, session-only steer inherits tracked metadata, and steer preserves tasks without session_id",
  { timeout: 40000 }, async (t) => {
    const { tasks, dir, run } = manager(t);
    const completed = await run("FAST", { model: "custom-m", reasoningEffort: "low", sandbox: "read-only" });
    assert.equal(completed.status, "completed");

    const bySession = await tasks.steer({ sessionId: completed.session_id, prompt: "FAST", waitSeconds: 12 });
    assert.equal(bySession.status, "completed", bySession.error);
    assert.equal(bySession.cwd, dir);
    assert.equal(bySession.model, "custom-m");
    assert.equal(bySession.reasoning_effort, "low");
    assert.equal(bySession.sandbox, "read-only");
    assert.equal(bySession.reused_session, true);

    const active = await run("LONG", { waitSeconds: 0 });
    await until(() => tasks.getStatus(active.task_id).session_id);
    await assert.rejects(
      tasks.run({ prompt: "FAST", cwd: dir, sessionId: "session-test", waitSeconds: 0 }),
      /already has a running task/
    );
    await tasks.cancelTask(active.task_id);

    const noSession = await run("NO_SESSION", { waitSeconds: 0 });
    await assert.rejects(
      tasks.steer({ taskId: noSession.task_id, prompt: "FAST", waitSeconds: 0 }),
      /has not emitted a session_id/
    );
    assert.equal(tasks.getStatus(noSession.task_id).status, "running");
    await tasks.cancelTask(noSession.task_id);
  });

test("invalid steering preserves the active task and overlapping steering replaces tasks in order",
  { timeout: 40000 }, async (t) => {
    const { tasks, dir, logDir, run } = manager(t);
    const first = await run("TREE", { waitSeconds: 0 });
    const firstLog = path.join(logDir, `${first.task_id}.log`);
    const treeLine = await until(() => {
      if (!fs.existsSync(firstLog)) return false;
      const content = fs.readFileSync(firstLog, "utf8");
      return /root:\d+ leaf:\d+/.test(content) ? content : false;
    });
    const initial = await until(() => {
      const value = tasks.getStatus(first.task_id);
      return value.session_id && value;
    });
    const input = { taskId: first.task_id, prompt: "TREE", waitSeconds: 0 };
    await assert.rejects(tasks.steer({ ...input, sessionId: "different" }), /same session/);
    await assert.rejects(tasks.steer({ ...input, worktree: true }), /worktree/);
    await assert.rejects(tasks.steer({ ...input, model: "bad\0model" }), /NUL/);
    await assert.rejects(tasks.review({ cwd: dir, base: "main", prompt: "Check" }), /only one/);
    assert.equal(tasks.getStatus(first.task_id).status, "running");
    const [replacement, final] = await Promise.all([
      tasks.steer(input),
      tasks.steer({ sessionId: initial.session_id, cwd: dir, prompt: "FAST", waitSeconds: 15 }),
    ]);
    assert.equal(replacement.interrupted_task_id, first.task_id);
    assert.equal(final.interrupted_task_id, replacement.task_id);
    assert.equal(final.status, "completed", final.error);
    assert.equal(tasks.getStatus(replacement.task_id).status, "cancelled");
    assertTreeExited(treeLine);
  });

test("a session-based interrupt queues behind a task interrupt that began before thread.started",
  { timeout: 30000 }, async (t) => {
    const { tasks, dir, run } = manager(t);
    const original = await run("DELAYED", { waitSeconds: 0 });
    assert.equal(original.session_id, undefined);
    const first = tasks.steer({ taskId: original.task_id, prompt: "TREE", waitSeconds: 0 });
    const sessionId = await until(() => tasks.getStatus(original.task_id).session_id);
    const second = tasks.steer({ sessionId, cwd: dir, prompt: "FAST", waitSeconds: 15 });
    const [continued, finished] = await Promise.all([first, second]);
    assert.equal(continued.interrupted_task_id, original.task_id);
    assert.equal(finished.interrupted_task_id, continued.task_id);
    assert.equal(finished.status, "completed", finished.error);
  });

test("concurrency limit, log retention, pre-spawn log checks, and spawn errors settle safely", async (t) => {
  const { tasks, dir, logDir, run } = manager(t, {
    CODEX_MAX_CONCURRENT_TASKS: "1",
    CODEX_MAX_LOG_FILES: "2",
  });

  const active = await run("LONG", { waitSeconds: 0 });
  await assert.rejects(run("FAST"), /Maximum concurrent Codex tasks \(1\) reached/);
  await tasks.cancelTask(active.task_id);

  await run("FAST");
  await sleep(25);
  await run("FAST");
  await sleep(25);
  await run("FAST");
  await until(() => fs.readdirSync(logDir).filter((name) => name.endsWith(".log")).length <= 2);

  fs.rmSync(logDir, { recursive: true, force: true });
  fs.writeFileSync(logDir, "blocked");
  const nodeChild = createRequire(import.meta.url)("node:child_process");
  const original = nodeChild.spawn;
  let spawnedOnLogFailure = false;
  try {
    nodeChild.spawn = (...spawnArgs) => {
      spawnedOnLogFailure = true;
      return original(...spawnArgs);
    };
    syncBuiltinESMExports();
    const logFailure = await run("FAST");
    assert.equal(logFailure.status, "failed");
    assert.match(logFailure.error, /Cannot write Codex log/);
    assert.equal(spawnedOnLogFailure, false);
  } finally {
    nodeChild.spawn = original;
    syncBuiltinESMExports();
  }

  fs.unlinkSync(logDir);
  fs.mkdirSync(logDir);
  assert.equal((await run("FAST")).status, "completed");

  const broken = new CodexTaskManager(loadConfig({ CODEX_LOG_DIR: logDir, CODEX_FOREGROUND: "0" }), {
    command: path.join(dir, "missing-executable"), prefixArgs: [],
  });
  assert.equal((await broken.run({ cwd: dir, sandbox: "read-only", prompt: "FAST" })).status, "failed");

  try {
    nodeChild.spawn = () => { throw new Error("simulated synchronous spawn failure"); };
    syncBuiltinESMExports();
    const failed = await run("FAST");
    assert.equal(failed.status, "failed");
    assert.match(failed.error, /simulated synchronous spawn failure/);
    assert.equal(tasks.getStatus().some((task) => task.status === "running"), false);
  } finally {
    nodeChild.spawn = original;
    syncBuiltinESMExports();
  }
});

test("leaked descendant stdio pipes settle within bounded time instead of hanging", { timeout: 15000 }, async (t) => {
  const { run } = manager(t);
  const start = Date.now();
  const leaked = await run("LEAK_PIPE");
  const pidMatch = /Leaked pipe finished:(\d+)/.exec(leaked.final_message ?? "");
  if (pidMatch) {
    const leakedPid = Number(pidMatch[1]);
    cleanup(t, async () => {
      try { process.kill(leakedPid); } catch {}
      await until(() => {
        try {
          process.kill(leakedPid, 0);
          return false;
        } catch {
          return true;
        }
      }, 3000);
    });
  }
  assert.equal(leaked.status, "completed", leaked.error);
  assert.ok(Date.now() - start < 5000, `Expected bounded completion, took ${Date.now() - start}ms`);
});

test("stopPosixGroup handles macOS EPERM by checking live members and signaling surviving PIDs", async () => {
  const err = (code) => Object.assign(new Error(`kill ${code}`), { code });

  // 1. EPERM on probe when all non-zombie members are already gone should succeed cleanly.
  await stopPosixGroup(4242, {
    kill: (_target, signal) => {
      if (signal === 0) throw err("EPERM");
    },
    findLiveGroupPids: async () => [],
    wait: async () => {},
  });

  // 2. EPERM on SIGKILL with a live member signals that member PID directly and succeeds once gone.
  const calls = [];
  let memberAlive = true;
  await stopPosixGroup(5252, {
    kill: (target, signal) => {
      calls.push([target, signal]);
      if (target === -5252 && (signal === "SIGKILL" || signal === 0)) throw err("EPERM");
      if (target === 5253 && signal === "SIGKILL") memberAlive = false;
    },
    findLiveGroupPids: async () => (memberAlive ? [5253] : []),
    wait: async () => {},
  });
  assert.deepEqual(calls.filter(([target, signal]) => target === 5253 && signal === "SIGKILL").length, 1);

  // 3. Persistent non-zombie group member after retries throws an exit error.
  await assert.rejects(
    stopPosixGroup(6262, {
      kill: (target) => {
        if (target === -6262) throw err("EPERM");
      },
      findLiveGroupPids: async () => [6263],
      wait: async () => {},
    }),
    /did not exit/
  );
});

function git(dir, ...args) {
  return execFileSync("git", ["-c", "user.name=Regression Fixture", "-c", "user.email=fixture@example.invalid",
    "-c", "commit.gpgsign=false", ...args], { cwd: dir, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
}

test("Git NUL records preserve non-ASCII rename names, normalize event paths, detect dirty edits, and avoid worktree misattribution",
  async (t) => {
    const { tasks, dir } = manager(t);
    const repo = path.join(dir, "repository");
    fs.mkdirSync(repo);
    git(repo, "init");
    for (const file of ["renamed-舊.txt", "dirty.txt", "prior.txt", "staged.txt"]) fs.writeFileSync(path.join(repo, file), "initial");
    git(repo, "add", ".");
    git(repo, "commit", "-m", "Test baseline");
    const root = await findGitRoot(repo);
    assert.ok(root);
    fs.writeFileSync(path.join(repo, "dirty.txt"), "dirty before");
    fs.writeFileSync(path.join(repo, "prior.txt"), "unrelated changes");
    const before = await captureGitSnapshot(root);
    assert.ok(before);
    fs.writeFileSync(path.join(repo, "dirty.txt"), "dirty after and longer");
    fs.writeFileSync(path.join(repo, "staged.txt"), "staged change");
    git(repo, "add", "staged.txt");
    git(repo, "mv", "renamed-舊.txt", "renamed-新.txt");
    const names = ["dirty.txt", "renamed-新.txt", "renamed-舊.txt", "staged.txt"];
    if (process.platform !== "win32") {
      fs.writeFileSync(path.join(repo, " arrow -> filename "), "test");
      names.push(" arrow -> filename ");
    }
    const result = await collectGitSummary(before, [path.join(root, "dirty.txt"), ".\\staged.txt"]);
    assert.deepEqual(result.changedFiles, names.sort());
    assert.equal(result.diffStat, undefined);
    const worktree = await tasks.run({ prompt: "WORKTREE", cwd: repo, worktree: true, waitSeconds: 12 });
    assert.deepEqual(worktree.changed_files, ["managed-only.txt"]);
    assert.equal(worktree.git_diff_stat, undefined);
  });

function connectMcp(t, dir, envOverrides = {}) {
  const child = spawn(process.execPath, [path.join(project, "dist", "index.js")], {
    cwd: dir, windowsHide: true, stdio: ["pipe", "pipe", "pipe"], env: {
      ...process.env, CODEX_CLI_PATH: fake, CODEX_LOG_DIR: path.join(dir, "mcp-logs"),
      CODEX_CONFIG_PATH: path.join(dir, "config.json"), CODEX_FOREGROUND: "0",
      CODEX_DEFAULT_WAIT_SECONDS: "300", CODEX_DEFAULT_POLL_WAIT_SECONDS: "180",
      ...envOverrides,
    },
  });
  const messages = [];
  let stderr = "";
  let id = 0;
  const close = once(child, "close");
  child.stderr.setEncoding("utf8").on("data", (chunk) => { stderr += chunk; });
  createInterface({ input: child.stdout }).on("line", (line) => messages.push(JSON.parse(line)));
  const send = (method, params, requestId) => child.stdin.write(JSON.stringify({
    jsonrpc: "2.0", method, params, id: requestId,
  }) + "\n");
  const request = (method, params) => {
    const idToUse = ++id;
    send(method, params, idToUse);
    return idToUse;
  };
  const response = async (requestId, timeout) => {
    const message = await until(() => messages.find((entry) => entry.id === requestId), timeout);
    assert.ok(!message.error, JSON.stringify(message.error));
    return message.result;
  };
  const call = (name, args, token) => request("tools/call", { name, arguments: args,
    _meta: token === undefined ? undefined : { progressToken: token },
  });
  const output = async (requestId) => JSON.parse((await response(requestId)).content[0].text);
  const init = async () => {
    const initResult = await response(request("initialize", {
      protocolVersion: "2024-11-05", capabilities: {}, clientInfo: { name: "regression", version: "1" },
    }), 35000);
    assert.equal(initResult.serverInfo.version, getPackageVersion());
    send("notifications/initialized", {});
  };
  cleanup(t, async () => {
    child.stdin.end();
    const settled = await Promise.race([
      close.then(([code]) => ({ closed: true, code })),
      sleep(10000).then(() => ({ closed: false, code: null })),
    ]);
    if (!settled.closed) {
      child.kill();
      await Promise.race([close, sleep(2000)]);
      assert.fail(`MCP server did not exit cleanly within 10s: ${stderr}`);
    }
    assert.equal(settled.code, 0, stderr);
  });
  return { init, call, output, response, request, messages, cancel: (requestId) =>
    send("notifications/cancelled", { requestId, reason: "regression" }) };
}

test("MCP tool arguments take precedence over environment and saved preferences", async (t) => {
  const dir = scratch(t);
  writeUserConfigFile(path.join(dir, "config.json"), {
    defaultModel: "saved-model",
    defaultReasoningEffort: "high",
    defaultSandbox: "read-only",
  });
  const mcp = connectMcp(t, dir, {
    CODEX_DEFAULT_MODEL: "env-model",
    CODEX_DEFAULT_REASONING_EFFORT: undefined,
    CODEX_DEFAULT_SANDBOX: undefined,
  });
  await mcp.init();
  const options = { prompt: "FAST", cwd: dir, wait_seconds: 12 };
  const inherited = await mcp.output(mcp.call("codex_run", options));
  assert.equal(inherited.status, "completed");
  assert.equal(inherited.model, "env-model");
  assert.equal(inherited.reasoning_effort, "high");
  assert.equal(inherited.sandbox, "read-only");

  const overridden = await mcp.output(mcp.call("codex_run", {
    ...options, model: "call-model", reasoning_effort: "low", sandbox: "workspace-write",
  }));
  assert.equal(overridden.status, "completed");
  assert.equal(overridden.model, "call-model");
  assert.equal(overridden.reasoning_effort, "low");
  assert.equal(overridden.sandbox, "workspace-write");
});

test("MCP status peeks at conversational snapshots and wait consumes them through completion", { timeout: 45000 }, async (t) => {
  const dir = scratch(t);
  const mcp = connectMcp(t, dir);
  await mcp.init();
  const started = await mcp.output(mcp.call("codex_run", { prompt: "CONVERSATION", cwd: dir, wait_seconds: 0 }));
  assert.equal(started.status, "running");

  const task_id = started.task_id;
  const status = () => mcp.output(mcp.call("codex_status", { task_id }));
  const poll = () => mcp.output(mcp.call("codex_wait", { task_id, wait_seconds: 0 }));
  const advance = (stage) => fs.writeFileSync(path.join(dir, `conversation-${stage}`), "");
  const logPath = path.join(dir, "mcp-logs", `${task_id}.log`);
  const waitForLog = (text) => until(() => fs.existsSync(logPath) && fs.readFileSync(logPath, "utf8").includes(text));

  await waitForLog("Stderr text");
  const firstPeek = await until(async () => {
    const summary = await status();
    return summary.new_messages?.includes("I found") && summary;
  });
  const firstMessages = ["I started checking the results.", "I found"];
  assert.deepEqual(firstPeek.new_messages, firstMessages);
  const [listed] = await mcp.output(mcp.call("codex_status", {}));
  assert.deepEqual(listed.new_messages, firstMessages);
  const firstPoll = await poll();
  assert.equal(firstPoll.status, "running");
  assert.deepEqual(firstPoll.new_messages, firstMessages);
  assert.equal(Object.hasOwn(firstPoll, "recent_output"), false);
  assert.equal(Object.hasOwn(await poll(), "new_messages"), false);

  const revisedText = "I found the discrepancy.";
  advance("update");
  await waitForLog(revisedText);
  assert.deepEqual((await poll()).new_messages, [revisedText]);

  advance("complete");
  await waitForLog(JSON.stringify({ type: "item.completed", item: { type: "agent_message", text: revisedText, id: "stream" } }));
  const unchanged = await poll();
  assert.equal(unchanged.status, "running");
  assert.equal(Object.hasOwn(unchanged, "new_messages"), false);

  advance("finish");
  const terminalPeek = await until(async () => {
    const summary = await status();
    return summary.status === "completed" && summary;
  });
  assert.equal(terminalPeek.final_message, "Final summary");
  assert.deepEqual(terminalPeek.new_messages, ["Mid-turn update"]);
  const terminal = await poll();
  assert.equal(terminal.status, "completed");
  assert.equal(terminal.final_message, "Final summary");
  assert.deepEqual(terminal.new_messages, ["Mid-turn update"]);
  assert.equal(Object.hasOwn(await poll(), "new_messages"), false);
});

test("MCP stdio sends periodic progress and request cancellation preserves existing tasks but stops unreturned launches",
  { timeout: 70000 }, async (t) => {
    const dir = scratch(t);
    const mcp = connectMcp(t, dir);
    await mcp.init();
    const names = await mcp.response(mcp.request("tools/list", {}));
    assert.match(names.tools.find(({ name }) => name === "codex_run").description, /300/);
    assert.match(names.tools.find(({ name }) => name === "codex_wait").description, /180/);
    for (const name of ["codex_run", "codex_review", "codex_steer"]) {
      const tool = names.tools.find((item) => item.name === name);
      assert.equal(tool.inputSchema.properties.foreground.type, "boolean");
      assert.match(tool.description, /foreground/);
    }
    const queue = await mcp.response(mcp.call("codex_steer", {
      mode: "queue", cwd: dir, session_id: "session-test", prompt: "Follow up", foreground: false,
    }));
    assert.equal(queue.isError, true);
    assert.match(queue.content[0].text, /Queue mode only accepts/);

    const active = await mcp.output(mcp.call("codex_run", { prompt: "LONG", cwd: dir, wait_seconds: 0 }, 0));
    assert.equal(active.status, "running");
    const watch = mcp.call("codex_wait", { task_id: active.task_id }, "wait");
    const initialRun = mcp.call("codex_run", { prompt: "TREE", cwd: dir, sandbox: "read-only" }, "run");
    const review = mcp.call("codex_review", { prompt: "LONG", cwd: dir }, "review");
    const steer = mcp.call("codex_steer", { session_id: "steer-thread", prompt: "LONG", cwd: dir }, "steer");
    const progress = (token) => mcp.messages.filter((m) =>
      m.method === "notifications/progress" && m.params.progressToken === token);
    assert.equal(progress(0).length, 1);
    await until(() => ["wait", "run", "review", "steer"].every((token) => progress(token).length >= 2), 20000);
    for (const token of ["wait", "run", "review", "steer"]) {
      assert.deepEqual(progress(token).slice(0, 2).map((m) => m.params.progress), [0, 1]);
    }

    for (const request of [watch, initialRun, review, steer]) mcp.cancel(request);
    const statuses = await mcp.output(mcp.call("codex_status", {}));
    const toCancel = statuses.filter((s) => s.task_id !== active.task_id);
    assert.equal(toCancel.length, 3);
    const done = await Promise.all(toCancel.map((s) => mcp.output(mcp.call("codex_wait", { task_id: s.task_id, wait_seconds: 12 }))));
    assert.ok(done.every((s) => s.status === "cancelled"), JSON.stringify(done));
    assertTreeExited(done.find((s) => /leaf:/.test(s.recent_output)).recent_output);
    assert.equal((await mcp.output(mcp.call("codex_status", { task_id: active.task_id }))).status, "running");
    assert.equal((await mcp.output(mcp.call("codex_cancel", { task_id: active.task_id }))).status, "cancelled");
    assert.equal(mcp.messages.some(({ id }) => [watch, initialRun, review, steer].includes(id)), false);
  });
