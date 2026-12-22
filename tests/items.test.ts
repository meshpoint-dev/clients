import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Checkpoints } from "../src/checkpoints.js";
import { blameItem, branchItems, confirmItems, givesReason, meContext, orgContext, parseItemArgs, parseItems, putItems, renderBlame, renderReceipt, renderWhy, retractItems, shortId, upstreamContext, whyPath } from "../src/items.js";
import { Touched } from "../src/touched.js";

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), "mp-items-"));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

describe("items put", () => {
  it("rejects anything but a non-empty array of known kinds", () => {
    expect(() => parseItems("nope")).toThrow(/JSON array/);
    expect(() => parseItems("[]")).toThrow(/non-empty/);
    expect(() => parseItems('[{"kind":"rumor","title":"x","body":"y"}]')).toThrow(/kind must be one of/);
    expect(() => parseItems('[{"kind":"fact","title":"","body":"y"}]')).toThrow(/title required/);
    expect(parseItems('[{"kind":"fact","title":" T ","body":"B"}]')).toEqual([{ kind: "fact", title: "T", body: "B" }]);
  });

  it("takes repeated --item kind title body arguments", () => {
    expect(parseItemArgs(["--item", "gotcha", "T1", "B1", "--item", "todo", "T2", "B2"])).toEqual([
      { kind: "gotcha", title: "T1", body: "B1" },
      { kind: "todo", title: "T2", body: "B2" },
    ]);
    expect(parseItemArgs(["--item", "fact", "Tests pass", "All green.", "--source", "test", "--evidence", "npm test -> 250 passed", "--item", "gotcha", "Cache lies", "Alice said so.", "--source", "peer"])).toEqual([
      { kind: "fact", title: "Tests pass", body: "All green.", source: "test", evidence: "npm test -> 250 passed" },
      { kind: "gotcha", title: "Cache lies", body: "Alice said so.", source: "peer" },
    ]);
    expect(() => parseItemArgs(["--item", "fact", "T", "B", "--source", "test"])).toThrow(/needs --evidence/);
    expect(() => parseItemArgs(["--item", "fact", "T", "B", "--source", "rumor"])).toThrow(/source must be one of/);
    expect(() => parseItemArgs(["--item", "gotcha", "T1"])).toThrow(/body required/);
    expect(() => parseItemArgs(["--bogus"])).toThrow(/unexpected argument/);
  });

  it("takes --supersedes and --key after an item, in arguments and in JSON", () => {
    expect(parseItemArgs(["--item", "decision", "T", "B", "--supersedes", "7d0e44aa,3f9c", "--key", "deploy-target", "--item", "todo", "T2", "B2"])).toEqual([
      { kind: "decision", title: "T", body: "B", supersedes: ["7d0e44aa", "3f9c"], key: "deploy-target" },
      { kind: "todo", title: "T2", body: "B2" },
    ]);
    expect(() => parseItemArgs(["--key", "x", "--item", "todo", "T", "B"])).toThrow(/unexpected argument/);
    expect(() => parseItemArgs(["--item", "todo", "T", "B", "--key", "bad key"])).toThrow(/key must be/);
    expect(() => parseItemArgs(["--item", "todo", "T", "B", "--supersedes", ","])).toThrow(/supersedes takes/);
    expect(parseItems('[{"kind":"convention","title":"T","body":"B","key":"test-runner","supersedes":["abcd"]}]')).toEqual([{ kind: "convention", title: "T", body: "B", key: "test-runner", supersedes: ["abcd"] }]);
  });

  it("takes --check glob pattern after an item, in arguments and in JSON, and rejects a bad pattern", () => {
    expect(parseItemArgs(["--item", "convention", "Use rg", "not grep", "--check", "**/*.sh", "\\bgrep\\b"])).toEqual([{ kind: "convention", title: "Use rg", body: "not grep", check: { glob: "**/*.sh", pattern: "\\bgrep\\b" } }]);
    expect(() => parseItemArgs(["--item", "convention", "T", "B", "--check", "*.ts", "("])).toThrow(/valid regular expression/);
    expect(() => parseItemArgs(["--item", "convention", "T", "B", "--check", "", "x"])).toThrow(/check glob/);
    expect(parseItems('[{"kind":"convention","title":"T","body":"B","check":{"glob":"*.py","pattern":"print\\\\("}}]')).toEqual([{ kind: "convention", title: "T", body: "B", check: { glob: "*.py", pattern: "print\\(" } }]);
    // --block after a check marks it blocking; alone it is a usage error.
    expect(parseItemArgs(["--item", "convention", "Use rg", "not grep", "--check", "*.sh", "grep", "--block"])).toEqual([{ kind: "convention", title: "Use rg", body: "not grep", check: { glob: "*.sh", pattern: "grep", block: true } }]);
    expect(() => parseItemArgs(["--item", "convention", "T", "B", "--block"])).toThrow(/--block must follow --check/);
    expect(parseItems('[{"kind":"convention","title":"T","body":"B","check":{"glob":"*.py","pattern":"x","block":true}}]')[0]!.check).toEqual({ glob: "*.py", pattern: "x", block: true });
    expect(parseItems('[{"kind":"convention","title":"T","body":"B","check":{"glob":"*.py","pattern":"x","block":false}}]')[0]!.check).toEqual({ glob: "*.py", pattern: "x" });
    expect(() => parseItems('[{"kind":"convention","title":"T","body":"B","check":{"glob":"*.py","pattern":"x","block":"yes"}}]')).toThrow(/check block/);
  });

  it("takes --applies glob after an item, in arguments and in JSON, and rejects an empty or long one", () => {
    expect(parseItemArgs(["--item", "convention", "Handlers return a Response", "never throw", "--applies", "src/routes/**"])).toEqual([{ kind: "convention", title: "Handlers return a Response", body: "never throw", applies: "src/routes/**" }]);
    expect(parseItemArgs(["--item", "convention", "T", "B", "--check", "*.ts", "x", "--applies", "src/**"])).toEqual([{ kind: "convention", title: "T", body: "B", check: { glob: "*.ts", pattern: "x" }, applies: "src/**" }]);
    expect(() => parseItemArgs(["--item", "convention", "T", "B", "--applies", " "])).toThrow(/applies glob/);
    expect(() => parseItemArgs(["--item", "convention", "T", "B", "--applies", "x".repeat(300)])).toThrow(/applies glob/);
    expect(parseItems('[{"kind":"convention","title":"T","body":"B","applies":"src/**/*.ts"}]')).toEqual([{ kind: "convention", title: "T", body: "B", applies: "src/**/*.ts" }]);
    expect(parseItems('[{"kind":"convention","title":"T","body":"B","applies":""}]')).toEqual([{ kind: "convention", title: "T", body: "B" }]);
  });

  it("writes organization-scope items with no checkout ties and no checkpoint", async () => {
    const calls: { url: string; body: any }[] = [];
    const fetchImpl = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      calls.push({ url: String(input), body: init?.body ? JSON.parse(init.body as string) : undefined });
      return Response.json({ count: 1, superseded: 0 }, { status: 202 });
    });
    const checkpoints = new Checkpoints(dir);
    const repo = orgContext("/repo");
    expect(repo).toEqual({ project: "_org", branch: "org", root: "/repo" });
    const out = await putItems([{ kind: "convention", title: "Use rg", body: "In every repo; see src/x.ts" }], { config: { baseUrl: "https://api.test", token: "tok" }, repo, scope: "org", fetch: fetchImpl as unknown as typeof fetch, checkpoints, exists: () => true, sha: () => "abc" });
    expect(out).toMatchObject({ count: 1, superseded: 0, missing: [], items: [{ kind: "convention", title: "Use rg", refs: [] }] });
    expect(calls[0]?.body).toMatchObject({ project: "_org", branch: "org", items: [{ kind: "convention", refs: [], paths: [] }] });
    expect(calls[0]?.body.items[0].commit_sha).toBeUndefined();
    expect(checkpoints.lastCheckpoint("_org", "org")).toBe(0);
  });

  it("writes upstream items for one package with the range on every item and no checkout ties", async () => {
    const calls: { url: string; body: any }[] = [];
    const fetchImpl = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      calls.push({ url: String(input), body: init?.body ? JSON.parse(init.body as string) : undefined });
      return Response.json({ count: 2, superseded: 0 }, { status: 202 });
    });
    const checkpoints = new Checkpoints(dir);
    expect(upstreamContext("hono@>=4 <5", "/repo")).toEqual({ repo: { project: "_upstream", branch: "hono", root: "/repo" }, range: ">=4 <5" });
    expect(upstreamContext("@scope/pkg@^2", "/repo")).toEqual({ repo: { project: "_upstream", branch: "@scope/pkg", root: "/repo" }, range: "^2" });
    expect(upstreamContext("@scope/pkg", "/repo")).toEqual({ repo: { project: "_upstream", branch: "@scope/pkg", root: "/repo" }, range: "" });
    expect(() => upstreamContext("Not A Package@1", "/repo")).toThrow(/npm package name/);
    const { repo, range } = upstreamContext("hono@>=4 <5", "/repo");
    const drafts = [
      { kind: "gotcha" as const, title: "param() may be undefined", body: "Guard it; see src/x.ts" },
      { kind: "convention" as const, title: "Use c.json", body: "Not new Response." },
    ];
    const out = await putItems(drafts, { config: { baseUrl: "https://api.test", token: "tok" }, repo, scope: "upstream", range, fetch: fetchImpl as unknown as typeof fetch, checkpoints, exists: () => true, sha: () => "abc" });
    expect(out).toMatchObject({ count: 2, missing: [], items: [{ kind: "gotcha", refs: [] }, { kind: "convention", refs: [] }] });
    expect(calls[0]?.body).toMatchObject({ project: "_upstream", branch: "hono", items: [{ kind: "gotcha", range: ">=4 <5", refs: [], paths: [] }, { kind: "convention", range: ">=4 <5" }] });
    expect(calls[0]?.body.items[0].commit_sha).toBeUndefined();
    expect(checkpoints.lastCheckpoint("_upstream", "hono")).toBe(0);
    const receipt = renderReceipt(out, { ...repo, scope: "upstream", range });
    expect(receipt.split("\n")[0]).toBe("Meshpoint wrote 2 items on upstream memory for hono@>=4 <5:");
    expect(renderReceipt(out, { ...repo, scope: "upstream", range: "" }).split("\n")[0]).toBe("Meshpoint wrote 2 items on upstream memory for hono (every version):");
  });

  it("branchItems sends the checkout's dependencies so upstream items come back", async () => {
    const urls: string[] = [];
    const fetchImpl = vi.fn(async (input: string | URL | Request) => {
      urls.push(String(input));
      return Response.json({ project: "p", branch: "master", checkpoint: null, items: [], generated_at: 1, source: "do" });
    });
    await branchItems({ config: { baseUrl: "https://api.test", token: "tok" }, repo: { project: "p", branch: "master", root: dir }, fetch: fetchImpl as unknown as typeof fetch, packages: ["hono@4.6.2", "@scope/util@1.2.7"] });
    expect(new URL(urls[0]!).searchParams.get("packages")).toBe("hono@4.6.2,@scope/util@1.2.7");
    await branchItems({ config: { baseUrl: "https://api.test", token: "tok" }, repo: { project: "p", branch: "master", root: dir }, fetch: fetchImpl as unknown as typeof fetch });
    expect(new URL(urls[1]!).searchParams.get("packages")).toBeNull();
  });

  it("resolves supersedes prefixes against the branch before writing", async () => {
    const calls: { url: string; body: any }[] = [];
    const fetchImpl = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      calls.push({ url, body: init?.body ? JSON.parse(init.body as string) : undefined });
      if (url.includes("/v1/recall")) return Response.json({ project: "p", branch: "master", checkpoint: null, items: [{ id: "abcd1234-x" }, { id: "ef001234-y" }], generated_at: 1, source: "do" });
      return Response.json({ count: 1, superseded: 1 }, { status: 202 });
    });
    const deps = { config: { baseUrl: "https://api.test", token: "tok" }, repo: { project: "p", branch: "master", root: "/repo" }, fetch: fetchImpl as unknown as typeof fetch, checkpoints: new Checkpoints(dir), exists: () => false, sha: () => "" };
    const out = await putItems([{ kind: "decision", title: "t", body: "b", supersedes: ["abcd"], key: "k" }], deps);
    expect(out).toMatchObject({ count: 1, superseded: 1, missing: [] });
    expect(out.items).toHaveLength(1);
    expect(calls.at(-1)?.body.items[0]).toMatchObject({ kind: "decision", key: "k", supersedes: ["abcd1234-x"] });
    await expect(putItems([{ kind: "decision", title: "t", body: "b", supersedes: ["zz"] }], deps)).rejects.toThrow(/no item on master/);
  });

  it("attaches the live session's test evidence to status items written without --evidence", async () => {
    const calls: Array<{ body: { items: Array<{ kind: string; evidence?: string }> } }> = [];
    const fetchImpl = async (_input: string | URL | Request, init?: RequestInit) => {
      calls.push({ body: JSON.parse(init!.body as string) });
      return Response.json({ count: 2, superseded: 0, superseded_ids: [] });
    };
    const deps = { config: { baseUrl: "https://api.test", token: "tok" }, repo: { project: "p", branch: "master", root: "/repo" }, fetch: fetchImpl as unknown as typeof fetch, checkpoints: new Checkpoints(dir), exists: () => false, sha: () => "", evidence: () => "npm test -> 246 passed (14:02)" };
    await putItems([{ kind: "status", title: "refresh done", body: "x" }, { kind: "decision", title: "d", body: "y" }], deps);
    expect(calls[0]?.body.items.map((i) => [i.kind, i.evidence])).toEqual([["status", "npm test -> 246 passed (14:02)"], ["decision", undefined]]);
    await putItems([{ kind: "status", title: "s", body: "x", evidence: "manual" }], deps);
    expect(calls[1]?.body.items[0]?.evidence).toBe("manual");
    await putItems([{ kind: "status", title: "s", body: "x" }], { ...deps, evidence: () => null });
    expect(calls[2]?.body.items[0]).not.toHaveProperty("evidence");
  });

  it("posts items with fresh ids and records the branch checkpoint", async () => {
    const calls: { url: string; body: any }[] = [];
    const fetchImpl = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      calls.push({ url: String(input), body: JSON.parse(init?.body as string) });
      return Response.json({ count: 2 }, { status: 202 });
    });
    const checkpoints = new Checkpoints(dir);
    checkpoints.markCheckpoint("github.com--acme--web", "master", 10);
    const touched = new Touched(dir);
    touched.append("github.com--acme--web", "master", ["src/old.ts"], 5);
    touched.append("github.com--acme--web", "master", ["src/recall.ts", "src/kv.ts"], 20);
    const existing = new Set(["/repo/src/recall.ts", "/repo/package.json"]);
    const out = await putItems(
      [
        { kind: "decision", title: "Use KV for recall", body: "Served from the edge; see src/recall.ts and `package.json`. Not src/missing.ts." },
        { kind: "todo", title: "Add tests", body: "for recall" },
      ],
      {
        config: { baseUrl: "https://api.test", token: "tok" },
        repo: { project: "github.com--acme--web", branch: "master", root: "/repo" },
        checkpoints,
        touched,
        now: () => 42,
        fetch: fetchImpl as unknown as typeof fetch,
        exists: (p) => existing.has(p),
        sha: () => "c".repeat(40),
      },
    );
    expect(out).toMatchObject({ count: 2, missing: ["src/missing.ts"] });
    expect(out.items.map((i) => [i.kind, i.refs])).toEqual([["decision", ["package.json", "src/recall.ts"]], ["todo", []]]);
    expect(calls[0]?.url).toBe("https://api.test/v1/items");
    expect(calls[0]?.body.items.map((i: { id: string }) => i.id)).toHaveLength(2);
    // Refs come from the text; paths are what was edited since the last checkpoint (not src/old.ts).
    expect(calls[0]?.body.items[0]).toMatchObject({ kind: "decision", refs: ["package.json", "src/recall.ts"], paths: ["src/recall.ts", "src/kv.ts"], commit_sha: "c".repeat(40) });
    expect(calls[0]?.body.items[1]).toMatchObject({ kind: "todo", refs: [], paths: ["src/recall.ts", "src/kv.ts"] });
    expect(checkpoints.lastCheckpoint("github.com--acme--web", "master")).toBe(42);
    expect(touched.since("github.com--acme--web", "master", 0)).toEqual([]);
  });

  it("omits commit_sha outside git and confirms by prefix", async () => {
    const calls: { url: string; body: any }[] = [];
    const fetchImpl = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      calls.push({ url, body: init?.body ? JSON.parse(init.body as string) : undefined });
      if (url.includes("/v1/recall")) return Response.json({ project: "p", branch: "master", checkpoint: null, items: [{ id: "abcd1234-x", kind: "fact", title: "Flush cap", body: "`flushMax` is the cap.", refs: ["src/a.ts"] }], generated_at: 1, source: "do" });
      return Response.json({ count: 1, found: true }, { status: 202 });
    });
    const deps = { config: { baseUrl: "https://api.test", token: "tok" }, repo: { project: "p", branch: "master", root: "/repo" }, fetch: fetchImpl as unknown as typeof fetch };
    await putItems([{ kind: "fact", title: "t", body: "b" }], { ...deps, checkpoints: new Checkpoints(dir), exists: () => false, sha: () => "" });
    expect(calls[0]?.body.items[0]).not.toHaveProperty("commit_sha");
    expect(calls[0]?.body.items[0]).toMatchObject({ refs: [], paths: [] });
    expect(await confirmItems(["abcd"], deps)).toEqual({ confirmed: ["abcd1234-x"], pinned: [] });
    expect(calls.at(-1)).toMatchObject({ url: "https://api.test/v1/items/confirm", body: { project: "p", id: "abcd1234-x" } });
    expect(calls.at(-1)?.body).not.toHaveProperty("commit_sha");
    // In a checkout with a commit, the confirm pins the item: anchors derived again from its text at HEAD, with the commit.
    const pinned = await confirmItems(["abcd"], { ...deps, sha: () => "a".repeat(40), exists: () => true, read: () => "export const flushMax = 5;\n" });
    expect(pinned).toEqual({ confirmed: ["abcd1234-x"], pinned: ["abcd1234-x"] });
    expect(calls.at(-1)?.body).toEqual({ project: "p", id: "abcd1234-x", commit_sha: "a".repeat(40), anchors: [{ path: "src/a.ts", text: "flushMax", lines: [1, 1] }] });
  });

  it("names personal memory as a repo context and in the receipt", () => {
    expect(meContext("/repo")).toEqual({ project: "_me", branch: "me", root: "/repo" });
    const out = { count: 1, superseded: 0, missing: [], items: [{ id: "11112222-3333-4444-5555-666677778888", kind: "convention" as const, title: "Terse answers", body: "No preamble.", refs: [] }] };
    expect(renderReceipt(out as any, { ...meContext("/repo"), scope: "me" }).split("\n")[0]).toBe("Meshpoint wrote 1 item on your personal memory (every repository; only you see them):");
  });

  it("retracts a personal item against personal memory, a branch item against the branch", async () => {
    const calls: { url: string; body: any }[] = [];
    const items = [
      { id: "aaaa1111-x", kind: "todo", title: "a", body: "b", branch: "master", created_at: 1, confirmations: 0, retracted: 0, provenance: "" },
      { id: "bbbb2222-y", kind: "convention", title: "b", body: "b", branch: "me", scope: "me", created_at: 1, confirmations: 0, retracted: 0, provenance: "" },
    ];
    const fetchImpl = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      calls.push({ url, body: init?.body ? JSON.parse(init.body as string) : undefined });
      if (url.includes("/v1/recall")) return Response.json({ project: "p", branch: "master", checkpoint: null, items, generated_at: 1, source: "do" });
      return Response.json({ found: true }, { status: 202 });
    });
    const deps = { config: { baseUrl: "https://api.test", token: "tok" }, repo: { project: "p", branch: "master", root: "/repo" }, fetch: fetchImpl as unknown as typeof fetch };
    expect(await retractItems(["aaaa", "bbbb"], deps)).toEqual({ retracted: ["aaaa1111-x", "bbbb2222-y"] });
    expect(calls.filter((c) => c.url.endsWith("/v1/retract")).map((c) => [c.body.project, c.body.id])).toEqual([
      ["p", "aaaa1111-x"],
      ["_me", "bbbb2222-y"],
    ]);
  });

  it("resolves a prefix the branch does not know against every branch of the project", async () => {
    const calls: { url: string; body: any }[] = [];
    const item = (id: string, branch: string) => ({ id, kind: "todo", title: id, body: "b", branch, created_at: 1, confirmations: 0, retracted: 0, provenance: "" });
    const fetchImpl = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      calls.push({ url, body: init?.body ? JSON.parse(init.body as string) : undefined });
      if (url.includes("/v1/recall")) return Response.json({ project: "p", branch: "main", checkpoint: null, items: [item("aaaa1111-x", "main")], generated_at: 1, source: "do" });
      if (url.includes("/v1/items?")) return Response.json({ items: [item("aaaa1111-x", "main"), item("ffff2222-y", "feat"), item("ffff3333-z", "feat")] });
      return Response.json({ found: true }, { status: 202 });
    });
    const deps = { config: { baseUrl: "https://api.test", token: "tok" }, repo: { project: "p", branch: "main", root: "/repo" }, fetch: fetchImpl as unknown as typeof fetch };
    expect(await retractItems(["aaaa", "ffff2"], deps)).toEqual({ retracted: ["aaaa1111-x", "ffff2222-y"] });
    expect(calls.filter((c) => c.url.includes("/v1/items?")).map((c) => c.url)).toEqual(["https://api.test/v1/items?project=p&all=1&limit=2000"]);
    expect(calls.filter((c) => c.url.endsWith("/v1/retract")).map((c) => c.body.id)).toEqual(["aaaa1111-x", "ffff2222-y"]);
    await expect(retractItems(["ffff"], deps)).rejects.toThrow(/matches 2 items/);
    // A prefix the branch knows never reaches the project-wide list.
    calls.length = 0;
    await retractItems(["aaaa"], deps);
    expect(calls.some((c) => c.url.includes("/v1/items?"))).toBe(false);
  });

  it("retracts by unique id prefix against the branch's live items", async () => {
    const calls: { url: string; body: any }[] = [];
    const items = ["aaaa1111-x", "aaaa2222-y", "bbbb3333-z"].map((id) => ({ id, kind: "todo", title: id, body: "b", branch: "master", created_at: 1, confirmations: 0, retracted: 0, provenance: "" }));
    const fetchImpl = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      calls.push({ url, body: init?.body ? JSON.parse(init.body as string) : undefined });
      if (url.includes("/v1/recall")) return Response.json({ project: "p", branch: "master", checkpoint: null, items, generated_at: 1, source: "do" });
      if (url.includes("/v1/items?")) return Response.json({ items });
      return Response.json({ found: true }, { status: 202 });
    });
    const deps = { config: { baseUrl: "https://api.test", token: "tok" }, repo: { project: "p", branch: "master", root: "/repo" }, fetch: fetchImpl as unknown as typeof fetch };
    await expect(retractItems(["aaaa"], deps)).rejects.toThrow(/matches 2 items/);
    await expect(retractItems(["cccc"], deps)).rejects.toThrow(/no item on master or any other branch/);
    expect(await retractItems(["aaaa1", "bbbb"], deps)).toEqual({ retracted: ["aaaa1111-x", "bbbb3333-z"] });
    expect(calls[0]?.url).toContain("fresh=1");
    expect(calls.filter((c) => c.url.endsWith("/v1/retract")).map((c) => c.body.id)).toEqual(["aaaa1111-x", "bbbb3333-z"]);
  });
});

