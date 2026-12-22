import type { TranscriptEntry } from "../claude-code/transcript.js";
import type { Tap } from "../tap.js";

// The slice of the opencode V2 plugin context (@opencode/plugin 2.x, opencode 2.x) this adapter
// touches, declared structurally so the CLI carries no opencode dependency. V2 plugins register
// hooks on the context instead of returning a hooks object; see hooks.ts for the V1 shape.
export interface V2TextPart {
  type: "text";
  text: string;
}

export interface V2SessionInfo {
  id: string;
  parentID?: string;
  location?: { directory?: string };
}

export interface V2MessagePart {
  type: string;
  text?: string;
  name?: string;
  state?: { status?: string; input?: unknown };
}

export interface V2Message {
  id?: string;
  type: string;
  text?: string;
  content?: readonly V2MessagePart[];
}

export interface V2ToolResult {
  output?: unknown;
  content?: string | Array<{ type: string; text?: string }>;
  metadata?: unknown;
}

export interface V2ToolAfter {
  tool: string;
  sessionID: string;
  input: unknown;
  status: "completed" | "error";
  result?: V2ToolResult;
}

export interface V2Registration {
  dispose(): Promise<void>;
}

export interface V2SessionHooks {
  prompt: { sessionID: string; messageID?: string; prompt: { text: string } };
  context: { sessionID: string; system: V2TextPart[] };
  compaction: { sessionID: string };
  "experimental.idle": { sessionID: string };
}

export interface V2Event {
  type: string;
  data?: unknown;
}

export interface V2Context {
  location: { directory: string };
  session: {
    get(input: { sessionID: string }): Promise<V2SessionInfo>;
    context(input: { sessionID: string }): Promise<readonly V2Message[]>;
    hook<Name extends keyof V2SessionHooks>(name: Name, callback: (event: V2SessionHooks[Name]) => Promise<void> | void): Promise<V2Registration>;
  };
  tool: {
    hook(name: "execute.after", callback: (event: V2ToolAfter) => Promise<void> | void): Promise<V2Registration>;
  };
  event: {
    subscribe(options?: { types?: string[]; signal?: AbortSignal }): AsyncIterable<V2Event>;
  };
}

export interface OpencodeV2Deps {
  openTap: (session: string, cwd: string, harness?: string) => Promise<Tap | null>;
  // Longest the first model request waits for the session-start inject.
  injectWaitMs?: number;
  now?: () => number;
}

const INJECT_WAIT_MS = 4000;
const WRITE_TOOLS = new Set(["edit", "write", "multiedit", "apply_patch"]);

interface SessionState {
  tap: Tap | null;
  opened: Promise<void>;
  started: Promise<void>;
  inject: string;
  queue: Promise<void>;
  // One entry per reply, for the checkpoint counter.
  entries: TranscriptEntry[];
  // The user message the current turn answers; replies after it are this turn's.
  prompt: string;
  // Files touched since the last reply.
  paths: string[];
  nudge: string | null;
  mail: string[];
  closeInbox: (() => void) | null;
  frozen: string;
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null;
}

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

// V2 tools name the file `path`; V1 named it `filePath`. Relative paths are read from the repository root.
function filePathOf(input: unknown): string {
  if (!isRecord(input)) return "";
  if (typeof input.path === "string") return input.path;
  return typeof input.filePath === "string" ? input.filePath : "";
}

// Appends text where the model reads a tool's result: the output string, the content string, or a
// new text content part.
export function withNotice(result: V2ToolResult | undefined, text: string): V2ToolResult {
  const r = result ?? {};
  if (typeof r.output === "string") return { ...r, output: `${r.output}\n\n${text}` };
  if (typeof r.content === "string") return { ...r, content: `${r.content}\n\n${text}` };
  if (Array.isArray(r.content)) return { ...r, content: [...r.content, { type: "text", text }] };
  return { ...r, output: text };
}

