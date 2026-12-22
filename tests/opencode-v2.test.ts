import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CHECKPOINT_TURNS, Checkpoints } from "../src/checkpoints.js";
import { createOpencodeV2, lastReply, withNotice, type V2Context, type V2Event, type V2Message, type V2SessionInfo, type V2TextPart, type V2ToolAfter } from "../src/opencode/v2.js";
import { FLUSH_AFTER_MS, Spool } from "../src/spool.js";
import { Tap, type InboxSocket } from "../src/tap.js";

type Call = { method: string; url: string; body: any };

let dir: string;
let calls: Call[];
let clock: number;

const REPO = { project: "github.com--acme--web", branch: "master", root: "/repo" };

function fakeFetch() {
  return vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    calls.push({ method: init?.method ?? "GET", url, body: init?.body ? JSON.parse(init.body as string) : undefined });
    if (url.includes("/v1/recall")) {
      return Response.json({
        project: "p",
        branch: "master",
        checkpoint: null,
        items: [{ id: "d1", kind: "decision", title: "Use KV", body: "edge speed", branch: "master", created_at: 1, confirmations: 0, retracted: 0, provenance: "" }],
        generated_at: clock,
        source: "kv",
      });
    }
    if (url.includes("/v1/presence")) return Response.json({ presence: [{ agent: "agent-2", user: "sam", branch: "master", paths: [], updated_at: clock }] });
    if (url.includes("/v1/context")) {
      return Response.json({ items: [], presence: url.includes("a.test.ts") ? [{ agent: "codex", user: "alice", branch: "feature", paths: ["tests/a.test.ts"], updated_at: clock }] : [] });
    }
    return Response.json({ accepted: 1 }, { status: 202 });
  }) as unknown as typeof fetch;
}

let sockets: Array<{ listeners: Record<string, Array<(e?: { data: unknown }) => void>>; closed: boolean }>;
function fakeSocket(): InboxSocket {
  const s = { listeners: {} as Record<string, Array<(e?: { data: unknown }) => void>>, closed: false };
  sockets.push(s);
  return {
    addEventListener: ((type: string, fn: (e?: { data: unknown }) => void) => void (s.listeners[type] = [...(s.listeners[type] ?? []), fn])) as InboxSocket["addEventListener"],
    send: () => undefined,
    close: () => void (s.closed = true),
  };
}
const pushMessage = (text: string) =>
  sockets.at(-1)!.listeners.message![0]!({
    data: JSON.stringify({
      type: "message",
      message: { id: "3f9c1a2b-0000-4000-8000-000000000001", from: "u", from_handle: "bob", from_agent: "pi", by_agent: false, to: "v", to_handle: "me", project: REPO.project, branch: "master", text, sent_at: clock, delivered_at: null, delivered_to: null, read_at: null, todo_id: null },
    }),
  });

// A fake V2 context: hooks land in `hooks`, events are played with `emit`, history comes from `messages`.
interface Fake {
  ctx: V2Context;
  hooks: Record<string, (e: any) => Promise<void> | void>;
  disposed: string[];
  emit: (event: V2Event) => void;
  end: () => void;
  infos: Record<string, V2SessionInfo>;
  messages: Record<string, V2Message[]>;
  subscribed: string[][];
  missing: Set<string>;
}