describe("why and blame", () => {
  const base = { branch: "master", created_at: 1_000_000, confirmations: 0, retracted: 0, paths: [], commit_sha: "", state: "live", verified_at: 0, stale_count: 0, key: "", superseded_by: "", confirmed_at: 0 };
  const items = [
    { ...base, id: "aaaa1111-x", kind: "gotcha", title: "Rotated logs", body: "write under var/", refs: ["src/log.ts"], provenance: JSON.stringify({ agent: "github-review", user: "", github: "cmptr", url: "https://github.com/acme/web/pull/3#r1", pr: 3, line: 12 }) },
    { ...base, id: "bbbb2222-y", kind: "decision", title: "Use KV", body: "edge speed", refs: [], paths: ["src/log.ts", "src/kv.ts"], provenance: JSON.stringify({ agent: "cli-ann", user: "u_ann" }), commit_sha: "abcdef0123456789", confirmations: 2, verified_at: 900_000, key: "store" },
    { ...base, id: "cccc3333-z", kind: "fact", title: "Old", body: "gone", refs: ["src/log.ts"], provenance: "{}", state: "superseded", superseded_by: "aaaa1111-x" },
    { ...base, id: "dddd4444-w", kind: "convention", title: "No console.log", body: "use the logger", refs: ["src/other.ts"], provenance: JSON.stringify({ agent: "import:codex", user: "u_bo" }), check: { glob: "src/**", pattern: "console\\.log", block: true } },
  ];
  const deps = () => {
    const fetchImpl = vi.fn(async (input: string | URL | Request) => {
      expect(String(input)).toContain("/v1/recall");
      return Response.json({ project: "p", branch: "master", checkpoint: null, items, generated_at: 1, source: "do" });
    });
    return { config: { baseUrl: "https://api.test", token: "tok" }, repo: { project: "p", branch: "master", root: "/repo" }, fetch: fetchImpl as unknown as typeof fetch };
  };

  it("lists items that name the file, then items written while it was edited, skipping superseded ones", async () => {
    const r = await whyPath("src/log.ts", deps());
    expect(r.path).toBe("src/log.ts");
    expect(r.refs.map((i) => i.id)).toEqual(["aaaa1111-x"]);
    expect(r.edited.map((i) => i.id)).toEqual(["bbbb2222-y"]);
    const text = renderWhy(r, 1_000_000 + 3 * 86_400_000);
    expect(text).toBe(
      [
        "src/log.ts: 2 items on master",
        "- aaaa1111 [gotcha] Rotated logs — write under var/ (@cmptr in a GitHub review, 3d ago)",
        "",
        "Written while this file was being edited:",
        "- bbbb2222 [decision] Use KV — edge speed (u_ann via cli-ann, 3d ago)",
      ].join("\n"),
    );
    expect(renderWhy(await whyPath("./src/none.ts", deps()))).toBe("src/none.ts: no items on master name it or were written while it was being edited.");
  });

  it("blames one item by prefix with its full provenance", async () => {
    await expect(blameItem("zzzz", deps())).rejects.toThrow(/no item on master/);
    const item = await blameItem("bbbb", deps());
    const text = renderBlame(item, 1_000_000 + 2 * 3_600_000);
    expect(text.split("\n")).toEqual([
      "bbbb2222-y [decision] Use KV",
      "edge speed",
      "",
      "by: u_ann via cli-ann",
      "source: agent, the writing agent's own observation",
      "when: 1970-01-01T00:16:40.000Z (2h ago) at abcdef0",
      "branch: master · key store",
      "state: live, 2 confirmations, verified 2h ago",
      "edited then: src/log.ts, src/kv.ts",
    ]);
    const review = renderBlame(await blameItem("aaaa", deps()), 1_000_000);
    expect(review).toContain("by: @cmptr in a GitHub review");
    expect(review).toContain("review: https://github.com/acme/web/pull/3#r1 (PR #3, line 12)");
    const imported = renderBlame(await blameItem("dddd", deps()), 1_000_000);
    expect(imported).toContain("by: imported from codex by u_bo");
    expect(imported).toContain("check: src/** must not match console\\.log (blocks)");
  });

  it("renders the receipt: ids, refs, checks, superseded, held for review, missing refs", () => {
    const where = { project: "github.com--acme--web", branch: "master" };
    const items = [
      { id: "aaaaaaaa-1", kind: "decision" as const, title: "Use KV", refs: ["src/recall.ts"] },
      { id: "bbbbbbbb-2", kind: "status" as const, title: "Halfway", refs: [] },
      { id: "cccccccc-3", kind: "convention" as const, title: "Use rg", refs: [], check: { glob: "**/*.sh", pattern: "grep" } },
    ];
    const plain = renderReceipt({ count: 3, superseded: 1, superseded_ids: ["dddddddd-4"], missing: ["src/gone.ts"], items }, where);
    expect(plain).toBe(
      [
        "Meshpoint wrote 3 items on master of github.com--acme--web:",
        "- aaaaaaaa [decision] Use KV (src/recall.ts)",
        "- bbbbbbbb [status] Halfway",
        "- cccccccc [convention] Use rg check **/*.sh",
        "Superseded 1: dddddddd.",
        "Not found in the checkout, so not linked: src/gone.ts.",
      ].join("\n"),
    );
    // The platform names what it held; the status item in the middle was written.
    const held = renderReceipt({ count: 1, superseded: 0, superseded_ids: [], held: 2, held_ids: ["aaaaaaaa-1", "cccccccc-3"], proposal: "imp_x", url: "https://app.test/projects/p/imports/imp_x", reason: "a convention check changes every teammate's edits", missing: [], items }, where);
    expect(held.split("\n")).toEqual([
      "Meshpoint wrote 1 item on master of github.com--acme--web:",
      "- bbbbbbbb [status] Halfway",
      "Held 2 items for review (a convention check changes every teammate's edits): https://app.test/projects/p/imports/imp_x",
      "- aaaaaaaa [decision] Use KV (src/recall.ts)",
      "- cccccccc [convention] Use rg check **/*.sh",
      "An admin or owner applies them; until then they are not in the team's memory. Tell the user.",
    ]);
    // An older platform names no ids: the held items are taken as the last ones sent.
    const tail = renderReceipt({ count: 2, superseded: 0, held: 1, missing: [], items }, where);
    expect(tail).toContain("Held 1 item for review\n- cccccccc [convention] Use rg check **/*.sh");
    const allHeld = renderReceipt({ count: 0, superseded: 0, held: 1, missing: [], items: [items[0]!] }, { ...where, scope: "org" });
    expect(allHeld.startsWith("Meshpoint held 1 item for review")).toBe(true);
  });
});