// The replies to the last user message: their text joined, and the files their edit tools named.
export function lastReply(messages: readonly V2Message[], promptID: string): { text: string; paths: string[] } {
  let from = messages.length;
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const m = messages[i]!;
    if (m.type === "user" && (!promptID || m.id === promptID)) {
      from = i + 1;
      break;
    }
  }
  const texts: string[] = [];
  const paths: string[] = [];
  for (const m of messages.slice(from)) {
    if (m.type !== "assistant") continue;
    for (const part of m.content ?? []) {
      if (part.type === "text" && part.text?.trim()) texts.push(part.text.trim());
      if (part.type === "tool" && part.name && WRITE_TOOLS.has(part.name)) {
        const file = filePathOf(part.state?.input);
        if (file) paths.push(file);
      }
    }
  }
  return { text: texts.join("\n\n"), paths: [...new Set(paths)] };
}

// Maps opencode V2 hooks onto one Tap per session. The prompt hook opens the session and spools
// the user turn; the context hook puts recall, a due nudge and teammates' mail into the system
// prompt of every model request; the tool hook adds the file notice to edit and write results;
// the idle hook, which opencode awaits before the session rests, reads the turn's replies from the
// session's own history and spools them, so one-shot runs lose nothing.
export async function createOpencodeV2(ctx: V2Context, deps: OpencodeV2Deps): Promise<() => Promise<void>> {
  const sessions = new Map<string, Promise<SessionState | null>>();
  const now = deps.now ?? Date.now;

  const start = (s: SessionState): Promise<void> =>
    s.opened
      .then(async () => {
        if (s.tap) s.inject = await s.tap.start();
      })
      .catch(() => undefined);

  const open = (id: string): Promise<SessionState | null> => {
    const existing = sessions.get(id);
    if (existing) return existing;
    const p = ctx.session
      .get({ sessionID: id })
      .catch(() => ({ id }) as V2SessionInfo)
      .then((info): SessionState | null => {
        // Subagent sessions are the main session's tool calls, not conversations.
        if (typeof info.parentID === "string") return null;
        const cwd = info.location?.directory || ctx.location.directory;
        const s: SessionState = {
          tap: null,
          opened: Promise.resolve(),
          started: Promise.resolve(),
          inject: "",
          queue: Promise.resolve(),
          entries: [],
          prompt: "",
          paths: [],
          nudge: null,
          mail: [],
          closeInbox: null,
          frozen: "",
        };
        s.opened = deps
          .openTap(id, cwd, "opencode")
          .then((tap) => {
            s.tap = tap;
            if (tap) {
              tap.seen();
              s.closeInbox = tap.openInbox((text) => s.mail.push(text));
            }
          })
          .catch(() => undefined);
        s.started = start(s);
        return s;
      });
    sessions.set(id, p);
    return p;
  };

  // Mesh calls run in order per session, once the tap is open, and never surface.
  const enqueue = (s: SessionState, fn: (tap: Tap) => Promise<void>): Promise<void> => {
    s.queue = s.queue
      .then(() => s.opened)
      .then(() => (s.tap ? fn(s.tap) : undefined))
      .catch(() => undefined);
    return s.queue;
  };

  const takeMail = (s: SessionState): string => {
    const text = s.mail.join("\n\n");
    s.mail = [];
    return text;
  };

  const settle = async (id: string): Promise<void> => {
    const s = await open(id);
    if (!s) return;
    const messages = await ctx.session.context({ sessionID: id }).catch(() => [] as V2Message[]);
    const reply = lastReply(messages, s.prompt);
    const paths = [...new Set([...s.paths, ...reply.paths])];
    s.paths = [];
    s.tap?.settle();
    if (reply.text || paths.length > 0) {
      s.entries.push({ role: "assistant", text: reply.text, paths, at: now() });
      await enqueue(s, (tap) => tap.assistant(reply.text, paths, { reply: true }));
    }
    await enqueue(s, async (tap) => {
      await tap.state("idle");
      await tap.flush(false);
    });
  };

  const registrations: V2Registration[] = [];
  const register = async (p: Promise<V2Registration>): Promise<boolean> => {
    try {
      registrations.push(await p);
      return true;
    } catch {
      return false;
    }
  };

  await register(
    ctx.session.hook("prompt", async (e) => {
      const text = e.prompt.text.trim();
      if (!text) return;
      const s = await open(e.sessionID);
      if (!s) return;
      s.prompt = e.messageID ?? "";
      s.paths = [];
      await enqueue(s, async (tap) => {
        s.frozen = await tap.frozen();
        if (s.frozen) return;
        await tap.state("working");
        await tap.user(text);
        // The nudge is decided at the prompt and delivered hidden, through the system prompt below.
        s.nudge = tap.nudge(s.entries);
      });
    }),
  );

  await register(
    ctx.session.hook("context", async (e) => {
      const s = await open(e.sessionID);
      if (!s) return;
      await Promise.race([s.started, sleep(deps.injectWaitMs ?? INJECT_WAIT_MS)]);
      if (s.inject) e.system.push({ type: "text", text: s.inject });
      if (s.frozen) e.system.push({ type: "text", text: `${s.frozen} Do nothing else in this session: tell the user this in one line and stop.` });
      if (s.nudge) {
        e.system.push({ type: "text", text: s.nudge });
        s.nudge = null;
      }
      const mail = takeMail(s);
      if (mail) e.system.push({ type: "text", text: mail });
    }),
  );

  await register(
    ctx.tool.hook("execute.after", async (e) => {
      const s = await open(e.sessionID);
      if (!s) return;
      const file = WRITE_TOOLS.has(e.tool) ? filePathOf(e.input) : "";
      if (file) s.paths.push(file);
      if (e.status !== "completed") return;
      // The file notice rides on the tool result, the one place opencode lets a plugin speak
      // mid-run; a teammate's message rides on any tool's result.
      await s.opened;
      const notice = file && s.tap ? await s.tap.edit(file).catch(() => "") : "";
      const text = [notice, takeMail(s)].filter(Boolean).join("\n\n");
      if (text) e.result = withNotice(e.result, text);
    }),
  );

  // The compaction request is the last model call with the full history: send the spool, then
  // fetch recall again for the system prompt of the requests that follow.
  await register(
    ctx.session.hook("compaction", async (e) => {
      const s = await open(e.sessionID);
      if (!s) return;
      await enqueue(s, (tap) => tap.end());
      s.started = start(s);
    }),
  );

  const controller = new AbortController();
  const events = ["session.deleted"];
  // Older 2.x releases without the idle hook fall back to the execution events, which a one-shot
  // run may exit before delivering.
  const idleHook = await register(ctx.session.hook("experimental.idle", (e) => settle(e.sessionID)));
  if (!idleHook) events.push("session.execution.succeeded", "session.execution.failed", "session.execution.interrupted");

  void (async () => {
    try {
      for await (const event of ctx.event.subscribe({ types: events, signal: controller.signal })) {
        const id = isRecord(event.data) && typeof event.data.sessionID === "string" ? event.data.sessionID : "";
        if (!id) continue;
        if (event.type === "session.deleted") {
          const s = await sessions.get(id);
          sessions.delete(id);
          if (!s) continue;
          s.closeInbox?.();
          await enqueue(s, (tap) => tap.end());
        } else await settle(id);
      }
    } catch {
      // The stream ends with the plugin.
    }
  })();

  return async () => {
    controller.abort();
    await Promise.all(registrations.map((r) => r.dispose().catch(() => undefined)));
    for (const p of sessions.values()) {
      const s = await p;
      if (!s) continue;
      s.closeInbox?.();
      await enqueue(s, (tap) => tap.end());
    }
    sessions.clear();
  };
}
