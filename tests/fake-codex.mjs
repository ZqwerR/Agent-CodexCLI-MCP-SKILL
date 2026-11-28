import fs from "node:fs";
import os from "node:os";
import { spawn } from "node:child_process";
import { once } from "node:events";

const args = process.argv.slice(2);
const emit = (event) => console.log(JSON.stringify(event));
const message = (text, type = "item.completed") => emit({ type, item: { type: "agent_message", text } });
const hang = () => setInterval(() => {}, 1000);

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
      case "WORKTREE":
        emit({ type: "item.completed", item: { type: "file_change", changes: [{ path: "managed-only.txt" }] } });
        fs.writeFileSync("main-checkout.txt", "outside the managed worktree");
        emit({ type: "turn.completed", usage: {} });
        break;
      default:
        process.stderr.write("WARN rate-limit telemetry is disabled\n");
        message("Earlier assistant text");
        fs.writeFileSync(args[args.indexOf("-o") + 1], "Authoritative final output");
        emit({ type: "turn.completed", usage: { output_tokens: 3 } });
    }
  }
}