describe("shortId", () => {
  it("shortens platform ids to eight characters and keeps readable ids whole", () => {
    expect(shortId("84744c65-9e2f-49c1-a1fc-7ed1ab033793")).toBe("84744c65");
    expect(shortId("gh-review-4770675118")).toBe("gh-review-4770675118");
    expect(shortId("d1")).toBe("d1");
  });

  it("warns in the receipt about a convention whose body gives no reason, and keeps it", () => {
    expect(givesReason("Use the logger from src/log.ts because console lines never reach the drain.")).toBe(true);
    expect(givesReason("Wrap list queries so that deleted rows stay out.")).toBe(true);
    expect(givesReason("Use rg, not grep.")).toBe(false);
    const out = { count: 2, superseded: 0, items: [{ id: "c0nv0001-x", kind: "convention" as const, title: "Use rg", refs: [] }, { id: "c0nv0002-y", kind: "convention" as const, title: "Log through the logger", refs: [] }], missing: [], unreasoned: ["c0nv0001-x"] };
    const receipt = renderReceipt(out, { project: "p", branch: "master" });
    expect(receipt).toContain("[convention] Use rg");
    expect(receipt.split("\n").at(-1)).toBe(`No reason given: ${shortId("c0nv0001-x")}. A convention is followed when it says why; rewrite it with the reason and --supersedes <id>.`);
    const { unreasoned: _ignored, ...reasoned } = out;
    expect(renderReceipt(reasoned, { project: "p", branch: "master" })).not.toContain("No reason");
  });
});