function fake(): Fake {
  const hooks: Record<string, (e: any) => Promise<void> | void> = {};
  const disposed: string[] = [];
  const queue: V2Event[] = [];
  let wake: (() => void) | null = null;
  let ended = false;
  const infos: Record<string, V2SessionInfo> = { s1: { id: "s1", location: { directory: "/repo" } }, child: { id: "child", parentID: "s1", location: { directory: "/repo" } } };
  const messages: Record<string, V2Message[]> = {};
  const subscribed: string[][] = [];
  const missing = new Set<string>();
  const registration = (name: string) => ({ dispose: async () => void disposed.push(name) });
  const ctx: V2Context = {
    location: { directory: "/repo" },
    session: {
      get: async ({ sessionID }) => {
        const info = infos[sessionID];
        if (!info) throw new Error("not found");
        return info;
      },
      context: async ({ sessionID }) => messages[sessionID] ?? [],
      hook: async (name, cb) => {
        if (missing.has(name)) throw new Error(`unknown hook ${name}`);
        hooks[name] = cb;
        return registration(name);
      },
    },
    tool: {
      hook: async (name, cb) => {
        hooks[`tool.${name}`] = cb;
        return registration(`tool.${name}`);
      },
    },
    event: {
      subscribe: (options) => {
        subscribed.push(options?.types ?? []);
        return {
          async *[Symbol.asyncIterator]() {
            while (true) {
              if (options?.signal?.aborted || ended) return;
              const next = queue.shift();
              if (next) {
                yield next;
                continue;
              }
              await new Promise<void>((r) => {
                wake = r;
                options?.signal?.addEventListener("abort", () => r(), { once: true });
              });
            }
          },
        };
      },
    },
  };
  return {
    ctx,
    hooks,
    disposed,
    emit: (event) => {
      queue.push(event);
      wake?.();
      wake = null;
    },
    end: () => {
      ended = true;
      wake?.();
    },
    infos,
    messages,
    subscribed,
    missing,
  };
}

async function setup(f: Fake, over: { tracked?: boolean } = {}): Promise<{ spool: Spool; cleanup: () => Promise<void> }> {
  const spool = new Spool(dir);
  const openTap = async (session: string, cwd: string) =>
    over.tracked === false
      ? null
      : new Tap({ config: { baseUrl: "https://api.test", token: "tok" }, repo: { ...REPO, root: cwd }, session, spool, checkpoints: new Checkpoints(dir), now: () => clock, fetch: fakeFetch(), presenceWaitMs: 20, websocket: fakeSocket });
  const cleanup = await createOpencodeV2(f.ctx, { openTap, injectWaitMs: 500, now: () => clock });
  return { spool, cleanup };
}

const captures = () => calls.filter((c) => c.url.includes("/v1/capture"));
const tick = () => new Promise<void>((r) => setTimeout(r, 5));

const assistant = (id: string, text: string, tools: Array<{ name: string; path: string }> = []): V2Message => ({
  id,
  type: "assistant",
  content: [...tools.map((t) => ({ type: "tool", name: t.name, state: { status: "completed", input: { path: t.path } } })), { type: "text", text }],
});

// One turn: prompt, model text, idle.
async function turn(f: Fake, i: number) {
  const user: V2Message = { id: `u${i}`, type: "user", text: `prompt ${i}` };
  f.messages.s1 = [...(f.messages.s1 ?? []), user];
  await f.hooks.prompt!({ sessionID: "s1", messageID: `u${i}`, prompt: { text: `prompt ${i}` } });
  clock += 1000;
  f.messages.s1.push(assistant(`a${i}`, `reply ${i}`));
  await f.hooks["experimental.idle"]!({ sessionID: "s1" });
}

beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), "mp-opencode2-"));
  sockets = [];
  calls = [];
  clock = 1_700_000_000_000;
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

