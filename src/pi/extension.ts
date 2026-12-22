import path from "node:path";
import type { TranscriptEntry } from "../claude-code/transcript.js";
import { openTap } from "../runtime.js";
import type { Tap } from "../tap.js";

// The slice of pi 1.4's extension API this file uses, declared structurally so the package needs
// no pi dependency. Shapes follow pi's dist/core/extensions/types.d.ts.
export interface PiContent {
  type: string;
  text?: string;
}

export interface PiMessage {
  role: string;
  content: string | PiContent[];
  // Epoch ms.
  timestamp?: number;
}

export interface PiEntry {
  type: string;
  message?: PiMessage;
}

export interface PiContext {
  cwd: string;
  sessionManager: { getSessionId(): string; getBranch(): PiEntry[] };
}

export interface PiCustomMessage {
  customType: string;
  content: string;
  display: boolean;
}

export interface PiBoundaryResult {
  entries?: ({ type: "custom_message" } & PiCustomMessage)[];
  continue?: boolean;
}

export interface PiEvents {
  session_start: [{ reason: string }, void];
  before_agent_start: [{ messageType: "user"; prompt: string } | { messageType: "custom" }, { message: PiCustomMessage } | undefined];
  turn_end: [{ message: PiMessage }, undefined];
  tool_call: [{ toolName: string; input: Record<string, unknown> }, undefined];
  // The handler may return a partial patch of the result; `content` replaces the model-visible text.
  tool_result: [{ toolName: string; input: Record<string, unknown>; content: PiContent[]; structuredContent?: unknown }, { content: PiContent[]; structuredContent?: unknown } | undefined];
  agent_before_settle: [{ outcome: "completed" | "aborted" | "error" }, PiBoundaryResult | undefined];
  session_before_compact: [{ reason: string }, undefined];
  session_compact: [{ reason: string }, void];
  session_shutdown: [{ reason: string }, void];
}

export interface PiApi {
  on<E extends keyof PiEvents>(event: E, handler: (event: PiEvents[E][0], ctx: PiContext) => PiEvents[E][1] | Promise<PiEvents[E][1]>): unknown;
}

export type TapLike = Pick<Tap, "start" | "user" | "assistant" | "nudge" | "end" | "edit" | "state" | "openInbox" | "seen" | "frozen" | "settle">;

export interface PiExtensionDeps {
  open?: (session: string, cwd: string, harness?: string) => Promise<TapLike | null>;
  now?: () => number;
}

export const INJECT_TYPE = "meshpoint";
const EDITING_TOOLS = new Set(["edit", "write"]);

export function messageText(content: string | PiContent[]): string {
  if (typeof content === "string") return content.trim();
  return content
    .map((c) => (c.type === "text" && typeof c.text === "string" ? c.text : ""))
    .filter(Boolean)
    .join("\n")
    .trim();
}

// Assistant replies already on the session branch, so a resumed session counts toward its
// checkpoint from where it left off.
export function assistantEntries(branch: PiEntry[]): TranscriptEntry[] {
  const out: TranscriptEntry[] = [];
  for (const e of branch) {
    if (e.type !== "message" || e.message?.role !== "assistant") continue;
    const text = messageText(e.message.content);
    if (text) out.push({ role: "assistant", text, paths: [], at: e.message.timestamp ?? 0 });
  }
  return out;
}

