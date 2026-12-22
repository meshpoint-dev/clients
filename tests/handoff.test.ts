import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { Handoff, Message } from "@meshpoint/sdk";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { runClaudeCodeTap, type TapDeps } from "../src/claude-code/tap.js";
import { Checkpoints } from "../src/checkpoints.js";
import type { RepoContext } from "../src/config.js";
import { b64url, decryptBundle, encryptBundle, executeHandoff, Handoffs, packBundle, renderFrozen, renderHandoff, renderNow, renderPacket, SECRET_FILE_RE, takeHandoff, type Manifest } from "../src/handoff.js";
import { renderMessages } from "../src/inbox.js";
import { Spool } from "../src/spool.js";

const NOW = 1_700_000_000_000;
let dir: string;

function g(args: string[], cwd: string): string {
  return execFileSync("git", args, { cwd, env: { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@example.com", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@example.com", GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_SYSTEM: "/dev/null" }, stdio: ["ignore", "pipe", "ignore"] }).toString().trim();
}

// A bare origin with one commit on master, and a clone of it.
function origin(): { bare: string; clone: (name: string) => string } {
  const bare = path.join(dir, "origin.git");
  g(["init", "--bare", "-b", "master", bare], dir);
  const seed = path.join(dir, "seed");
  g(["clone", "-q", bare, seed], dir);
  writeFileSync(path.join(seed, "README.md"), "hello\n");
  writeFileSync(path.join(seed, ".gitignore"), "node_modules/\n");
  g(["add", "."], seed);
  g(["commit", "-q", "-m", "seed"], seed);
  g(["push", "-q", "origin", "master"], seed);
  return {
    bare,
    clone: (name: string) => {
      const to = path.join(dir, name);
      g(["clone", "-q", bare, to], dir);
      return to;
    },
  };
}

const repoOf = (root: string): RepoContext => ({ project: "github.com--acme--web", branch: g(["rev-parse", "--abbrev-ref", "HEAD"], root), root });

function handoff(over: Partial<Handoff> = {}): Handoff {
  return {
    id: "h-1",
    from: "u1",
    from_handle: "alice",
    from_agent: "claude-code",
    from_session: "s-alice",
    from_machine: "m5",
    to: "u2",
    to_handle: "bob",
    to_machine: "",
    project: "github.com--acme--web",
    branch: "feat",
    harness: "claude-code",
    summary: { title: "token refresh half done", commits: 1, files: 1, untracked: 1, head: "abc", base: "def", transcript: true },
    size: 10,
    state: "offered",
    created_at: NOW - 60_000,
    offered_at: NOW - 60_000,
    taken_at: null,
    taken_agent: null,
    taken_session: null,
    taken_machine: null,
    continued_at: null,
    downloaded_at: null,
    message_id: "m-1",
    ...over,
  };
}

beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), "mp-handoff-"));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

describe("handoff records", () => {
  it("remembers the live session per checkout for six hours, arms, freezes, thaws, and hands a packet over once", () => {
    const h = new Handoffs(dir);
    h.seen("/repo", { session: "s1", harness: "claude-code", transcript: "/t.jsonl", pane: "block:1" }, NOW);
    expect(h.session("/repo", NOW + 1000)).toMatchObject({ session: "s1", harness: "claude-code", transcript: "/t.jsonl", pane: "block:1" });
    expect(h.session("/repo", NOW + 7 * 3_600_000)).toBeNull();
    expect(h.armed("s1")).toBeNull();
    h.arm({ to: "@bob", title: "t", withUntracked: false, root: "/repo", session: "s1", harness: "claude-code", at: NOW });
    expect(h.armed("s1")?.to).toBe("@bob");
    expect(h.current("/repo", NOW)).toMatchObject({ session: "s1", frozen: null, armed: { to: "@bob" } });
    h.disarm("s1");
    expect(h.armed("s1")).toBeNull();
    h.freeze("s1", { id: "h-1", to: "@bob", root: "/repo", at: NOW });
    expect(h.frozen("s1")?.id).toBe("h-1");
    h.thaw("s1");
    expect(h.frozen("s1")).toBeNull();
    h.writePacket("/wt", "# packet");
    expect(h.takePacket("/wt")).toBe("# packet");
    expect(h.takePacket("/wt")).toBeNull();
  });

  it("never lets a secret-shaped file travel", () => {
    for (const f of [".env", ".env.local", "config/.env.production", "certs/server.pem", "id_rsa", "deploy/id_ed25519.pub", ".npmrc", "aws-credentials.json", "secrets.yaml", "api.token"]) expect(SECRET_FILE_RE.test(f), f).toBe(true);
    for (const f of ["src/env.ts", "README.md", "tokenizer.ts", "docs/environment.md"]) expect(SECRET_FILE_RE.test(f), f).toBe(false);
  });
});

