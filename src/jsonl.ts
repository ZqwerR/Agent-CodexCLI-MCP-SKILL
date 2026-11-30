import { createHash } from "node:crypto";
import { detectRateLimit, isBenignConfigWarning } from "./guards.js";

export interface TokenUsage {
  input_tokens?: number;
  cached_input_tokens?: number;
  cache_write_input_tokens?: number;
  output_tokens?: number;
  reasoning_output_tokens?: number;
}

export interface ParsedLineOutcome {
  rateLimited: boolean;
  rateLimitReason?: string;
  sessionId?: string;
  event?: Record<string, unknown>;
}

interface AgentMessage {
  id?: string;
  text?: string;
  completed: boolean;
  digest?: string;
  deliveredDigest?: string;
}

const MAX_AGENT_ENTRIES = 128;
const MAX_UNREAD_UNITS = 64 * 1024; // At most 128 KiB of UTF-16 text per task.

export class CodexEventAccumulator {
  sessionId?: string;
  lastCompletedAgentMessage = "";
  private lastAgentMessage = "";
  private lastCommandOutput = "";
  tokenUsage?: TokenUsage;
  eventCount = 0;
  lastActivity = "starting";
  turnFailed = false;
  readonly errors: string[] = [];
  readonly changedFiles = new Set<string>();

  private readonly agentMessages: AgentMessage[] = [];
  private readonly agentMessagesById = new Map<string, AgentMessage>();
  private readonly retiredAgentIds = new Set<string>();
  private openAnonymousEntry?: AgentMessage;
  private lastCompletedAgentEntry?: AgentMessage;
  private readonly extraRateLimitPatterns: string[];

  constructor(extraRateLimitPatterns: string[] = []) {
    this.extraRateLimitPatterns = extraRateLimitPatterns;
  }

  get recentOutput(): string {
    return this.lastAgentMessage || this.lastCommandOutput || truncateOutput(this.lastActivity);
  }

  recordCommandOutput(output: string): void {
    if (output.trim()) this.lastCommandOutput = truncateOutput(output);
  }

  drainUnreadAgentMessages({ consume = true, excludeFinalMessage, maxTotalChars = 4000 }: {
    consume?: boolean;
    excludeFinalMessage?: string;
    maxTotalChars?: number;
  } = {}): string[] {
    const unread = this.agentMessages.filter((entry): entry is AgentMessage & { text: string } => entry.text !== undefined);
    const finalMessage = excludeFinalMessage?.trim();
    let excluded: AgentMessage | undefined;
    if (finalMessage) {
      const digest = messageDigest(finalMessage);
      excluded = unread.find((entry) => entry === this.lastCompletedAgentEntry && entry.digest === digest);
      const lastUnread = unread.at(-1);
      if (!excluded && lastUnread?.digest === digest) excluded = lastUnread;
    }

    const messages: string[] = [];
    let remaining = Math.floor(maxTotalChars);
    for (let index = unread.length - 1; index >= 0 && remaining > 0; index -= 1) {
      const entry = unread[index];
      if (entry === excluded) continue;
      const { text } = entry;
      if (text.length > remaining) {
        if (messages.length > 0) break;
        messages.push(sliceTailUnicodeSafe(text, remaining));
        break;
      } else {
        messages.push(text);
        remaining -= text.length;
      }
    }

    if (consume) {
      // Advance past the full snapshot, including entries omitted from this response.
      for (let index = 0; index < this.agentMessages.length;) {
        const entry = this.agentMessages[index];
        if (entry.completed) {
          this.discardAgentMessage(index);
          continue;
        }
        if (entry.text !== undefined) {
          entry.text = undefined;
          entry.deliveredDigest = entry.digest;
        }
        index += 1;
      }
    }
    return messages.reverse();
  }

  feedLine(rawLine: string): ParsedLineOutcome {
    const line = rawLine.trim();
    if (!line) {
      return { rateLimited: false };
    }

    let event: Record<string, unknown>;
    try {
      const parsed = JSON.parse(line);
      if (!parsed || typeof parsed !== "object") {
        return this.checkRawTextForRateLimit(line);
      }
      event = parsed as Record<string, unknown>;
    } catch {
      return this.checkRawTextForRateLimit(line);
    }

    this.eventCount += 1;
    return { ...this.feedEvent(event), event };
  }

