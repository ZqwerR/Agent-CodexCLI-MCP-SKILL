import { once } from "node:events";
import fs from "node:fs";
import net from "node:net";
import { createInterface, type Interface } from "node:readline";
import { stripVTControlCharacters } from "node:util";
import type { ViewerFrame, ViewerHandshake } from "./foreground.js";

type LineFrame = Extract<ViewerFrame, { type: "line" }>;

const colors: Record<LineFrame["kind"], number | string> = {
  header: 36, session: 90, agent: "1;32", command: 90, command_error: 93, files: 35, error: 91, rate_limit: 93,
};

function sanitizeText(text: string): string {
  return stripVTControlCharacters(text).replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f]/g, "");
}

function colorize(text: string, color: number | string = 36): string {
  return process.stdout.isTTY && process.env.NO_COLOR === undefined
    ? `\x1b[${color}m${text}\x1b[0m` : text;
}

function formatLine({ kind, text }: LineFrame): string {
  const safeText = sanitizeText(text);
  if (kind === "agent" || kind === "command_error") {
    const prefix = kind === "agent" ? "\n" : "";
    const newline = safeText.indexOf("\n");
    if (newline === -1) return prefix + colorize(safeText, colors[kind]);
    const heading = colorize(safeText.slice(0, newline), colors[kind]);
    const body = safeText.slice(newline + 1);
    return prefix + heading + "\n" + (kind === "command_error" ? colorize(body, 91) : body);
  }
  return colorize(safeText, colors[kind]) + (kind === "header" ? "\n" : "");
}

async function main(): Promise<void> {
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
  let framesClosed = false;
  frames.once("close", () => { framesClosed = true; });
  const shutdown = new AbortController();
  let input: Interface | undefined;
  let closeTimer: NodeJS.Timeout | undefined;

  const exit = () => {
    if (shutdown.signal.aborted) return;
    shutdown.abort();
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
  socket.once("close", () => frames.close());
  process.stdout.on("error", () => exit());

  async function print(text: string): Promise<void> {
    if (!process.stdout.write(text + "\n")) {
      if (!framesClosed) frames.pause();
      await once(process.stdout, "drain", { signal: shutdown.signal });
      if (!framesClosed) frames.resume();
    }
  }

  try {
    // readline can emit more lines from the current chunk after pause(). Consume them one at a time.
    for await (const line of frames) {
      if (shutdown.signal.aborted) return;
      let frame: ViewerFrame;
      try {
        frame = JSON.parse(line) as ViewerFrame;
      } catch {
        exit();
        return;
      }
      if (frame.type === "line") {
        await print(formatLine(frame));
        continue;
      }
      if (frame.type !== "done") continue;
      frames.close();
      socket.destroy();
      await print("\n" + colorize(sanitizeText(frame.summary), frame.status === "completed" ? 32 : 33));
      if (shutdown.signal.aborted) return;

      if (frame.autoClose) {
        if (frame.autoCloseDelaySeconds <= 0) return;
        await print(colorize(sanitizeText(`Auto-closing in ${frame.autoCloseDelaySeconds}s...`)));
        if (shutdown.signal.aborted) return;
        closeTimer = setTimeout(exit, frame.autoCloseDelaySeconds * 1000);
      } else {
        await print(colorize("Task finished. Press Enter or close this window to exit."));
      }

      if (!shutdown.signal.aborted && !process.stdin.readableEnded && !process.stdin.destroyed) {
        input = createInterface({ input: process.stdin });
        input.once("line", exit);
        input.once("error", exit);
        if (frame.autoClose) input.once("close", () => process.stdin.destroy());
        else input.once("close", exit);
      }
      return;
    }
  } catch (error) {
    if (shutdown.signal.aborted) return;
    exit();
    throw error;
  }
}

void main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
});