describe("bundle", () => {
  it("packs the transcript, the commits not on origin, the tracked diff and asked-for untracked files, leaving secrets behind", () => {
    const o = origin();
    const alice = o.clone("alice");
    g(["checkout", "-q", "-b", "feat"], alice);
    writeFileSync(path.join(alice, "src.ts"), "export const a = 1;\n");
    g(["add", "src.ts"], alice);
    g(["commit", "-q", "-m", "add src"], alice);
    writeFileSync(path.join(alice, "README.md"), "hello\nmore\n");
    writeFileSync(path.join(alice, "notes.txt"), "scratch\n");
    writeFileSync(path.join(alice, ".env"), "SECRET=1\n");
    mkdirSync(path.join(alice, "node_modules"), { recursive: true });
    writeFileSync(path.join(alice, "node_modules", "x.js"), "ignored\n");
    const transcript = path.join(dir, "t.jsonl");
    writeFileSync(transcript, `${JSON.stringify({ type: "user", cwd: alice, sessionId: "s-alice", message: { content: "add src" } })}\n${JSON.stringify({ type: "assistant", cwd: alice, message: { content: [{ type: "text", text: "Added src.ts." }] } })}\n`);

    const packed = packBundle({ repo: repoOf(alice), harness: "claude-code", session: "s-alice", transcript, title: "src started", withUntracked: true, machine: "m5", workDir: path.join(dir, "work"), now: NOW });
    expect(packed.manifest).toMatchObject({ version: 1, harness: "claude-code", session: "s-alice", branch: "feat", commits: 1, files: 1, untracked: ["notes.txt"], skipped: [".env"], transcript: "t.jsonl", title: "src started", machine: "m5" });
    expect(packed.manifest.head).toBe(g(["rev-parse", "HEAD"], alice));
    expect(packed.manifest.base).toBe(g(["rev-parse", "origin/master"], alice));
    expect(packed.summary).toEqual({ title: "src started", commits: 1, files: 1, untracked: 1, head: packed.manifest.head.slice(0, 12), base: packed.manifest.base.slice(0, 12), transcript: true });
    const listing = execFileSync("tar", ["-tzf", packed.file]).toString();
    expect(listing).toContain("./manifest.json");
    expect(listing).toContain("./commits.bundle");
    expect(listing).toContain("./tracked.diff");
    expect(listing).toContain("./transcript.jsonl");
    expect(listing).toContain("./untracked/notes.txt");
    expect(listing).not.toContain(".env");
    expect(listing).not.toContain("node_modules");

    // Without --with-untracked the names are still reported, nothing travels.
    const lean = packBundle({ repo: repoOf(alice), harness: "claude-code", session: "s-alice", title: "", withUntracked: false, machine: "m5", workDir: path.join(dir, "work2"), now: NOW });
    expect(lean.manifest.untracked).toEqual([]);
    expect(lean.manifest.skipped).toEqual([".env"]);
    expect(lean.summary.transcript).toBe(false);
  });

  it("seals with AES-256-GCM and refuses a tampered bundle", () => {
    const key = new Uint8Array(32).fill(7);
    const plain = new TextEncoder().encode("bundle bytes");
    const sealed = encryptBundle(plain, key);
    expect(sealed.length).toBe(plain.length + 28);
    expect(new TextDecoder().decode(decryptBundle(sealed, key))).toBe("bundle bytes");
    const tampered = new Uint8Array(sealed);
    tampered[15] = (tampered[15] ?? 0) ^ 1;
    expect(() => decryptBundle(tampered, key)).toThrow();
    expect(b64url(new Uint8Array([251, 255]))).toBe("-_8");
  });
});

