import type { Detail, Verdict } from "../src/verify.js";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { runClaudeCodeTap, type TapDeps } from "../src/claude-code/tap.js";
import { CHECKPOINT_TURNS, Checkpoints } from "../src/checkpoints.js";
import { PRECEDENCE_LINE, SessionCache } from "../src/context.js";
import { FLUSH_AFTER_MS, Spool } from "../src/spool.js";
import type { InboxSocket, LocalChecks } from "../src/tap.js";
import { Touched } from "../src/touched.js";
import { Health } from "../src/health.js";

type Call = { method: string; url: string; body: any };

let dir: string;
let calls: Call[];
let clock: number;
let failCapture: boolean;

const stamp = (offsetMs: number) => new Date(clock + offsetMs).toISOString();
// The last sentence of every nudge at the default verbosity.
const QUIET = " Say nothing about the checkpoint in your reply.";
const replies = (n: number) =>
  Array.from({ length: n }, (_, i) =>
    [
      JSON.stringify({ type: "user", timestamp: stamp((i - n) * 1000), message: { content: `prompt ${i}` } }),
      JSON.stringify({ type: "assistant", timestamp: stamp((i - n) * 1000 + 500), message: { content: [{ type: "text", text: `reply ${i}` }] } }),
    ].join("\n"),
  ).join("\n");

function deps(over: Partial<TapDeps> = {}): TapDeps {
  const fetchImpl = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    const body = init?.body ? JSON.parse(init.body as string) : undefined;
    calls.push({ method: init?.method ?? "GET", url, body });
    if (url.includes("/v1/recall")) {
      return Response.json({
        project: "p",
        branch: "master",
        checkpoint: { body: "we were refactoring auth", created_at: clock - 120_000 },
        items: [{ id: "d1", kind: "decision", title: "Use KV", body: "edge speed", branch: "master", created_at: 1, confirmations: 0, retracted: 0, provenance: "", refs: [], paths: [] }],
        generated_at: clock,
        source: "kv",
      });
    }
    if (url.includes("/v1/presence")) {
      return Response.json({ presence: [{ agent: "agent-2", user: "sam", branch: "master", paths: ["src/x.ts"], updated_at: clock - 30_000 }] });
    }
    if (url.includes("/v1/inbox")) return Response.json({ messages: [], more: 0 });
    if (url.includes("/v1/capture") && failCapture) return Response.json({ error: "down" }, { status: 503 });
    return Response.json({ accepted: 1 }, { status: 202 });
  });
  return {
    config: { baseUrl: "https://api.test", token: "tok" },
    repo: () => ({ project: "github.com--acme--web", branch: "master", root: "/repo" }),
    readTranscript: () =>
      [
        JSON.stringify({ type: "user", message: { content: "add tests" } }),
        JSON.stringify({ type: "assistant", message: { content: [{ type: "text", text: "Added." }, { type: "tool_use", input: { file_path: "/repo/tests/a.test.ts" } }] } }),
      ].join("\n"),
    spool: new Spool(dir),
    checkpoints: new Checkpoints(dir),
    now: () => clock,
    fetch: fetchImpl as unknown as typeof fetch,
    presenceWaitMs: 50,
    ...over,
  };
}

beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), "mp-spool-"));
  calls = [];
  clock = 1_700_000_000_000;
  failCapture = false;
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const payload = (hook_event_name: string, extra: Record<string, unknown> = {}) => ({
  hook_event_name,
  session_id: "s1",
  transcript_path: "/tmp/t.jsonl",
  cwd: "/repo",
  ...extra,
});