// Event mapping: session_start opens the Tap and starts recall in the background; the first
// user run injects it as a hidden custom message and records the prompt, and a due checkpoint
// nudge rides in that same hidden message, so the user never sees it; turn_end and tool_call
// collect the run's reply text and edited files; agent_before_settle spools the reply; compaction
// and shutdown flush. Every handler swallows failures: the mesh must never break pi.
export function meshpointExtension(pi: PiApi, deps: PiExtensionDeps = {}): void {
  const open = deps.open ?? openTap;
  const now = deps.now ?? Date.now;
  let tap: TapLike | null = null;
  let inject: Promise<string> | null = null;
  let entries: TranscriptEntry[] = [];
  let texts: string[] = [];
  let paths: string[] = [];
  // Teammates' messages from the inbox socket, shown on the next tool result or prompt.
  let mail: string[] = [];
  let closeInbox: (() => void) | null = null;
  const takeMail = (): string => {
    const text = mail.join("\n\n");
    mail = [];
    return text;
  };

  const quiet = async <T>(work: () => Promise<T>): Promise<T | undefined> => {
    try {
      return await work();
    } catch {
      return undefined;
    }
  };

  pi.on("session_start", (_event, ctx) =>
    quiet(async () => {
      tap = await open(ctx.sessionManager.getSessionId(), ctx.cwd, "pi");
      if (!tap) return;
      entries = assistantEntries(ctx.sessionManager.getBranch());
      texts = [];
      paths = [];
      mail = [];
      inject = tap.start();
      tap.seen();
      closeInbox?.();
      closeInbox = tap.openInbox((text) => mail.push(text));
    }),
  );

  pi.on("before_agent_start", (event) =>
    quiet(async () => {
      if (!tap || event.messageType !== "user") return undefined;
      // pi cannot refuse a prompt; a handed-off session tells the agent to do nothing but relay.
      const frozen = await tap.frozen();
      if (frozen) return { message: { customType: INJECT_TYPE, content: `${frozen} Do nothing else in this session: tell the user this in one line and stop.`, display: false } };
      await tap.state("working");
      await tap.user(event.prompt);
      const start = inject ? await inject : "";
      inject = null;
      const text = [start, tap.nudge(entries), takeMail()].filter(Boolean).join("\n\n");
      return text ? { message: { customType: INJECT_TYPE, content: text, display: false } } : undefined;
    }),
  );

  pi.on("turn_end", (event) => {
    if (!tap || event.message.role !== "assistant") return undefined;
    const text = messageText(event.message.content);
    if (text) texts.push(text);
    return undefined;
  });

  pi.on("tool_call", (event, ctx) => {
    const p = event.input.path;
    if (tap && EDITING_TOOLS.has(event.toolName) && typeof p === "string" && p) paths.push(path.resolve(ctx.cwd, p));
    return undefined;
  });

  // The file notice rides on the edit's result: pi lets a handler patch `content`, and a patch
  // without `structuredContent` would drop it, so both go back. A teammate's message rides on any
  // tool's result, so a working agent hears it within one tool call.
  pi.on("tool_result", (event, ctx) =>
    quiet(async () => {
      if (!tap) return undefined;
      const p = event.input.path;
      const notice = EDITING_TOOLS.has(event.toolName) && typeof p === "string" && p ? await tap.edit(path.resolve(ctx.cwd, p)) : "";
      const text = [notice, takeMail()].filter(Boolean).join("\n\n");
      if (!text) return undefined;
      const content: PiContent[] = [...event.content, { type: "text", text }];
      return event.structuredContent === undefined ? { content } : { content, structuredContent: event.structuredContent };
    }),
  );

  pi.on("agent_before_settle", (event) =>
    quiet(async () => {
      if (!tap) return undefined;
      await tap.state("idle");
      const text = texts.join("\n\n");
      const touched = [...new Set(paths)];
      texts = [];
      paths = [];
      if (text || touched.length > 0) {
        await tap.assistant(text, touched);
        entries.push({ role: "assistant", text, paths: touched, at: now() });
      }
      tap.settle();
      return undefined;
    }),
  );

  pi.on("session_before_compact", () =>
    quiet(async () => {
      await tap?.end();
      return undefined;
    }),
  );

  // The injected recall may have been summarized away; fetch it again for the next prompt.
  pi.on("session_compact", () => {
    if (tap) inject = tap.start();
  });

  pi.on("session_shutdown", () =>
    quiet(async () => {
      const closing = tap;
      tap = null;
      inject = null;
      closeInbox?.();
      closeInbox = null;
      await closing?.end();
    }),
  );
}

export default function (pi: PiApi): void {
  meshpointExtension(pi);
}
