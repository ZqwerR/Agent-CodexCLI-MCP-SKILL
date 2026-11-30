import fs from "node:fs";
import net from "node:net";
import { createInterface, type Interface } from "node:readline";
import { stripVTControlCharacters } from "node:util";
import type { ViewerFrame, ViewerHandshake } from "./foreground.js";

const colors: Record<Extract<ViewerFrame, { type: "line" }>["kind"], number> = {
  header: 36, session: 36, agent: 32, command: 34, files: 35, error: 31, rate_limit: 33,
};

function print(text: string, color = 36): void {
  const safeText = stripVTControlCharacters(text).replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f]/g, "");
  const formatted = process.stdout.isTTY && process.env.NO_COLOR === undefined
    ? `\x1b[${color}m${safeText}\x1b[0m` : safeText;
  process.stdout.write(formatted + "\n");
}

function main(): void {
  const handshakePath = process.argv[2];
  if (!handshakePath) throw new Error("Missing foreground viewer handshake path.");
  const contents = fs.readFileSync(handshakePath, "utf8");
  try { fs.unlinkSync(handshakePath); } catch {}
  const { port, token } = JSON.parse(contents) as ViewerHandshake;
  if (!Number.isInteger(port) || port < 1 || port > 65535 || !/^[a-f0-9]{64}$/.test(token)) {
    throw new Error("Invalid foreground viewer handshake.");
  }

  const socket = net.createConnection({ host: "127.0.0.1", port }, () => {
    socket.write(JSON.stringify({ type: "auth", token }) + "\n");
  });
  const frames = createInterface({ input: socket, crlfDelay: Infinity });
  let input: Interface | undefined;
  let closeTimer: NodeJS.Timeout | undefined;
  let done = false;

  const exit = () => {
    clearTimeout(closeTimer);
    frames.close();
    socket.destroy();
    input?.close();
    if (input) process.stdin.destroy();
  };
  const onSignal = () => {
    exit();
    process.exit(0);
  };
  process.once("SIGINT", onSignal);
  process.once("SIGTERM", onSignal);
  // readline forwards input stream errors to the interface.
  frames.on("error", () => exit());
  socket.on("error", () => exit());

  frames.on("line", (line) => {
    if (done) return;
    let frame: ViewerFrame;
    try {
      frame = JSON.parse(line) as ViewerFrame;
    } catch {
      exit();
      return;
    }
    if (frame.type === "line") {
      print(frame.text, colors[frame.kind]);
      return;
    }
    if (frame.type !== "done") return;
    done = true;
    print("\n" + frame.summary, frame.status === "completed" ? 32 : 33);
    frames.close();
    socket.destroy();

    if (frame.autoClose) {
      if (frame.autoCloseDelaySeconds <= 0) return;
      print(`Auto-closing in ${frame.autoCloseDelaySeconds}s...`);
      closeTimer = setTimeout(exit, frame.autoCloseDelaySeconds * 1000);
    } else {
      print("Task finished. Press Enter or close this window to exit.");
    }

    if (!process.stdin.readableEnded && !process.stdin.destroyed) {
      input = createInterface({ input: process.stdin });
      input.once("line", exit);
      input.once("error", exit);
      if (frame.autoClose) input.once("close", () => process.stdin.destroy());
      else input.once("close", exit);
    }
  });
}

try {
  main();
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
}
