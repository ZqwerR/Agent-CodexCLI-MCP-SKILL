import fs from "node:fs";
import os from "node:os";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { setTimeout as sleep } from "node:timers/promises";

const args = process.argv.slice(2);
const emit = (event) => console.log(JSON.stringify(event));
const message = (text, type = "item.completed", id) => emit({ type, item: { type: "agent_message", text, id } });
const hang = () => setInterval(() => {}, 1000);

async function waitForConversationStage(stage) {
  while (!fs.existsSync(`conversation-${stage}`)) await sleep(25);
}

async function tree() {
  const child = spawn(process.execPath, ["-e", "process.on('SIGTERM',()=>{});console.log('ready');setInterval(()=>{},1000)"], {
    stdio: ["ignore", "pipe", "ignore"], windowsHide: true,
  });
  await once(child.stdout, "data");
  child.stdout.destroy();
  process.on("SIGTERM", () => {});

  message(`root:${process.pid} leaf:${child.pid}`);
  hang();
}

async function splitLimit() {
  process.stderr.write("Codex is ignoring 2 unrecognized configuration settings.\r\nProvider returned HTTP 4");
  await new Promise((resolve) => setTimeout(resolve, 90));
  process.stderr.write("29\r\n");
}

if (args[0] === "queue") {
  const input = args.find((arg) => arg.startsWith("--message="))?.slice("--message=".length);
  if (input === "-queue-limit") {
    await tree();
    await splitLimit();
  } else {
    console.log(JSON.stringify({ args }));
  }
} else {
  process.stdin.setEncoding("utf8");
  let input = "";
  for await (const chunk of process.stdin) input += chunk;

  if (input === "NO_SESSION") {
    hang();
  } else if (input === "LEAK_PIPE") {
    const child = spawn(process.execPath, ["-e", "setTimeout(()=>{}, 15000)"], {
      cwd: os.tmpdir(),
      detached: true,
      stdio: ["ignore", 1, 2],
      windowsHide: true,
    });
    child.unref();
    fs.writeFileSync(args[args.indexOf("-o") + 1], `Leaked pipe finished:${child.pid}`);
  } else {
    const resume = args.indexOf("resume");
    const session = resume >= 0 ? args[args.indexOf("--") + 1] : "session-test";
    if (input === "DELAYED") await new Promise((resolve) => setTimeout(resolve, 250));
    emit({ type: "thread.started", thread_id: session });
    emit({ type: "turn.started" });
    emit({ type: "item.completed", item: { type: "error", message: "Codex is ignoring 2 unrecognized configuration settings." } });

    switch (input) {
      case "TREE":
      case "DELAYED":
        await tree();
        break;
      case "LIMIT":
        await tree();
        await splitLimit();
        break;
      case "STRUCTURED_LIMIT":
        emit({ type: "turn.failed", error: { code: "insufficient_quota", message: "Request failed" } });
        process.exitCode = 1;
        break;
      case "LONG":
        message("Long run is working");
        hang();
        break;
      case "FAIL":
        message("An earlier assistant update", "item.updated");
        emit({ type: "turn.failed", error: { message: "A real failure" } });
        process.exitCode = 2;
        break;
      case "COMMAND":
        emit({ type: "item.updated", item: { type: "command_execution", command: "node", aggregated_output: "o".repeat(850) } });
        hang();
        break;
      case "CONVERSATION":
        message("  I started checking the results.  ", "item.completed", "intro");
        emit({ type: "item.completed", item: { type: "command_execution", command: "node", aggregated_output: "Command output" } });
        emit({ type: "item.completed", item: { type: "reasoning", text: "Reasoning text" } });
        emit({ type: "item.completed", item: { type: "file_change", text: "File change text" } });
        emit({ type: "item.completed", item: { type: "mcp_tool_call", text: "Tool output" } });
        process.stderr.write(`${JSON.stringify({ type: "item.completed", item: { type: "agent_message", text: "Stderr text" } })}\n`);
        message("I found", "item.updated", "stream");
        await waitForConversationStage("update");
        message("I found the discrepancy.", "item.updated", "stream");
        await waitForConversationStage("complete");
        message("I found the discrepancy.", "item.completed", "stream");
        await waitForConversationStage("finish");
        message("Mid-turn update", "item.completed", "intermediate");
        message("Final summary", "item.completed", "final");
        fs.writeFileSync(args[args.indexOf("-o") + 1], "Final summary");
        emit({ type: "turn.completed", usage: {} });
        break;
      case "WORKTREE":
        emit({ type: "item.completed", item: { type: "file_change", changes: [{ path: "managed-only.txt" }] } });
        fs.writeFileSync("main-checkout.txt", "outside the managed worktree");
        emit({ type: "turn.completed", usage: {} });
        break;
      case "VIEWER": {
        const longCommand = `run\t\tchecks\r\non ${"folder/".repeat(40)}report.txt`;
        emit({ type: "item.started", item: { type: "command_execution", command: longCommand } });
        emit({ type: "item.completed", item: { type: "command_execution", command: longCommand, exit_code: 0 } });
        emit({ type: "item.started", item: { type: "command_execution", command: "check files" } });
        emit({ type: "item.completed", item: {
          type: "command_execution", command: "check files", exit_code: 2, aggregated_output: "command failed",
        } });
        emit({ type: "item.completed", item: { type: "file_change", changes: [{ path: "notes.txt" }] } });
        message("Viewer progress");
        await waitForConversationStage("viewer-finish");
        message("Viewer finished");
        fs.writeFileSync(args[args.indexOf("-o") + 1], "Viewer finished");
        emit({ type: "turn.completed", usage: { input_tokens: 7, output_tokens: 3 } });
        break;
      }
      default:
        process.stderr.write("WARN rate-limit telemetry is disabled\n");
        message("Earlier assistant text");
        fs.writeFileSync(args[args.indexOf("-o") + 1], "Authoritative final output");
        emit({ type: "turn.completed", usage: { output_tokens: 3 } });
    }
  }
}