describe("handoff end to end", () => {
  it("executes an armed handoff (pack, seal, announce, upload, freeze) and the taker lands it in a worktree with the transcript installed", async () => {
    const o = origin();
    const alice = o.clone("alice");
    g(["checkout", "-q", "-b", "feat"], alice);
    writeFileSync(path.join(alice, "src.ts"), "export const a = 1;\n");
    g(["add", "src.ts"], alice);
    g(["commit", "-q", "-m", "add src"], alice);
    writeFileSync(path.join(alice, "README.md"), "hello\nmore\n");
    writeFileSync(path.join(alice, "notes.txt"), "scratch\n");
    const transcript = path.join(dir, "s-alice.jsonl");
    writeFileSync(transcript, `${JSON.stringify({ type: "user", cwd: alice, gitBranch: "feat", sessionId: "s-alice", message: { content: "add src" } })}\n${JSON.stringify({ type: "assistant", cwd: alice, message: { content: [{ type: "text", text: "Added src.ts." }] } })}\n`);

    // The platform, faked: create, upload, read, take, download.
    const store: { sealed?: Uint8Array; key?: string; handoff?: Handoff } = {};
    const fetchImpl = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      const method = init?.method ?? "GET";
      if (url.endsWith("/v1/handoffs") && method === "POST") {
        const body = JSON.parse(init!.body as string) as { to: string; key: string; summary: Handoff["summary"]; size: number; project: string; branch: string };
        store.key = body.key;
        store.handoff = handoff({ to_handle: "bob", summary: body.summary, size: body.size, project: body.project, branch: body.branch, state: "pending" });
        expect(body.to).toBe("@bob");
        return Response.json({ id: "h-1", upload: "/v1/handoffs/h-1/bundle", to: { user: "u2", handle: "bob", machine: "" } }, { status: 201 });
      }
      if (url.endsWith("/v1/handoffs/h-1/bundle") && method === "PUT") {
        store.sealed = new Uint8Array(init!.body as Uint8Array);
        store.handoff = { ...store.handoff!, state: "offered" };
        return Response.json({ handoff: store.handoff });
      }
      if (url.endsWith("/v1/handoffs/h-1") && method === "GET") return Response.json({ handoff: store.handoff });
      if (url.endsWith("/v1/handoffs/h-1/take")) {
        store.handoff = { ...store.handoff!, state: "taken", taken_at: NOW, taken_agent: "claude-code" };
        return Response.json({ handoff: store.handoff, key: store.key, bundle: "/v1/handoffs/h-1/bundle", claims_moved: 0 });
      }
      if (url.endsWith("/v1/handoffs/h-1/bundle") && method === "GET") return new Response(store.sealed!, { status: 200 });
      return Response.json({ error: `unexpected ${method} ${url}` }, { status: 500 });
    });

    const senderState = new Handoffs(path.join(dir, "state-alice"));
    const arm = { to: "@bob", title: "src started", withUntracked: true, root: alice, session: "s-alice", harness: "claude-code", transcript, at: NOW };
    senderState.arm(arm);
    const sent = await executeHandoff(arm, { config: { baseUrl: "https://api.test", token: "tok" }, machine: "m5", handoffs: senderState, workDir: path.join(dir, "work-alice"), fetch: fetchImpl as unknown as typeof fetch, now: () => NOW, repoContext: repoOf });
    expect(sent.state).toBe("offered");
    expect(senderState.armed("s-alice")).toBeNull();
    expect(senderState.frozen("s-alice")).toMatchObject({ id: "h-1", to: "@bob", root: alice });
    expect(existsSync(path.join(dir, "work-alice"))).toBe(false);
    expect(store.sealed!.length).toBeGreaterThan(100);

    // Bob's clone sits on master with nothing of alice's; he takes it.
    const bob = o.clone("bob");
    const home = path.join(dir, "home-bob");
    const takerState = new Handoffs(path.join(dir, "state-bob"));
    const rexCalls: string[][] = [];
    const rexRun = (args: string[]) => {
      rexCalls.push(args);
      if (args[0] === "--version") return "rex 1.0.1";
      if (args.join(" ") === "api call session.list") return JSON.stringify({ sessions: [] });
      if (args[0] === "new") return JSON.stringify({ session_id: "s-new" });
      return null;
    };
    const taken = await takeHandoff("h-1", { config: { baseUrl: "https://api.test", token: "tok" }, machine: "laptop", handoffs: takerState, workDir: path.join(dir, "work-bob"), fetch: fetchImpl as unknown as typeof fetch, now: () => NOW, repoContext: repoOf, cwd: bob, home, env: {}, rexRun }, { yes: true, as: "claude-code" });
    expect(taken.worktree).toBe(path.join(dir, "bob--feat"));
    expect(taken.branch).toBe("feat");
    expect(g(["rev-parse", "HEAD"], taken.worktree)).toBe(g(["rev-parse", "HEAD"], alice));
    expect(g(["rev-parse", "--abbrev-ref", "HEAD"], taken.worktree)).toBe("feat");
    expect(readFileSync(path.join(taken.worktree, "README.md"), "utf8")).toBe("hello\nmore\n");
    expect(readFileSync(path.join(taken.worktree, "notes.txt"), "utf8")).toBe("scratch\n");
    expect(taken.applied).toEqual({ commits: 1, diff: true, untracked: 1 });
    expect(taken.resume).toEqual(["claude", "--resume", "s-alice"]);
    // The transcript sits in bob's Claude Code store under the worktree, with the working directory rewritten.
    const projectDir = path.join(home, ".claude", "projects", taken.worktree.replace(/[^A-Za-z0-9]/g, "-"));
    expect(readdirSync(projectDir)).toEqual(["s-alice.jsonl"]);
    const lines = readFileSync(path.join(projectDir, "s-alice.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l) as { cwd: string });
    expect(lines.every((l) => l.cwd === taken.worktree)).toBe(true);
    expect(taken.landing).toEqual({ session: "s-new", created: "session", id: "s-new" });
    expect(rexCalls.at(-1)!.slice(0, 4)).toEqual(["new", "bob", "--window", "@alice → feat"]);
    expect(taken.warnings).toEqual([]);
    expect(existsSync(path.join(dir, "work-bob"))).toBe(false);

    // A second take on the same offer is refused by the state, before anything touches the clone.
    await expect(takeHandoff("h-1", { config: { baseUrl: "https://api.test", token: "tok" }, machine: "laptop", handoffs: takerState, workDir: path.join(dir, "work-bob2"), fetch: fetchImpl as unknown as typeof fetch, repoContext: repoOf, cwd: bob }, { yes: true })).rejects.toThrow(/taken/);
  });

  it("lands in a context packet when the harness differs, and the next session start reads it once", async () => {
    const o = origin();
    const alice = o.clone("alice");
    writeFileSync(path.join(alice, "README.md"), "hello\nchanged\n");
    const transcript = path.join(dir, "t.jsonl");
    writeFileSync(transcript, `${JSON.stringify({ type: "user", message: { content: "fix the readme" } })}\n${JSON.stringify({ type: "assistant", message: { content: [{ type: "text", text: "Changed it." }] } })}\n`);
    const packed = packBundle({ repo: repoOf(alice), harness: "claude-code", session: "s-a", transcript, title: "readme", withUntracked: false, machine: "m5", workDir: path.join(dir, "w"), now: NOW });
    const key = new Uint8Array(32).fill(3);
    const sealed = encryptBundle(packed.bytes, key);
    const offer = handoff({ branch: "master", summary: packed.summary, from_session: "s-a" });
    const fetchImpl = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      if (url.endsWith("/take")) return Response.json({ handoff: { ...offer, state: "taken" }, key: b64url(key), bundle: "/v1/handoffs/h-1/bundle", claims_moved: 0 });
      if (url.endsWith("/bundle")) return new Response(sealed, { status: 200 });
      return Response.json({ handoff: offer });
    });
    const bob = o.clone("bob");
    const state = new Handoffs(path.join(dir, "state"));
    const taken = await takeHandoff("h-1", { config: { baseUrl: "https://api.test", token: "tok" }, machine: "laptop", handoffs: state, workDir: path.join(dir, "wb"), fetch: fetchImpl as unknown as typeof fetch, now: () => NOW, repoContext: repoOf, cwd: bob, env: {}, home: path.join(dir, "home") }, { yes: true, as: "cursor", noRex: true, dir: path.join(dir, "landing") });
    expect(taken.resume).toBeNull();
    // master is checked out in bob's clone itself, so the worktree takes a sibling branch.
    expect(taken.branch).toBe("master-handoff");
    expect(taken.warnings.some((w) => w.includes("checked out elsewhere"))).toBe(true);
    expect(taken.packet).toBe(path.join(dir, "state", "handoffs", "packets", `${path.join(dir, "landing").replace(/[^A-Za-z0-9._-]/g, "_")}.md`));
    expect(taken.warnings.some((w) => w.includes("cursor resumes from a context packet"))).toBe(true);
    const packet = state.takePacket(path.join(dir, "landing"));
    expect(packet).toContain("# Handed over from @alice: acme/web @ master");
    expect(packet).toContain("Where it stands: readme");
    expect(packet).toContain("- assistant: Changed it.");
    expect(packet).toContain("- user: fix the readme");
    expect(packet!.indexOf("- assistant:")).toBeLessThan(packet!.indexOf("- user:"));
    expect(state.takePacket(path.join(dir, "landing"))).toBeNull();
    expect(readFileSync(path.join(dir, "landing", "README.md"), "utf8")).toBe("hello\nchanged\n");
  });

  it("refuses to take outside a clone of the project, and before the offer is open", async () => {
    const fetchImpl = vi.fn(async () => Response.json({ handoff: handoff() }));
    const state = new Handoffs(path.join(dir, "state"));
    await expect(takeHandoff("h-1", { config: { baseUrl: "https://api.test", token: "tok" }, machine: "l", handoffs: state, workDir: path.join(dir, "w"), fetch: fetchImpl as unknown as typeof fetch, repoContext: () => null, cwd: dir }, { yes: true })).rejects.toThrow(/git clone https:\/\/github.com\/acme\/web.git/);
    await expect(takeHandoff("h-1", { config: { baseUrl: "https://api.test", token: "tok" }, machine: "l", handoffs: state, workDir: path.join(dir, "w"), fetch: fetchImpl as unknown as typeof fetch, repoContext: () => ({ project: "github.com--acme--web", branch: "master", root: dir }), cwd: dir }, {})).rejects.toThrow(/--yes/);
  });
});