describe("opencode V2 plugin", () => {
  it("registers the prompt, context, tool, compaction and idle hooks and injects recall into every model request", async () => {
    const f = fake();
    const { cleanup } = await setup(f);
    expect(Object.keys(f.hooks).sort()).toEqual(["compaction", "context", "experimental.idle", "prompt", "tool.execute.after"]);
    expect(f.subscribed).toEqual([["session.deleted"]]);
    await f.hooks.prompt!({ sessionID: "s1", messageID: "u1", prompt: { text: "add tests" } });
    const system: V2TextPart[] = [{ type: "text", text: "base" }];
    await f.hooks.context!({ sessionID: "s1", system });
    expect(system).toHaveLength(2);
    expect(system[1]!.text).toContain("# Meshpoint: github.com--acme--web @ master");
    expect(system[1]!.text).toContain("- sam (agent-2, just now)");
    expect(system[1]!.text).toContain("- d1 [decision] Use KV: edge speed");
    const again: V2TextPart[] = [];
    await f.hooks.context!({ sessionID: "s1", system: again });
    expect(again).toHaveLength(1);
    await cleanup();
    expect(f.disposed.sort()).toEqual(["compaction", "context", "experimental.idle", "prompt", "tool.execute.after"]);
  });

  it("spools the prompt, the reply read from the session history at idle, and the edited paths, then sends them once the spool is 60s old", async () => {
    const f = fake();
    const { spool } = await setup(f);
    f.messages.s1 = [{ id: "u1", type: "user", text: "add tests" }];
    await f.hooks.prompt!({ sessionID: "s1", messageID: "u1", prompt: { text: "add tests" } });
    const edit: V2ToolAfter = { tool: "edit", sessionID: "s1", input: { path: "/repo/tests/a.test.ts" }, status: "completed", result: { output: "Edited tests/a.test.ts", metadata: {} } };
    await f.hooks["tool.execute.after"]!(edit);
    expect(edit.result?.output).toBe("Edited tests/a.test.ts\n\nMeshpoint, tests/a.test.ts:\n- alice's codex edited this file just now on feature.");
    const read: V2ToolAfter = { tool: "read", sessionID: "s1", input: { path: "/repo/src/x.ts" }, status: "completed", result: { output: "contents" } };
    await f.hooks["tool.execute.after"]!(read);
    expect(read.result?.output).toBe("contents");
    f.messages.s1.push(assistant("a1", "Added.", [{ name: "write", path: "tests/b.test.ts" }]));
    await f.hooks["experimental.idle"]!({ sessionID: "s1" });
    expect(spool.read("s1").map((t) => [t.body, t.paths])).toEqual([
      ["[user] add tests", undefined],
      ["[assistant] Added.", ["tests/a.test.ts", "tests/b.test.ts"]],
    ]);
    expect(captures()).toHaveLength(0);

    clock += FLUSH_AFTER_MS;
    f.messages.s1.push({ id: "u2", type: "user", text: "thanks" });
    await f.hooks.prompt!({ sessionID: "s1", messageID: "u2", prompt: { text: "thanks" } });
    f.messages.s1.push(assistant("a2", "Welcome."));
    await f.hooks["experimental.idle"]!({ sessionID: "s1" });
    // The due spool went with the prompt; the reply that followed waits for the next send.
    expect(captures()[0]?.body.turns.map((t: { body: string }) => t.body)).toEqual(["[user] add tests", "[assistant] Added.", "[user] thanks"]);
    expect(spool.read("s1").map((t) => t.body)).toEqual(["[assistant] Welcome."]);
  });

  it("delivers a due nudge once, hidden in the system prompt of the next user turn", async () => {
    const f = fake();
    await setup(f);
    for (let i = 0; i < CHECKPOINT_TURNS - 1; i += 1) await turn(f, i);
    f.messages.s1!.push({ id: "ux", type: "user", text: "go on" });
    await f.hooks.prompt!({ sessionID: "s1", messageID: "ux", prompt: { text: "go on" } });
    const early: V2TextPart[] = [];
    await f.hooks.context!({ sessionID: "s1", system: early });
    expect(early).toHaveLength(1);
    f.messages.s1!.push(assistant("ax", "more"));
    await f.hooks["experimental.idle"]!({ sessionID: "s1" });

    await f.hooks.prompt!({ sessionID: "s1", messageID: "uy", prompt: { text: "and then" } });
    const system: V2TextPart[] = [];
    await f.hooks.context!({ sessionID: "s1", system });
    expect(system).toHaveLength(2);
    expect(system[1]!.text).toContain("meshpoint skill");
    const after: V2TextPart[] = [];
    await f.hooks.context!({ sessionID: "s1", system: after });
    expect(after).toHaveLength(1);
  });

  it("flushes before compaction and fetches recall again, and ends the tap when the session is deleted", async () => {
    const f = fake();
    const { spool } = await setup(f);
    await f.hooks.prompt!({ sessionID: "s1", messageID: "u1", prompt: { text: "hi" } });
    await f.hooks.compaction!({ sessionID: "s1" });
    expect(captures()).toHaveLength(1);
    await f.hooks.context!({ sessionID: "s1", system: [] });
    expect(calls.filter((c) => c.url.includes("/v1/recall"))).toHaveLength(2);

    await f.hooks.prompt!({ sessionID: "s1", messageID: "u2", prompt: { text: "bye" } });
    f.emit({ type: "session.deleted", data: { sessionID: "s1" } });
    await tick();
    expect(captures()).toHaveLength(2);
    expect(spool.read("s1")).toHaveLength(0);
    expect(sockets[0]!.closed).toBe(true);
  });

  it("shows a teammate's message on the next tool result, else in the next request's system prompt", async () => {
    const f = fake();
    await setup(f);
    await f.hooks.prompt!({ sessionID: "s1", messageID: "u1", prompt: { text: "hi" } });
    await f.hooks.context!({ sessionID: "s1", system: [] });
    expect(sockets).toHaveLength(1);
    pushMessage("stop, I am on the token refresh");
    const read: V2ToolAfter = { tool: "read", sessionID: "s1", input: { filePath: "/repo/src/a.ts" }, status: "completed", result: { content: [{ type: "text", text: "file contents" }] } };
    await f.hooks["tool.execute.after"]!(read);
    const parts = read.result?.content as Array<{ type: string; text?: string }>;
    expect(parts).toHaveLength(2);
    expect(parts[1]!.text).toContain('Meshpoint message 3f9c1a2b from @bob (sent just now from acme/web @ master): "stop, I am on the token refresh"');
    pushMessage("and this");
    const system: V2TextPart[] = [];
    await f.hooks.context!({ sessionID: "s1", system });
    expect(system.at(-1)!.text).toContain('"and this"');
  });

  it("falls back to the execution events when the idle hook is missing", async () => {
    const f = fake();
    f.missing.add("experimental.idle");
    const { spool } = await setup(f);
    expect(f.hooks["experimental.idle"]).toBeUndefined();
    expect(f.subscribed).toEqual([["session.deleted", "session.execution.succeeded", "session.execution.failed", "session.execution.interrupted"]]);
    f.messages.s1 = [{ id: "u1", type: "user", text: "hi" }];
    await f.hooks.prompt!({ sessionID: "s1", messageID: "u1", prompt: { text: "hi" } });
    f.messages.s1.push(assistant("a1", "Hello."));
    f.emit({ type: "session.execution.succeeded", data: { sessionID: "s1" } });
    await tick();
    expect(spool.read("s1").map((t) => t.body)).toEqual(["[user] hi", "[assistant] Hello."]);
  });

  it("ignores subagent sessions and does nothing without a tap", async () => {
    const f = fake();
    const { spool } = await setup(f);
    await f.hooks.prompt!({ sessionID: "child", messageID: "c1", prompt: { text: "sub task" } });
    f.messages.child = [{ id: "c1", type: "user", text: "sub task" }, assistant("ca", "done")];
    await f.hooks["experimental.idle"]!({ sessionID: "child" });
    const system: V2TextPart[] = [];
    await f.hooks.context!({ sessionID: "child", system });
    expect(system).toEqual([]);
    expect(spool.read("child")).toHaveLength(0);

    calls = [];
    const g = fake();
    await setup(g, { tracked: false });
    await g.hooks.prompt!({ sessionID: "s1", messageID: "u1", prompt: { text: "hi" } });
    await g.hooks.context!({ sessionID: "s1", system: [] });
    await g.hooks["experimental.idle"]!({ sessionID: "s1" });
    expect(calls).toHaveLength(0);
  });

  it("reads the last reply and appends notices to any result shape", () => {
    const history: V2Message[] = [
      { id: "u1", type: "user", text: "one" },
      assistant("a1", "first"),
      { id: "u2", type: "user", text: "two" },
      { id: "a2", type: "assistant", content: [{ type: "reasoning", text: "hmm" }, { type: "text", text: "second " }, { type: "text", text: "part" }] },
    ];
    expect(lastReply(history, "u2")).toEqual({ text: "second\n\npart", paths: [] });
    expect(lastReply(history, "")).toEqual({ text: "second\n\npart", paths: [] });
    expect(lastReply(history, "u1").text).toBe("first\n\nsecond\n\npart");
    expect(withNotice({ output: "a" }, "n")).toEqual({ output: "a\n\nn" });
    expect(withNotice({ content: "a" }, "n")).toEqual({ content: "a\n\nn" });
    expect(withNotice({ content: [{ type: "file", text: "x" }] }, "n")).toEqual({ content: [{ type: "file", text: "x" }, { type: "text", text: "n" }] });
    expect(withNotice(undefined, "n")).toEqual({ output: "n" });
  });
});