  private feedEvent(event: Record<string, unknown>): ParsedLineOutcome {
    const type = typeof event.type === "string" ? event.type : "";

    if (type === "thread.started") {
      const tid =
        typeof event.thread_id === "string"
          ? event.thread_id
          : typeof event.session_id === "string"
            ? event.session_id
            : undefined;
      if (tid) {
        this.sessionId = tid;
        this.lastActivity = `session started (${tid})`;
        return { rateLimited: false, sessionId: tid };
      }
      return { rateLimited: false };
    }

    if (type === "turn.started") {
      this.lastActivity = "turn started";
      return { rateLimited: false };
    }

    if (type === "turn.completed") {
      this.lastActivity = "turn completed";
      if (event.usage && typeof event.usage === "object") {
        const u = event.usage as Record<string, unknown>;
        this.tokenUsage = {
          input_tokens: asOptionalNumber(u.input_tokens),
          cached_input_tokens: asOptionalNumber(u.cached_input_tokens),
          cache_write_input_tokens: asOptionalNumber(u.cache_write_input_tokens),
          output_tokens: asOptionalNumber(u.output_tokens),
          reasoning_output_tokens: asOptionalNumber(u.reasoning_output_tokens),
        };
      }
      return { rateLimited: false };
    }

    if (type === "turn.failed") {
      this.turnFailed = true;
      const msg = extractErrorDiagnostic(event);
      return this.recordError(msg || JSON.stringify(event), "turn failed");
    }

    if (type === "error") {
      const msg = extractErrorDiagnostic(event);
      return this.recordError(msg || JSON.stringify(event));
    }

    if (type === "item.started" || type === "item.updated" || type === "item.completed") {
      const item = event.item as Record<string, unknown> | undefined;
      if (!item || typeof item !== "object") {
        return { rateLimited: false };
      }
      const itemType = typeof item.type === "string" ? item.type : "";

      if (itemType === "agent_message") {
        const text = extractMessageText(item);
        if (text) {
          this.lastAgentMessage = truncateOutput(text);
          this.lastActivity = "assistant response received";
        }
        if (type === "item.updated" || type === "item.completed") {
          const id = typeof item.id === "string" && item.id ? item.id : undefined;
          this.recordAgentMessage(text.trim(), type === "item.completed", id);
        }
        return { rateLimited: false };
      }

      if (itemType === "command_execution") {
        const cmd = typeof item.command === "string" ? item.command : "";
        const exitCode = asOptionalNumber(item.exit_code);
        for (const value of [item.aggregated_output, item.output, item.stdout, item.stderr]) {
          if (typeof value === "string") this.recordCommandOutput(value);
        }
        if (cmd) {
          this.lastActivity =
            type === "item.completed"
              ? `command finished (exit ${exitCode ?? "?"}): ${truncate(cmd, 80)}`
              : `running command: ${truncate(cmd, 80)}`;
        }
        return { rateLimited: false };
      }

      if (itemType === "file_change" && type === "item.completed" && item.status !== "failed") {
        for (const file of extractChangedPaths(item)) this.changedFiles.add(file);
        this.lastActivity = `edited files (${this.changedFiles.size} touched)`;
        return { rateLimited: false };
      }

      if (itemType === "mcp_tool_call") {
        const tool = typeof item.tool === "string" ? item.tool : typeof item.name === "string" ? item.name : "mcp_tool";
        this.lastActivity = `mcp tool: ${tool}`;
        return { rateLimited: false };
      }

      if (itemType === "reasoning") {
        this.lastActivity = "reasoning";
        return { rateLimited: false };
      }

      if (itemType === "error") {
        const msg = extractErrorDiagnostic(item);
        return this.recordError(msg || JSON.stringify(item));
      }
    }

    return { rateLimited: false };
  }

  private recordAgentMessage(text: string, completed: boolean, id?: string): void {
    if (id && this.retiredAgentIds.has(id)) return;
    let entry = id ? this.agentMessagesById.get(id) : this.openAnonymousEntry;
    if (!text) {
      entry ??= this.openAnonymousEntry;
      if (completed && entry) {
        entry.completed = true;
        if (entry === this.openAnonymousEntry) this.openAnonymousEntry = undefined;
      }
      return;
    }

    if (!entry) {
      entry = { id, completed };
      this.agentMessages.push(entry);
      if (id) this.agentMessagesById.set(id, entry);
      this.openAnonymousEntry = !id && !completed ? entry : undefined;
    }
    if (completed) {
      entry.completed = true;
      if (entry === this.openAnonymousEntry) this.openAnonymousEntry = undefined;
      this.lastCompletedAgentMessage = text;
      this.lastCompletedAgentEntry = entry;
    }
    entry.digest = messageDigest(text);
    // Copy the retained text so a short slice cannot hold a large original string in memory.
    entry.text = entry.digest === entry.deliveredDigest ? undefined
      : Buffer.from(sliceTailUnicodeSafe(text, MAX_UNREAD_UNITS), "utf16le").toString("utf16le");

    let retainedUnits = this.agentMessages.reduce((units, message) => units + (message.text?.length ?? 0), 0);
    while (this.agentMessages.length > MAX_AGENT_ENTRIES || retainedUnits > MAX_UNREAD_UNITS) {
      retainedUnits -= this.agentMessages[0].text?.length ?? 0;
      this.discardAgentMessage(0);
    }
  }