describe("claude code tap", () => {
  it("refreshes once after a 401 and retries the inject and the flush", async () => {
    const seen: Array<{ url: string; token: string | undefined }> = [];
    const gated = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const token = (init?.headers as Record<string, string> | undefined)?.authorization?.replace("Bearer ", "");
      seen.push({ url: String(input), token });
      if (token !== "tok2") return Response.json({ error: "unauthorized" }, { status: 401 });
      if (String(input).includes("/v1/recall")) return Response.json({ project: "p", branch: "master", checkpoint: null, items: [], generated_at: clock, source: "kv" });
      if (String(input).includes("/v1/presence")) return Response.json({ presence: [{ agent: "a2", user: "sam", branch: "master", paths: [], updated_at: clock }] });
      return Response.json({ accepted: 1 }, { status: 202 });
    });
    const refresh = vi.fn(async () => ({ baseUrl: "https://api.test", token: "tok2" }));
    const d = deps({ fetch: gated as unknown as typeof fetch, refresh });
    const start = await runClaudeCodeTap(payload("SessionStart"), d);
    expect(start).toContain("sam");
    expect(refresh).toHaveBeenCalledTimes(1);
    expect(seen.filter((c) => c.url.includes("/v1/recall")).map((c) => c.token)).toEqual(["tok", "tok2"]);

    // A fresh tap (new process) still holds the old token: the flush path refreshes too.
    const d2 = deps({ fetch: gated as unknown as typeof fetch, refresh });
    await runClaudeCodeTap(payload("UserPromptSubmit", { prompt: "hi" }), d2);
    clock += FLUSH_AFTER_MS + 1;
    await runClaudeCodeTap(payload("SessionEnd"), d2);
    const captures = seen.filter((c) => c.url.includes("/v1/capture")).map((c) => c.token);
    expect(captures).toEqual(["tok", "tok2"]);
    expect(new Spool(dir).take("s1").turns).toHaveLength(0);

    // No refresh available: the hook still degrades to the empty answer.
    const d3 = deps({ fetch: gated as unknown as typeof fetch });
    expect(await runClaudeCodeTap(payload("SessionStart"), d3)).toBe("{}");
  });

  it("adds the session's own files, commands and corrections after a compaction, and only then", async () => {
    const transcript = [
      JSON.stringify({ type: "user", message: { content: "add tests" }, timestamp: "2024-01-01T00:00:00Z" }),
      JSON.stringify({ type: "assistant", message: { content: [{ type: "text", text: "Running." }, { type: "tool_use", name: "Bash", input: { command: "npm test" } }, { type: "tool_use", input: { file_path: "/repo/src/a.ts" } }] }, timestamp: "2024-01-01T00:01:00Z" }),
      JSON.stringify({ type: "user", message: { content: "no, use vitest run, not npm test" }, timestamp: "2024-01-01T00:02:00Z" }),
      JSON.stringify({ type: "assistant", message: { content: [{ type: "tool_use", name: "Bash", input: { command: "npx vitest run" } }, { type: "tool_use", name: "Bash", input: { command: "git status" } }, { type: "tool_use", name: "Bash", input: { command: "git status" } }, { type: "tool_use", input: { file_path: "/repo/src/b.ts" } }, { type: "tool_use", input: { file_path: "/repo/src/a.ts" } }, { type: "tool_use", input: { file_path: "/elsewhere/c.ts" } }] }, timestamp: "2024-01-01T00:03:00Z" }),
    ].join("\n");
    const d = deps({ readTranscript: () => transcript });
    const plain = JSON.parse(await runClaudeCodeTap(payload("SessionStart", { source: "startup" }), d)).hookSpecificOutput.additionalContext as string;
    expect(plain).not.toContain("This session before compaction");
    const compact = JSON.parse(await runClaudeCodeTap(payload("SessionStart", { source: "compact" }), deps({ readTranscript: () => transcript }))).hookSpecificOutput.additionalContext as string;
    expect(compact).toContain("# Meshpoint: github.com--acme--web @ master");
    const idx = compact.indexOf("## This session before compaction (recovered by Meshpoint: read from the transcript, not summarized)");
    expect(idx).toBeGreaterThan(compact.indexOf("Use KV"));
    const block = compact.slice(idx);
    expect(block).toContain("Files edited (2, latest first): src/a.ts, src/b.ts");
    expect(block).toContain("Commands run (count): `git status` ×2 · `npm test` · `npx vitest run`");
    expect(block).toContain("Corrections the user typed, still binding:\n- \"no, use vitest run, not npm test\" (src/b.ts, src/a.ts)");
  });

  it("gives a subagent the same block at SubagentStart, under that event name", async () => {
    const d = deps();
    const parent = JSON.parse(await runClaudeCodeTap(payload("SessionStart", { source: "startup" }), d)).hookSpecificOutput.additionalContext as string;
    const out = JSON.parse(await runClaudeCodeTap(payload("SubagentStart", { agent_id: "agent-1", agent_type: "Explore" }), d));
    expect(out.hookSpecificOutput.hookEventName).toBe("SubagentStart");
    expect(out.hookSpecificOutput.additionalContext).toBe(parent);
    expect(out.hookSpecificOutput.additionalContext).toContain("- d1 [decision] Use KV: edge speed");
  });

  it("denies an edit inside a teammate's claim when the project blocks claims, and warns otherwise", async () => {
    const claim = { item_id: "t1aaaaaa", title: "Move retry budget", kind: "todo", user: "alice", agent: "claude-code", session: "s9", branch: "feature/retry", started_at: clock - 600_000, renewed_at: clock - 60_000, paths: ["src/a.ts"], lapses_at: clock + 7_140_000 };
    let block = true;
    const d = deps({
      fetch: (async (input: string | URL | Request, init?: RequestInit) => {
        const url = String(input);
        calls.push({ method: init?.method ?? "GET", url, body: init?.body ? JSON.parse(init.body as string) : undefined });
        if (url.includes("/v1/context")) return Response.json({ items: [], presence: [], claim: { ...claim, block }, auto_claim: false });
        if (url.includes("/v1/recall")) return Response.json({ project: "p", branch: "master", checkpoint: null, items: [], generated_at: clock, source: "kv" });
        if (url.includes("/v1/presence")) return Response.json({ presence: [], claims: [claim] });
        return Response.json({ accepted: 1 }, { status: 202 });
      }) as unknown as typeof fetch,
      cache: new SessionCache(dir),
    });
    // Session start lists the claim.
    const start = JSON.parse(await runClaudeCodeTap(payload("SessionStart"), d)) as { hookSpecificOutput: { additionalContext: string } };
    expect(start.hookSpecificOutput.additionalContext).toContain("## Claims (who is working on what");
    expect(start.hookSpecificOutput.additionalContext).toContain("- t1aaaaaa alice's claude-code holds [todo] Move retry budget on feature/retry since 10m ago, last activity 1m ago: src/a.ts");
    const edit = () => runClaudeCodeTap(payload("PreToolUse", { tool_name: "Edit", tool_input: { file_path: "/repo/src/a.ts", old_string: "x", new_string: "y" } }), d);
    const denied = JSON.parse(await edit()) as { hookSpecificOutput: { permissionDecision?: string; permissionDecisionReason?: string } };
    expect(denied.hookSpecificOutput.permissionDecision).toBe("deny");
    expect(denied.hookSpecificOutput.permissionDecisionReason).toBe('Meshpoint blocked this edit. alice\'s claude-code holds src/a.ts for "Move retry budget" ([todo] t1aaaaaa) since 10m ago, last activity 1m ago; the claim lapses in 1h 59m without activity. Coordinate with them, or an admin can release it with meshpoint release t1aaaaaa.');
    // A retry of the same file asks the origin again instead of passing through the once-per-file gate.
    const again = JSON.parse(await edit()) as { hookSpecificOutput: { permissionDecision?: string } };
    expect(again.hookSpecificOutput.permissionDecision).toBe("deny");
    expect(calls.filter((c) => c.url.includes("/v1/context"))).toHaveLength(2);
    // Warn mode: the notice carries the claim, nothing is denied.
    block = false;
    const warned = JSON.parse(await runClaudeCodeTap(payload("PreToolUse", { tool_name: "Edit", tool_input: { file_path: "/repo/src/b.ts", old_string: "x", new_string: "y" } }), d)) as { hookSpecificOutput: { permissionDecision?: string; additionalContext?: string } };
    expect(warned.hookSpecificOutput.permissionDecision).toBeUndefined();
    expect(warned.hookSpecificOutput.additionalContext).toContain("- Claimed: alice's claude-code is working on \"Move retry budget\" ([todo] t1aaaaaa) and holds this file since 10m ago; last activity 1m ago; the claim lapses in 1h 59m without activity.");
  });

  it("reports the live state once per change: working at the prompt, blocked at a permission prompt, idle at stop", async () => {
    const d = deps();
    const states = () => calls.filter((c) => c.method === "POST" && c.url.includes("/v1/presence") && (c.body as { state?: string }).state !== undefined).map((c) => (c.body as { state?: string }).state);
    await runClaudeCodeTap(payload("UserPromptSubmit", { prompt: "go" }), d);
    await runClaudeCodeTap(payload("PreToolUse", { tool_name: "Edit", tool_input: { file_path: "/repo/src/a.ts" } }), d);
    expect(states()).toEqual(["working"]);
    expect(calls.find((c) => c.method === "POST" && c.url.includes("/v1/presence"))!.body).toEqual({ project: "github.com--acme--web", branch: "master", state: "working" });
    await runClaudeCodeTap(payload("Notification", { notification_type: "permission_prompt" }), d);
    await runClaudeCodeTap(payload("Notification", { notification_type: "auth_success" }), d);
    await runClaudeCodeTap(payload("Stop"), d);
    expect(states()).toEqual(["working", "blocked", "idle"]);
    // A new process for the same session knows the last state and stays quiet.
    await runClaudeCodeTap(payload("Stop"), deps());
    expect(states()).toEqual(["working", "blocked", "idle"]);
  });

  it("announces the session's edited files at the first edit of each, so teammates see them before the capture batch", async () => {
    const d = deps({ cache: new SessionCache(dir) });
    const announced = () => calls.filter((c) => c.method === "POST" && c.url.includes("/v1/presence") && (c.body as { paths?: unknown }).paths !== undefined).map((c) => (c.body as { paths: string[] }).paths);
    await runClaudeCodeTap(payload("PreToolUse", { tool_name: "Edit", tool_input: { file_path: "/repo/src/a.ts", old_string: "x", new_string: "y" } }), d);
    expect(announced()).toEqual([["src/a.ts"]]);
    // The PostToolUse of the same edit and a later edit of the same file send nothing more.
    await runClaudeCodeTap(payload("PostToolUse", { tool_name: "Edit", tool_input: { file_path: "/repo/src/a.ts", old_string: "x", new_string: "y" } }), d);
    await runClaudeCodeTap(payload("PreToolUse", { tool_name: "Edit", tool_input: { file_path: "/repo/src/a.ts", old_string: "y", new_string: "z" } }), d);
    expect(announced()).toEqual([["src/a.ts"]]);
    // A second file goes out with the whole set, since the platform replaces the paths it holds.
    await runClaudeCodeTap(payload("PreToolUse", { tool_name: "Write", tool_input: { file_path: "/repo/src/b.ts", content: "" } }), d);
    expect(announced()).toEqual([["src/a.ts"], ["src/a.ts", "src/b.ts"]]);
  });

  it("renders the session-start inject from recall and presence", async () => {
    const out = JSON.parse(await runClaudeCodeTap(payload("SessionStart", { source: "startup" }), deps()));
    const text: string = out.hookSpecificOutput.additionalContext;
    expect(out.hookSpecificOutput.hookEventName).toBe("SessionStart");
    expect(text).toContain("# Meshpoint: github.com--acme--web @ master");
    expect(text).toContain("- sam (agent-2, just now): src/x.ts");
    expect(text).toContain("## Last checkpoint (2m ago)\nwe were refactoring auth");
    expect(text).toContain("- d1 [decision] Use KV: edge speed");
  });

  it("asks for the whole branch, verifies locally, marks suspect, lists stale, reports sightings, caches for edits", async () => {
    const items = [
      { id: "d1aaaaaa", kind: "decision", title: "Use KV", body: "edge speed", branch: "master", created_at: 3, confirmations: 0, retracted: 0, provenance: "", refs: ["src/kv.ts"], paths: [], commit_sha: "", state: "ok", verified_at: 0, stale_count: 0 },
      { id: "g1aaaaaa", kind: "gotcha", title: "Lock order", body: "a before b", branch: "master", created_at: 2, confirmations: 0, retracted: 0, provenance: "", refs: ["src/lock.ts"], paths: [], commit_sha: "", state: "ok", verified_at: 0, stale_count: 0 },
      { id: "f1aaaaaa", kind: "fact", title: "Node 22", body: "ci pins it", branch: "master", created_at: 1, confirmations: 0, retracted: 0, provenance: "", refs: ["ci.yml"], paths: [], commit_sha: "", state: "ok", verified_at: 0, stale_count: 0 },
      { id: "s1aaaaaa", kind: "fact", title: "Server says suspect", body: "x", branch: "master", created_at: 1, confirmations: 0, retracted: 0, provenance: "", refs: [], paths: [], commit_sha: "", state: "suspect", verified_at: 0, stale_count: 0 },
      // The platform demoted this one when the pull request it was written on was reverted; no file here can tell.
      { id: "v1aaaaaa", kind: "decision", title: "Use KV for sessions", body: "x", branch: "master", created_at: 1, confirmations: 0, retracted: 0, provenance: "", refs: [], paths: [], commit_sha: "b".repeat(40), state: "suspect", state_note: "reverted by acme/web#13", verified_at: 0, stale_count: 0 },
      { id: "c1aaaaaa", kind: "convention", title: "Use rg", body: "grep is slower.", branch: "master", created_at: 1, confirmations: 0, retracted: 0, provenance: "", refs: [], paths: [], commit_sha: "", state: "ok", verified_at: 0, stale_count: 0, check: { glob: "src/**/*.ts", pattern: "\\bgrep\\b" } },
      // Left out: an old todo nobody confirmed, and an item a newer one replaced, even if a cached blob carries them.
      { id: "t0aaaaaa", kind: "todo", title: "Old todo", body: "x", branch: "master", created_at: 1, confirmations: 0, retracted: 0, provenance: "", refs: [], paths: [], commit_sha: "", state: "ok", verified_at: 0, stale_count: 0, confirmed_at: 0 },
      { id: "r0aaaaaa", kind: "decision", title: "Replaced", body: "x", branch: "master", created_at: 1, confirmations: 0, retracted: 0, provenance: "", refs: [], paths: [], commit_sha: "", state: "superseded", superseded_by: "d1aaaaaa", verified_at: 0, stale_count: 0 },
    ];
    const fetchImpl = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      calls.push({ method: init?.method ?? "GET", url, body: init?.body ? JSON.parse(init.body as string) : undefined });
      if (url.includes("/v1/recall")) return Response.json({ project: "p", branch: "master", checkpoint: null, items, generated_at: clock, source: "kv" });
      if (url.includes("/v1/presence")) return Response.json({ presence: [] });
      return Response.json({ applied: 3 }, { status: 202 });
    });
    const local: LocalChecks = {
      // g1 quotes a line that changed: it leaves the list for Possibly stale, with the line as it reads now.
      verify: (seen) => new Map<string, Verdict | Detail>(seen.map((i) => [i.id, i.id.startsWith("d1") ? "verified" : i.id.startsWith("g1") ? { verdict: "suspect", note: "the line holding `lock` in src/lock.ts changed since", line: "const lock = 2;" } : i.id.startsWith("f1") ? "stale" : "skipped"])),
      instructionFiles: () => ["CLAUDE.md"],
      instructionTokens: () => [{ file: "CLAUDE.md", tokens: 4200 }],
    };
    const cache = new SessionCache(dir);
    const d = deps({ health: new Health(dir), fetch: fetchImpl as unknown as typeof fetch, local: () => local, cache });
    const out = JSON.parse(await runClaudeCodeTap(payload("SessionStart"), d));
    const text: string = out.hookSpecificOutput.additionalContext;
    expect(calls.find((c) => c.url.includes("/v1/recall"))?.url).toContain("budget=100000");
    expect(text).toContain("## Team knowledge (3; first column is the item id, ? means a file it names moved or lines it names changed since)");
    expect(text.split("\n")[1]).toMatch(/^Budget: 3 items, ~\d+ tokens; CLAUDE\.md ~4,200 tokens\.$/);
    expect(text).toContain("- d1aaaaaa [decision] Use KV: edge speed");
    expect(text).not.toContain("g1aaaaaa? [gotcha]");
    // Rules first: the convention leads the list, the precedence sentence stands above the items.
    expect(text.indexOf("c1aaaaaa [convention]")).toBeLessThan(text.indexOf("d1aaaaaa [decision]"));
    expect(text.indexOf(PRECEDENCE_LINE)).toBeLessThan(text.indexOf("## Team knowledge"));
    expect(text).toContain("- s1aaaaaa? [fact] Server says suspect: x");
    expect(text).not.toContain("v1aaaaaa? [decision]");
    expect(text).toContain("## Possibly stale (what each quotes is gone from this checkout, the line holding it changed, or the change it was written on was reverted; verify, then confirm, retract or rewrite)\n- f1aaaaaa [fact] Node 22\n- g1aaaaaa [gotcha] Lock order: the line holding `lock` in src/lock.ts changed since\n- v1aaaaaa [decision] Use KV for sessions: reverted by acme/web#13");
    expect(text).not.toContain("Node 22: ci pins it");
    expect(text).not.toContain("Old todo");
    expect(text).not.toContain("Replaced");
    // No import nudge: the branch has items.
    expect(text).not.toContain("meshpoint-import");
    const verify = calls.find((c) => c.url.endsWith("/v1/items/verify"));
    expect(verify?.body.sightings).toEqual([
      { id: "d1aaaaaa", result: "verified" },
      { id: "g1aaaaaa", result: "suspect", note: "the line holding `lock` in src/lock.ts changed since" },
      { id: "f1aaaaaa", result: "stale" },
    ]);
    expect(verify?.body.session).toBe("s1");
    expect(cache.loadRecall("s1")).toMatchObject({ project: "github.com--acme--web", branch: "master", verdicts: { d1aaaaaa: "verified", f1aaaaaa: "stale" }, notes: { g1aaaaaa: "the line holding `lock` in src/lock.ts changed since" }, lines: { g1aaaaaa: "const lock = 2;" } });
    expect(cache.loadRecall("s1")?.items).toHaveLength(8);

    // The edit hook: the changed-line item first with the line as it reads now, then cached items for the file, presence from the origin, once per file.
    fetchImpl.mockImplementation(async (input: string | URL | Request) => {
      const url = String(input);
      calls.push({ method: "GET", url, body: undefined });
      // The origin answers with an item of another project that names this file; it shows after the cached ones.
      const foreign = { id: "f1aaaaaa", kind: "convention", title: "Lock files are owned by api", body: "Change src/lock.ts in api first.", from_project: "github.com--acme--api", refs: ["github.com--acme--web:src/lock.ts"] };
      return Response.json({ items: [foreign], presence: [{ agent: "codex", user: "alice", branch: "feature/x", paths: ["src/lock.ts"], updated_at: clock - 60_000 }] });
    });
    const edit = JSON.parse(await runClaudeCodeTap(payload("PreToolUse", { tool_name: "Edit", tool_input: { file_path: "/repo/src/lock.ts" } }), d));
    expect(edit.hookSpecificOutput).toEqual({
      hookEventName: "PreToolUse",
      additionalContext: "Meshpoint, src/lock.ts:\n- alice's codex edited this file 1m ago on feature/x.\n- Possibly stale, the line holding `lock` in src/lock.ts changed since, now `const lock = 2;`: [gotcha] Lock order: a before b Verify, then confirm g1aaaaaa if it still holds, else retract g1aaaaaa or write the corrected item with --supersedes g1aaaaaa.\n- [convention] Lock files are owned by api: Change src/lock.ts in api first. (from acme/api)\n" + PRECEDENCE_LINE,
    });
    expect(calls.some((c) => c.url.includes("/v1/context?project=github.com--acme--web&branch=master&path=src%2Flock.ts"))).toBe(true);
    expect(await runClaudeCodeTap(payload("PreToolUse", { tool_name: "Edit", tool_input: { file_path: "/repo/src/lock.ts" } }), d)).toBe("{}");
    expect(await runClaudeCodeTap(payload("PreToolUse", { tool_name: "Write", tool_input: { file_path: "/elsewhere/x.ts" } }), d)).toBe("{}");
    // Convention checks run on every edit, even after the file's notice was shown, and only on the new text.
    const warned = JSON.parse(await runClaudeCodeTap(payload("PreToolUse", { tool_name: "Edit", tool_input: { file_path: "/repo/src/lock.ts", old_string: "a", new_string: "exec('grep -r x')" } }), d));
    expect(warned.hookSpecificOutput.additionalContext).toBe('Meshpoint, src/lock.ts:\n- Convention check, Use rg: this change contains "grep". grep is slower.');
    expect(await runClaudeCodeTap(payload("PreToolUse", { tool_name: "Edit", tool_input: { file_path: "/repo/src/lock.ts", old_string: "grep", new_string: "rg" } }), d)).toBe("{}");
    const first = JSON.parse(await runClaudeCodeTap(payload("PreToolUse", { tool_name: "Write", tool_input: { file_path: "/repo/src/new.ts", content: "grep x" } }), d));
    expect(first.hookSpecificOutput.additionalContext.split("\n").slice(0, 2)).toEqual(["Meshpoint, src/new.ts:", '- Convention check, Use rg: this change contains "grep". grep is slower.']);
    expect((d.health as Health).recent("github.com--acme--web", clock).find((r) => r.event === "check")).toMatchObject({ fired: 2 });
    // Codex: files come out of the patch body.
    const patch = "*** Begin Patch\n*** Update File: src/kv.ts\n@@\n-a\n+b\n*** End Patch";
    const codex = JSON.parse(await runClaudeCodeTap(payload("PreToolUse", { tool_name: "apply_patch", tool_input: { command: patch } }), d));
    expect(codex.hookSpecificOutput.additionalContext).toContain("[decision] Use KV: edge speed");
  });

  it("denies an edit a blocking check matches in Claude Code, warns in Codex and after the fact", async () => {
    const items = [
      { id: "b1aaaaaa", kind: "convention", title: "Use rg", body: "grep is slower.", branch: "master", created_at: 1, confirmations: 0, retracted: 0, provenance: "", refs: [], paths: [], commit_sha: "", state: "ok", verified_at: 0, stale_count: 0, check: { glob: "src/**/*.ts", pattern: "\\bgrep\\b", block: true } },
      { id: "w1aaaaaa", kind: "convention", title: "No console.log", body: "Use the logger.", branch: "master", created_at: 1, confirmations: 0, retracted: 0, provenance: "", refs: [], paths: [], commit_sha: "", state: "ok", verified_at: 0, stale_count: 0, check: { glob: "src/**/*.ts", pattern: "console\\.log" } },
    ];
    const fetchImpl = vi.fn(async (input: string | URL | Request) => {
      const url = String(input);
      if (url.includes("/v1/recall")) return Response.json({ project: "p", branch: "master", checkpoint: null, items, generated_at: clock, source: "kv" });
      if (url.includes("/v1/presence")) return Response.json({ presence: [] });
      if (url.includes("/v1/context")) return Response.json({ items: [], presence: [] });
      return Response.json({ applied: 0 }, { status: 202 });
    });
    const health = new Health(dir);
    const d = deps({ health, fetch: fetchImpl as unknown as typeof fetch, cache: new SessionCache(dir), local: () => ({ verify: () => new Map(), instructionFiles: () => [] }) });
    await runClaudeCodeTap(payload("SessionStart"), d);
    const edit = (tool_input: Record<string, unknown>, extra: Record<string, unknown> = {}) => runClaudeCodeTap(payload("PreToolUse", { tool_name: "Edit", tool_input, ...extra }), d);
    const denied = JSON.parse(await edit({ file_path: "/repo/src/a.ts", old_string: "x", new_string: "grep('x'); console.log(1)" }));
    expect(denied.hookSpecificOutput).toEqual({
      hookEventName: "PreToolUse",
      permissionDecision: "deny",
      permissionDecisionReason: 'Meshpoint blocked this edit. Convention check, Use rg: this change contains "grep". grep is slower. Rewrite the change to follow the convention; an admin can retract item b1aaaaaa if it is wrong.',
      additionalContext: 'Meshpoint, src/a.ts:\n- Convention check, Use rg: this change contains "grep". grep is slower.\n- Convention check, No console.log: this change contains "console.log". Use the logger.',
    });
    // The warn-only check alone never denies.
    const warned = JSON.parse(await edit({ file_path: "/repo/src/a.ts", old_string: "x", new_string: "console.log(1)" }));
    expect(warned.hookSpecificOutput.permissionDecision).toBeUndefined();
    expect(warned.hookSpecificOutput.additionalContext).toContain("No console.log");
    // After the tool ran there is nothing to deny; a Codex hook has no decision field.
    const after = JSON.parse(await runClaudeCodeTap(payload("PostToolUse", { tool_name: "Edit", tool_input: { file_path: "/repo/src/a.ts", old_string: "x", new_string: "grep('x')" } }), d));
    expect(after.hookSpecificOutput.permissionDecision).toBeUndefined();
    const codex = JSON.parse(await runClaudeCodeTap(payload("PreToolUse", { tool_name: "Edit", tool_input: { file_path: "/repo/src/a.ts", old_string: "x", new_string: "grep('x')" } }), { ...d, harness: "codex" }));
    expect(codex.hookSpecificOutput.permissionDecision).toBeUndefined();
    expect(codex.hookSpecificOutput.additionalContext).toContain("Use rg");
    expect(health.recent("github.com--acme--web", clock).find((r) => r.event === "check")).toMatchObject({ fired: 5 });
  });

  it("nudges an import once on an empty branch with committed instruction files, and records touched paths on Stop", async () => {
    const fetchImpl = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      calls.push({ method: init?.method ?? "GET", url, body: init?.body ? JSON.parse(init.body as string) : undefined });
      if (url.includes("/v1/recall")) return Response.json({ project: "p", branch: "master", checkpoint: null, items: [], generated_at: clock, source: "none" });
      if (url.includes("/v1/presence")) return Response.json({ presence: [] });
      return Response.json({ accepted: 1 }, { status: 202 });
    });
    const local: LocalChecks = { verify: () => new Map(), instructionFiles: () => ["CLAUDE.md", ".cursor/rules/testing.mdc"] };
    const touched = new Touched(dir);
    const d = deps({ fetch: fetchImpl as unknown as typeof fetch, local: () => local, cache: new SessionCache(dir), touched });
    const first = JSON.parse(await runClaudeCodeTap(payload("SessionStart"), d)).hookSpecificOutput.additionalContext as string;
    expect(first).toBe("# Meshpoint: github.com--acme--web @ master\n\nThis branch has no team knowledge yet.\nInstruction files found: CLAUDE.md, .cursor/rules/testing.mdc.\nRun the meshpoint-import skill once to seed items from them, then continue.");
    expect(await runClaudeCodeTap(payload("SessionStart", { session_id: "s2" }), d)).toBe("{}");
    expect(calls.some((c) => c.url.endsWith("/v1/items/verify"))).toBe(false);

    await runClaudeCodeTap(payload("Stop"), d);
    expect(touched.since("github.com--acme--web", "master", 0)).toEqual(["tests/a.test.ts"]);
  });

  it("reminds the agent once per session about items this checkout found stale, when no checkpoint is due", async () => {
    const cache = new SessionCache(dir);
    const d = deps({ cache });
    const stale = { id: "x1aaaaaa", kind: "fact", title: "Old helper", body: "x", branch: "master", created_at: 1, confirmations: 0, retracted: 0, provenance: "", refs: ["src/a.ts"], paths: [], commit_sha: "", state: "ok", verified_at: 0, stale_count: 0, key: "", superseded_by: "", confirmed_at: 0 } as const;
    cache.saveRecall("s1", { project: "github.com--acme--web", branch: "master", items: [stale as never], verdicts: { x1aaaaaa: "stale" }, notes: { x1aaaaaa: "quoted `oldHelper` no longer in src/a.ts" }, at: clock });
    expect(await runClaudeCodeTap(payload("Stop"), d)).toBe("{}");
    const out = JSON.parse(await runClaudeCodeTap(payload("UserPromptSubmit", { prompt: "next" }), d));
    expect(out.hookSpecificOutput.additionalContext).toBe("Meshpoint: 1 item looks stale in this checkout: x1aaaaaa Old helper (quoted `oldHelper` no longer in src/a.ts). Retract each with `meshpoint items retract <id>`, write the corrected item with `--supersedes <id>`, or confirm one that still holds with `meshpoint items confirm <id>`. Fix them, then continue.");
    expect(await runClaudeCodeTap(payload("UserPromptSubmit", { prompt: "again" }), d)).toBe("{}");
  });

  it("sends the symbols a reply declared and the commit it ran with the captured turn", async () => {
    const transcript = [
      JSON.stringify({ type: "user", message: { content: "rename it" } }),
      JSON.stringify({ type: "assistant", message: { content: [{ type: "tool_use", id: "e1", name: "Edit", input: { file_path: "/repo/src/retry.ts", old_string: "const RETRY_BUDGET = 3;", new_string: "export function retryBudget() { return 3; }" } }] } }),
      JSON.stringify({ type: "assistant", message: { content: [{ type: "tool_use", id: "b1", name: "Bash", input: { command: "git commit -am 'move retry budget'" } }] } }),
      JSON.stringify({ type: "assistant", message: { content: [{ type: "text", text: "Moved." }] } }),
    ].join("\n");
    const local = { verify: () => new Map(), instructionFiles: () => [], head: () => ({ sha: "c".repeat(40), subject: "move retry budget" }) };
    const d = deps({ readTranscript: () => transcript, local: () => local });
    await runClaudeCodeTap(payload("Stop"), d);
    clock += FLUSH_AFTER_MS;
    await runClaudeCodeTap(payload("UserPromptSubmit", { prompt: "next" }), d);
    const capture = calls.find((c) => c.url.includes("/v1/capture"));
    expect(capture?.body.turns[0]).toMatchObject({ body: "[assistant] Moved.", paths: ["src/retry.ts"], symbols: ["RETRY_BUDGET", "retryBudget"], commit: { sha: "c".repeat(40), subject: "move retry budget" } });
    // A reply that edits nothing carries no symbols; one that commits nothing carries no commit.
    const quiet = deps({ readTranscript: () => replies(1), local: () => local });
    await runClaudeCodeTap(payload("Stop"), quiet);
    clock += FLUSH_AFTER_MS;
    await runClaudeCodeTap(payload("UserPromptSubmit", { prompt: "next" }), quiet);
    const plain = calls.filter((c) => c.url.includes("/v1/capture")).at(-1);
    expect(plain?.body.turns[0]).not.toHaveProperty("symbols");
    expect(plain?.body.turns[0]).not.toHaveProperty("commit");
  });

  it("spools prompt and reply turns and sends them once the spool is 60s old", async () => {
    const d = deps();
    expect(await runClaudeCodeTap(payload("UserPromptSubmit", { prompt: "add tests" }), d)).toBe("{}");
    expect(await runClaudeCodeTap(payload("Stop"), d)).toBe("{}");
    expect(calls.filter((c) => c.url.includes("/v1/capture"))).toHaveLength(0);
    expect(d.spool.read("s1")).toHaveLength(2);

    clock += FLUSH_AFTER_MS;
    await runClaudeCodeTap(payload("UserPromptSubmit", { prompt: "and docs" }), d);
    const capture = calls.find((c) => c.url.includes("/v1/capture"));
    expect(capture?.body.turns.map((t: { body: string }) => t.body)).toEqual(["[user] add tests", "[assistant] Added.", "[user] and docs"]);
    expect(capture?.body.session).toBe("s1");
    expect(capture?.body.turns[1].paths).toEqual(["tests/a.test.ts"]);
    expect(d.spool.read("s1")).toHaveLength(0);
  });

  it("masks credentials before the turn reaches the spool file", async () => {
    const d = deps();
    await runClaudeCodeTap(payload("UserPromptSubmit", { prompt: "use ghp_ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghij12 and DATABASE_URL=postgres://app:s3cretpass@db/x" }), d);
    const spooled = d.spool.read("s1");
    expect(spooled[0]?.body).toBe("[user] use [REDACTED:github-token] and DATABASE_URL=postgres://app:[REDACTED:url-password]@db/x");
    expect(JSON.stringify(spooled)).not.toMatch(/ghp_|s3cretpass/);
  });

  it("flushes at once on session end and pre-compact, without a checkpoint body", async () => {
    const d = deps();
    await runClaudeCodeTap(payload("UserPromptSubmit", { prompt: "hi" }), d);
    await runClaudeCodeTap(payload("PreCompact", { trigger: "auto" }), d);
    const capture = calls.find((c) => c.url.includes("/v1/capture"));
    expect(capture?.body.turns).toHaveLength(1);
    expect(capture?.body.checkpoint).toBeUndefined();

    await runClaudeCodeTap(payload("UserPromptSubmit", { prompt: "bye" }), d);
    expect(await runClaudeCodeTap(payload("SessionEnd", { reason: "exit" }), d)).toBe("{}");
    expect(calls.filter((c) => c.url.includes("/v1/capture"))).toHaveLength(2);
  });

  it("keeps the spool when the platform is down and never throws", async () => {
    const d = deps();
    failCapture = true;
    await runClaudeCodeTap(payload("UserPromptSubmit", { prompt: "hi" }), d);
    expect(await runClaudeCodeTap(payload("SessionEnd"), d)).toBe("{}");
    expect(d.spool.read("s1").map((t) => t.body)).toEqual(["[user] hi"]);
  });

  it("records every hook run on disk, sends the counts with the next capture and keeps them when it fails", async () => {
    const health = new Health(dir);
    const d = deps({ health, harness: "claude-code", cache: new SessionCache(dir) });
    const project = "github.com--acme--web";
    await runClaudeCodeTap(payload("SessionStart"), d);
    await runClaudeCodeTap(payload("PreToolUse", { tool_name: "Edit", tool_input: { file_path: "/repo/src/x.ts" } }), d);
    await runClaudeCodeTap(payload("PreToolUse", { tool_name: "Edit", tool_input: { file_path: "/repo/src/x.ts" } }), d);
    // The one recalled item was injected: 12 estimated tokens ride as units. The inbox was asked
    // once at session start; the two edits within 30 s of it read the timestamp and stayed quiet.
    expect(health.recent(project, clock)).toEqual([
      { event: "inject", fired: 1, failed: 0, ms: 0, units: 12 },
      { event: "inbox", fired: 1, failed: 0, ms: 0 },
      { event: "start", fired: 1, failed: 0, ms: 0 },
      { event: "edit", fired: 2, failed: 0, ms: 0 },
    ]);

    // The platform goes away: the flush fails open and the counts stay unsent.
    await runClaudeCodeTap(payload("UserPromptSubmit", { prompt: "hi" }), d);
    failCapture = true;
    clock += FLUSH_AFTER_MS + 1;
    await runClaudeCodeTap(payload("Stop"), d);
    expect(health.recent(project, clock).find((r) => r.event === "reply")).toEqual({ event: "reply", fired: 1, failed: 1, ms: 0 });
    const failedSend = calls.filter((c) => c.url.endsWith("/v1/capture")).at(-1)!;
    expect(failedSend.body.hooks).toEqual([
      { harness: "claude-code", event: "inject", fired: 1, failed: 0, ms: 0, units: 12 },
      { harness: "claude-code", event: "inbox", fired: 2, failed: 0, ms: 0 },
      { harness: "claude-code", event: "start", fired: 1, failed: 0, ms: 0 },
      { harness: "claude-code", event: "edit", fired: 2, failed: 0, ms: 0 },
      { harness: "claude-code", event: "prompt", fired: 1, failed: 0, ms: 0 },
    ]);

    failCapture = false;
    clock += FLUSH_AFTER_MS + 1;
    await runClaudeCodeTap(payload("UserPromptSubmit", { prompt: "again" }), d);
    const sent = calls.filter((c) => c.url.endsWith("/v1/capture")).at(-1)!;
    expect(sent.body.hooks).toEqual([
      { harness: "claude-code", event: "inject", fired: 1, failed: 0, ms: 0, units: 12 },
      { harness: "claude-code", event: "inbox", fired: 2, failed: 0, ms: 0 },
      { harness: "claude-code", event: "start", fired: 1, failed: 0, ms: 0 },
      { harness: "claude-code", event: "edit", fired: 2, failed: 0, ms: 0 },
      { harness: "claude-code", event: "prompt", fired: 1, failed: 0, ms: 0 },
      { harness: "claude-code", event: "reply", fired: 1, failed: 1, ms: 0 },
    ]);
    expect(health.take(project, "claude-code").stats).toEqual([
      { harness: "claude-code", event: "prompt", fired: 1, failed: 0, ms: 0 },
      { harness: "claude-code", event: "inbox", fired: 1, failed: 0, ms: 0 },
    ]);
    expect(health.recent(project, clock + 25 * 3_600_000)).toEqual([]);
  });

  it("does nothing outside a repo with an origin remote", async () => {
    const d = deps({ repo: () => null });
    expect(await runClaudeCodeTap(payload("SessionStart"), d)).toBe("{}");
    expect(await runClaudeCodeTap(payload("Stop"), d)).toBe("{}");
    expect(calls).toHaveLength(0);
  });

  it("nudges a checkpoint on the prompt after enough replies, never by blocking a Stop, then not again until the next pile", async () => {
    // One Stop is one reply, however many tool calls the transcript holds for it.
    const d = deps({ readTranscript: () => replies(CHECKPOINT_TURNS * 3) });
    for (let i = 0; i < CHECKPOINT_TURNS - 1; i += 1) {
      expect(await runClaudeCodeTap(payload("Stop"), d)).toBe("{}");
      clock += 1000;
    }
    expect(await runClaudeCodeTap(payload("UserPromptSubmit", { prompt: "more" }), d)).toBe("{}");
    expect(await runClaudeCodeTap(payload("Stop"), d)).toBe("{}");
    const out = JSON.parse(await runClaudeCodeTap(payload("UserPromptSubmit", { prompt: "and more" }), d));
    expect(out).not.toHaveProperty("decision");
    expect(out.hookSpecificOutput.hookEventName).toBe("UserPromptSubmit");
    expect(out.hookSpecificOutput.additionalContext).toBe(`Meshpoint checkpoint due (${CHECKPOINT_TURNS} replies since the last one). Run the meshpoint skill now, then continue.${QUIET}`);
    // The next prompts pass until the counter refills.
    expect(await runClaudeCodeTap(payload("UserPromptSubmit", { prompt: "go on" }), d)).toBe("{}");
    expect(await runClaudeCodeTap(payload("Stop"), d)).toBe("{}");
    expect(await runClaudeCodeTap(payload("UserPromptSubmit", { prompt: "go on" }), d)).toBe("{}");
  });

  it("carries a due checkpoint in the session start after a compaction, and lets normal verbosity add one line", async () => {
    const d = deps({ readTranscript: () => replies(2), verbosity: "normal" });
    for (let i = 0; i < CHECKPOINT_TURNS; i += 1) await runClaudeCodeTap(payload("Stop"), d);
    const out = JSON.parse(await runClaudeCodeTap(payload("SessionStart", { source: "compact" }), d));
    const text = out.hookSpecificOutput.additionalContext as string;
    expect(text).toContain("## Team knowledge");
    expect(text.endsWith(`Meshpoint checkpoint due (${CHECKPOINT_TURNS} replies since the last one). Run the meshpoint skill now, then continue. Your reply may give one line on the checkpoint: how many items you wrote, nothing more.`)).toBe(true);
    expect(await runClaudeCodeTap(payload("UserPromptSubmit", { prompt: "hi" }), d)).toBe("{}");
  });

  it("quotes the corrections typed since the last checkpoint in the nudge and counts each as a health run", async () => {
    const health = new Health(dir);
    const lines = replies(CHECKPOINT_TURNS).split("\n");
    // The prompt before the last reply is a correction; the reply touched a file.
    lines[lines.length - 2] = JSON.stringify({ type: "user", timestamp: stamp(-1000), message: { content: "no, use rg not grep" } });
    lines[lines.length - 1] = JSON.stringify({
      type: "assistant",
      timestamp: stamp(-500),
      message: { content: [{ type: "text", text: "Switching." }, { type: "tool_use", input: { file_path: "/repo/scripts/a.sh" } }] },
    });
    const d = deps({ health, harness: "claude-code", readTranscript: () => lines.join("\n") });
    for (let i = 0; i < CHECKPOINT_TURNS; i += 1) await runClaudeCodeTap(payload("Stop"), d);
    const out = JSON.parse(await runClaudeCodeTap(payload("UserPromptSubmit", { prompt: "ok" }), d));
    expect(out.hookSpecificOutput.additionalContext).toBe(
      `Meshpoint checkpoint due (20 replies since the last one). 1 correction since the last checkpoint: "no, use rg not grep" (scripts/a.sh). Write what the user meant as a convention or gotcha with the file, so no one has to say it again. Run the meshpoint skill now, then continue.${QUIET}`,
    );
    expect(health.recent("github.com--acme--web", clock).find((e) => e.event === "correction")).toEqual({ event: "correction", fired: 1, failed: 0, ms: 0 });
    // A checkpoint written after the correction leaves it out of the next nudge.
    d.checkpoints.markCheckpoint("github.com--acme--web", "master", clock - 100);
    clock += 30_000;
    const again = deps({ health, harness: "claude-code", readTranscript: () => `${lines.join("\n")}\n${replies(CHECKPOINT_TURNS)}`, checkpoints: d.checkpoints });
    for (let i = 0; i < CHECKPOINT_TURNS; i += 1) await runClaudeCodeTap(payload("Stop", { session_id: "s2" }), again);
    const next = JSON.parse(await runClaudeCodeTap(payload("UserPromptSubmit", { session_id: "s2", prompt: "ok" }), again));
    expect(next.hookSpecificOutput.additionalContext).not.toContain("correction");
  });

  it("makes a checkpoint due after two corrections, long before the reply count would", async () => {
    const lines = replies(4).split("\n");
    lines[2] = JSON.stringify({ type: "user", timestamp: stamp(-3000), message: { content: "no, use rg not grep" } });
    lines[6] = JSON.stringify({ type: "user", timestamp: stamp(-1000), message: { content: "wrong, the script runs on CI" } });
    const health = new Health(dir);
    const d = deps({ health, harness: "claude-code", readTranscript: () => lines.join("\n") });
    expect(await runClaudeCodeTap(payload("Stop"), d)).toBe("{}");
    const out = JSON.parse(await runClaudeCodeTap(payload("UserPromptSubmit", { prompt: "ok" }), d));
    expect(out.hookSpecificOutput.additionalContext).toBe(
      `Meshpoint checkpoint due (2 corrections since the last one). 2 corrections since the last checkpoint: "no, use rg not grep" · "wrong, the script runs on CI". Write what the user meant as a convention or gotcha with the file, so no one has to say it again. Run the meshpoint skill now, then continue.${QUIET}`,
    );
    // One correction, or the same two after the nudge, is not enough.
    expect(await runClaudeCodeTap(payload("Stop"), d)).toBe("{}");
    expect(await runClaudeCodeTap(payload("UserPromptSubmit", { prompt: "ok" }), d)).toBe("{}");
    const one = replies(4).split("\n");
    one[2] = JSON.stringify({ type: "user", timestamp: stamp(-3000), message: { content: "no, use rg not grep" } });
    expect(await runClaudeCodeTap(payload("UserPromptSubmit", { session_id: "s3", prompt: "ok" }), deps({ harness: "claude-code", readTranscript: () => one.join("\n") }))).toBe("{}");
  });

  it("counts replies only after the branch's last checkpoint", async () => {
    const d = deps({ readTranscript: () => replies(CHECKPOINT_TURNS + 5) });
    for (let i = 0; i < CHECKPOINT_TURNS + 5; i += 1) await runClaudeCodeTap(payload("Stop"), d);
    clock += 1000;
    d.checkpoints.markCheckpoint("github.com--acme--web", "master", clock - 1);
    expect(await runClaudeCodeTap(payload("UserPromptSubmit", { prompt: "ok" }), d)).toBe("{}");
    d.checkpoints.markCheckpoint("github.com--acme--web", "master", clock - 60_000);
    expect(JSON.parse(await runClaudeCodeTap(payload("UserPromptSubmit", { prompt: "ok" }), d)).hookSpecificOutput.additionalContext).toContain("Meshpoint checkpoint due");
  });
});