describe("hooks", () => {
  function deps(state: Handoffs, over: Partial<TapDeps> = {}): TapDeps & { spawned: string[] } {
    const spawned: string[] = [];
    const fetchImpl = vi.fn(async (input: string | URL | Request) => {
      const url = String(input);
      if (url.includes("/v1/handoffs/h-1")) return Response.json({ handoff: handoff({ state: "taken", taken_at: NOW - 180_000, taken_agent: "pi", taken_machine: "laptop" }) });
      if (url.includes("/v1/handoffs/h-gone")) return Response.json({ handoff: handoff({ id: "h-gone", state: "expired" }) });
      if (url.includes("/v1/inbox")) return Response.json({ messages: [], more: 0 });
      return Response.json({ accepted: 1 }, { status: 202 });
    });
    return {
      spawned,
      config: { baseUrl: "https://api.test", token: "tok" },
      repo: () => ({ project: "github.com--acme--web", branch: "feat", root: "/repo" }),
      readTranscript: () => "",
      spool: new Spool(path.join(dir, "spool")),
      checkpoints: new Checkpoints(path.join(dir, "ck")),
      now: () => NOW,
      fetch: fetchImpl as unknown as typeof fetch,
      presenceWaitMs: 20,
      handoffs: state,
      spawnHandoff: (session: string) => spawned.push(session),
      harness: "claude-code",
      machine: "m5",
      pane: "block:7",
      ...over,
    };
  }
  const payload = (hook_event_name: string, extra: Record<string, unknown> = {}) => ({ hook_event_name, session_id: "s1", transcript_path: "/tmp/t.jsonl", cwd: "/repo", ...extra });

  it("records the live session, refuses prompts while frozen, thaws when the offer is over, and starts the executor at turn end when armed", async () => {
    const state = new Handoffs(path.join(dir, "state"));
    const d = deps(state);
    await runClaudeCodeTap(payload("PostToolUse", { tool_name: "Read" }), d);
    expect(state.session("/repo", NOW)).toMatchObject({ session: "s1", harness: "claude-code", transcript: "/tmp/t.jsonl", pane: "block:7" });

    state.freeze("s1", { id: "h-1", to: "@bob", root: "/repo", at: NOW - 200_000 });
    const blocked = JSON.parse(await runClaudeCodeTap(payload("UserPromptSubmit", { prompt: "go on" }), d)) as { decision: string; reason: string };
    expect(blocked.decision).toBe("block");
    expect(blocked.reason).toContain("handed to @bob (taken 3m ago by pi on laptop)");
    expect(blocked.reason).toContain("`meshpoint continue`");
    state.thaw("s1");
    state.freeze("s1", { id: "h-gone", to: "@bob", root: "/repo", at: NOW - 200_000 });
    expect(await runClaudeCodeTap(payload("UserPromptSubmit", { prompt: "go on" }), d)).toBe("{}");
    expect(state.frozen("s1")).toBeNull();

    await runClaudeCodeTap(payload("Stop"), d);
    expect(d.spawned).toEqual([]);
    state.arm({ to: "@bob", title: "", withUntracked: false, root: "/repo", session: "s1", harness: "claude-code", at: NOW });
    await runClaudeCodeTap(payload("Stop"), d);
    expect(d.spawned).toEqual(["s1"]);
  });

  it("sends the machine, harness, state and pane with the inbox call and shows a handoff offer on the terminal", async () => {
    const state = new Handoffs(path.join(dir, "state"));
    const seen: string[] = [];
    const notified: string[] = [];
    const offer: Message = { id: "a666a280-0000-4000-8000-000000000002", from: "u1", from_handle: "alice", from_agent: "claude-code", by_agent: false, to: "u2", to_handle: "bob", project: "github.com--acme--web", branch: "feat", text: "hands you the claude-code session on feat (1 commit not on origin, 1 file changed): src started. Take it with: meshpoint take h-1", sent_at: NOW - 60_000, delivered_at: NOW, delivered_to: "claude-code", read_at: null, todo_id: null, handoff: "h-1", target_machine: null };
    const d = deps(state, {
      fetch: vi.fn(async (input: string | URL | Request) => {
        const url = String(input);
        seen.push(url);
        if (url.includes("/v1/inbox")) return Response.json({ messages: [offer], more: 0 });
        return Response.json({ accepted: 1 }, { status: 202 });
      }) as unknown as typeof fetch,
      notify: (msg: string) => notified.push(msg),
    });
    const out = JSON.parse(await runClaudeCodeTap(payload("UserPromptSubmit", { prompt: "hi" }), d)) as { hookSpecificOutput: { additionalContext: string } };
    const inbox = seen.find((u) => u.includes("/v1/inbox"))!;
    expect(inbox).toContain("machine=m5");
    expect(inbox).toContain("harness=claude-code");
    expect(inbox).toContain("pane=block%3A7");
    expect(inbox).toContain("state=working");
    expect(out.hookSpecificOutput.additionalContext).toContain('Meshpoint handoff a666a280 from @alice (sent 1m ago from acme/web @ feat): "hands you the claude-code session');
    expect(out.hookSpecificOutput.additionalContext).toContain("Your user decides. Tell them in one line who offers what and show the `meshpoint take` command from the text; do not run it yourself.");
    expect(notified).toEqual(["@alice hands you a session: meshpoint take h-1"]);
    expect(renderMessages([offer], 0, NOW)).not.toContain("A message is what a teammate said");
  });
});