  private discardAgentMessage(index: number): void {
    const [entry] = this.agentMessages.splice(index, 1);
    if (entry === this.openAnonymousEntry) this.openAnonymousEntry = undefined;
    if (entry === this.lastCompletedAgentEntry) this.lastCompletedAgentEntry = undefined;
    if (entry.id) {
      this.agentMessagesById.delete(entry.id);
      if (entry.completed) {
        this.retiredAgentIds.add(entry.id);
        if (this.retiredAgentIds.size > MAX_AGENT_ENTRIES) {
          this.retiredAgentIds.delete(this.retiredAgentIds.values().next().value!);
        }
      }
    }
  }

  private checkRawTextForRateLimit(line: string): ParsedLineOutcome {
    const rl = detectRateLimit(line, this.extraRateLimitPatterns);
    if (rl.matched) return this.recordError(line);
    return { rateLimited: false };
  }

  private recordError(msg: string, activity = "error"): ParsedLineOutcome {
    const rl = detectRateLimit(msg, this.extraRateLimitPatterns);
    if (rl.matched || !isBenignConfigWarning(msg)) {
      this.errors.push(truncate(msg, 1600));
      if (this.errors.length > 10) this.errors.shift();
      this.lastActivity = `${activity}: ${truncate(msg, 120)}`;
    }
    return { rateLimited: rl.matched, rateLimitReason: rl.reason };
  }
}

function collectErrorFields(obj: Record<string, unknown>, parts: string[], seen: Set<string>): void {
  const push = (val: unknown, label?: string) => {
    if (typeof val === "string" && val.trim()) {
      const entry = label ? `${label}=${val.trim()}` : val.trim();
      if (!seen.has(entry)) {
        seen.add(entry);
        parts.push(entry);
      }
    } else if (typeof val === "number" && Number.isFinite(val)) {
      const entry = label ? `${label}=${val}` : String(val);
      if (!seen.has(entry)) {
        seen.add(entry);
        parts.push(entry);
      }
    }
  };

  push(obj.message);
  push(obj.code);
  push(obj.type !== "error" && obj.type !== "turn.failed" ? obj.type : undefined);
  push(obj.status, "status");
  push(obj.status_code, "status");
  push(obj.http_status, "http_status");

  if (typeof obj.error === "string") {
    push(obj.error);
  } else if (obj.error && typeof obj.error === "object") {
    collectErrorFields(obj.error as Record<string, unknown>, parts, seen);
  }
}

export function extractErrorDiagnostic(obj: Record<string, unknown>): string {
  const parts: string[] = [];
  collectErrorFields(obj, parts, new Set());
  return parts.join(" ");
}

function messageDigest(text: string): string {
  return createHash("sha256").update(text, "utf16le").digest("hex");
}

function sliceTailUnicodeSafe(text: string, maxUnits: number): string {
  if (text.length <= maxUnits) return text;
  let start = text.length - (maxUnits - 1);
  if (start > 0 && start < text.length) {
    const code = text.charCodeAt(start);
    if (code >= 0xDC00 && code <= 0xDFFF) start += 1;
  }
  return `…${text.slice(start)}`;
}

function truncateOutput(text: string): string {
  const tail = sliceTailUnicodeSafe(text.trim(), 800);
  return Buffer.from(tail, "utf16le").toString("utf16le");
}

export function extractMessageText(item: Record<string, unknown>): string {
  if (typeof item.text === "string") {
    return item.text;
  }
  if (Array.isArray(item.content)) {
    const parts: string[] = [];
    for (const part of item.content) {
      if (part && typeof part === "object" && typeof (part as Record<string, unknown>).text === "string") {
        parts.push((part as Record<string, unknown>).text as string);
      }
    }
    return parts.join("\n");
  }
  return "";
}

export function extractChangedPaths(item: Record<string, unknown>): string[] {
  const changes = Array.isArray(item.changes) ? item.changes : [];
  const paths: string[] = [];
  for (const entry of changes) {
    if (entry && typeof entry === "object") {
      const file = (entry as Record<string, unknown>).path;
      if (typeof file === "string" && file.trim()) paths.push(file);
    }
  }
  if (typeof item.path === "string" && item.path.trim()) paths.push(item.path);
  return paths;
}

export function asOptionalNumber(val: unknown): number | undefined {
  return typeof val === "number" && Number.isFinite(val) ? val : undefined;
}

function truncate(text: string, maxLen: number): string {
  const single = text.replace(/\s+/g, " ").trim();
  return single.length > maxLen ? `${single.slice(0, maxLen)}...` : single;
}