describe("team inbox in the hook tap", () => {
  const message = {
    id: "3f9c1a2b-0000-4000-8000-000000000001",
    from: "u_bob",
    from_handle: "bob",
    from_agent: "claude-code",
    by_agent: false,
    to: "u_me",
    to_handle: "me",
    project: "github.com--acme--web",
    branch: "master",
    text: "stop, I am on the token refresh",
    sent_at: 1_700_000_000_000 - 60_000,
    delivered_at: null,
    delivered_to: null,
    read_at: null,
    todo_id: null,
  };
  let inboxCalls: string[];
  let queue: unknown[];
  const inboxFetch = () =>
    vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      calls.push({ method: init?.method ?? "GET", url, body: init?.body ? JSON.parse(init.body as string) : undefined });
      if (url.includes("/v1/inbox")) {
        inboxCalls.push(url);
        return Response.json({ messages: queue.splice(0), more: 0 });
      }
      if (url.includes("/v1/recall")) return Response.json({ project: "p", branch: "master", checkpoint: null, items: [], generated_at: clock, source: "kv" });
      if (url.includes("/v1/presence")) return Response.json({ presence: [] });
      return Response.json({ accepted: 1 }, { status: 202 });
    }) as unknown as typeof fetch;
  beforeEach(() => {
    inboxCalls = [];
    queue = [];
  });

  it("asks the inbox at most every 30 s per session on tool calls, always at the prompt, and renders a message as a teammate's words", async () => {
    queue.push(message);
    const d = deps({ fetch: inboxFetch(), harness: "claude-code" });
    const first = JSON.parse(await runClaudeCodeTap(payload("PostToolUse", { tool_name: "Read", tool_input: { file_path: "/repo/src/a.ts" } }), d));
    expect(first.hookSpecificOutput.additionalContext).toContain('Meshpoint message 3f9c1a2b from @bob (sent 1m ago from acme/web @ master): "stop, I am on the token refresh"');
    expect(first.hookSpecificOutput.additionalContext).toContain("run `meshpoint inbox ack 3f9c1a2b`");
    expect(inboxCalls).toHaveLength(1);
    expect(inboxCalls[0]).toContain("project=github.com--acme--web");
    expect(inboxCalls[0]).toContain("session=s1");
    expect(inboxCalls[0]).toContain("agent=claude-code");
    // Within the window, tool calls read the timestamp and exit without a platform call.
    clock += 10_000;
    expect(await runClaudeCodeTap(payload("PostToolUse", { tool_name: "Read", tool_input: {} }), d)).toBe("{}");
    expect(inboxCalls).toHaveLength(1);
    // The prompt always asks.
    queue.push({ ...message, id: "a666a280-0000-4000-8000-000000000002", by_agent: true, from_agent: "codex", text: "migration done" });
    const prompt = JSON.parse(await runClaudeCodeTap(payload("UserPromptSubmit", { prompt: "go" }), d));
    expect(prompt.hookSpecificOutput.additionalContext).toContain("from @bob's codex");
    expect(inboxCalls).toHaveLength(2);
    // Past the window, a tool call asks again; an empty inbox adds nothing.
    clock += 31_000;
    expect(await runClaudeCodeTap(payload("PostToolUse", { tool_name: "Bash", tool_input: {} }), d)).toBe("{}");
    expect(inboxCalls).toHaveLength(3);
  });

  it("writes every taken message to the local log before the agent sees it", async () => {
    const { InboxLog } = await import("../src/inbox.js");
    const { readFileSync } = await import("node:fs");
    queue.push(message);
    const d = deps({ fetch: inboxFetch(), inboxLog: new InboxLog(dir) });
    await runClaudeCodeTap(payload("UserPromptSubmit", { prompt: "go" }), d);
    const lines = readFileSync(path.join(dir, "inbox", "received.jsonl"), "utf8").trim().split("\n");
    expect(JSON.parse(lines[0]!).id).toBe(message.id);
  });

  it("holds a socket for long-lived taps, renders each pushed message and reconnects after a close", async () => {
    vi.useFakeTimers();
    try {
      const { Tap } = await import("../src/tap.js");
      const sockets: Array<{ url: string; headers: Record<string, string>; listeners: Record<string, Array<(e?: { data: unknown }) => void>>; closed: boolean }> = [];
      const websocket = (url: string, headers: Record<string, string>): InboxSocket => {
        const s = { url, headers, listeners: {} as Record<string, Array<(e?: { data: unknown }) => void>>, closed: false };
        sockets.push(s);
        return {
          addEventListener: ((type: string, fn: (e?: { data: unknown }) => void) => void (s.listeners[type] = [...(s.listeners[type] ?? []), fn])) as InboxSocket["addEventListener"],
          send: () => undefined,
          close: () => void (s.closed = true),
        };
      };
      const tap = new Tap({ config: { baseUrl: "https://api.test", token: "tok" }, repo: { project: "github.com--acme--web", branch: "master", root: "/repo" }, session: "s1", spool: new Spool(dir), checkpoints: new Checkpoints(dir), now: () => clock, fetch: inboxFetch(), harness: "pi", websocket });
      const got: string[] = [];
      const close = tap.openInbox((text) => got.push(text));
      expect(sockets).toHaveLength(1);
      expect(sockets[0]!.url).toBe("wss://api.test/v1/inbox/socket?project=github.com--acme--web&branch=master&session=s1&agent=pi&harness=pi");
      expect(sockets[0]!.headers.authorization).toBe("Bearer tok");
      sockets[0]!.listeners.message![0]!({ data: JSON.stringify({ type: "message", message }) });
      sockets[0]!.listeners.message![0]!({ data: "not json" });
      expect(got).toHaveLength(1);
      expect(got[0]).toContain("Meshpoint message 3f9c1a2b from @bob");
      sockets[0]!.listeners.close![0]!();
      await vi.advanceTimersByTimeAsync(5_000);
      expect(sockets).toHaveLength(2);
      close();
      expect(sockets[1]!.closed).toBe(true);
      sockets[1]!.listeners.close![0]!();
      await vi.advanceTimersByTimeAsync(60_000);
      expect(sockets).toHaveLength(2);
    } finally {
      vi.useRealTimers();
    }
  });
});