describe("rendering", () => {
  it("describes a handoff, the frozen reason and the fleet", () => {
    expect(renderHandoff(handoff(), NOW)).toBe("handoff h-1: @alice → @bob, acme/web @ feat (claude-code; 1 commit, 1 file changed, 1 untracked): token refresh half done. offered 1m ago, not yet taken.");
    expect(renderHandoff(handoff({ state: "taken", taken_at: NOW - 3_600_000, taken_agent: "pi", taken_machine: "laptop", to_machine: "laptop", continued_at: NOW }), NOW)).toContain("@bob/laptop");
    expect(renderHandoff(handoff({ state: "taken", taken_at: NOW - 3_600_000, taken_agent: "pi", taken_machine: "laptop", continued_at: NOW }), NOW)).toContain("taken 1h ago by pi on laptop; sender continued in a fork.");
    expect(renderFrozen({ id: "h-1", to: "@bob", root: "/r", at: NOW - 120_000 }, null, NOW)).toContain("(the platform could not be reached)");
    expect(renderFrozen({ id: "h-1", to: "@bob", root: "/r", at: NOW - 120_000 }, handoff(), NOW)).toContain("`meshpoint keep` takes the offer back");
    const fleet = {
      now: NOW,
      members: [
        { user: "u1", handle: "alice", name: "Alice", sessions: [{ session: "s1", agent: "cli-m5", project: "github.com--acme--web", branch: "feat", at: NOW - 120_000, machine: "m5", harness: "pi", state: "working", pane: "block:42" }], machines: [{ label: "m5", agent: "cli-m5", last_seen: NOW - 120_000 }] },
        { user: "u2", handle: "bob", name: null, sessions: [], machines: [] },
      ],
      offers: [handoff()],
      claims: [{ item_id: "t1", title: "finish refresh", kind: "todo" as const, user: "u1", agent: "pi", session: "s1", branch: "feat", started_at: NOW - 600_000, renewed_at: NOW, paths: [], project: "github.com--acme--web" }],
    };
    const text = renderNow(fleet, NOW);
    expect(text).toContain("Waiting\n  handoff h-1: @alice → @bob");
    expect(text).toContain("Live\n  @alice  m5  pi  acme/web @ feat  working (2m ago)  pane block:42");
    expect(text).toContain("Machines\n  @alice  m5 (seen 2m ago)");
    expect(text).toContain('Claims\n  @alice holds "finish refresh" (todo) on acme/web @ feat, since 10m ago');
    const manifest: Manifest = { version: 1, harness: "claude-code", session: "s", project: "github.com--acme--web", branch: "feat", head: "a", base: "b", commits: 2, files: 3, untracked: ["n.txt"], skipped: [".env"], transcript: "t.jsonl", title: "t", root: "/r", machine: "m5", created_at: NOW };
    const packet = renderPacket(handoff(), manifest, [{ role: "user", text: "x", paths: [], at: 0 }], "/wt");
    expect(packet).toContain("Left behind by name (secrets never travel): .env.");
    expect(packet).toContain("2 commits not on origin and 3 changed files, plus 1 untracked file");
  });
});
