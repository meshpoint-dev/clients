import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { Item } from "@meshpoint/sdk";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { Detail } from "../src/verify.js";
import { budgetLine, instructionFiles, instructionTokens, itemsForFile, PRECEDENCE_LINE, renderEditNotice, renderImportNudge, SessionCache } from "../src/context.js";

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), "mp-ctx-"));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

function item(id: string, over: Partial<Item>): Item {
  return { id, branch: "master", kind: "gotcha", title: id, body: "b", created_at: 1, confirmations: 0, retracted: 0, provenance: "", refs: [], paths: [], commit_sha: "", state: "ok", verified_at: 0, stale_count: 0, key: "", superseded_by: "", confirmed_at: 0, ...over };
}

describe("edit context", () => {
  it("picks items naming the file by ref or path, of biting kinds, not dropped or locally stale, two at most, ranked", () => {
    const items = [
      item("fact", { kind: "fact", refs: ["src/a.ts"] }),
      item("todo", { kind: "todo", refs: ["src/a.ts"] }),
      item("g-old", { kind: "gotcha", refs: ["src/a.ts"], created_at: 1 }),
      item("g-new", { kind: "gotcha", refs: ["src/a.ts"], created_at: 2 }),
      item("d", { kind: "decision", paths: ["src/a.ts"] }),
      item("dropped", { kind: "decision", refs: ["src/a.ts"], state: "dropped" }),
      item("stale", { kind: "decision", refs: ["src/a.ts"] }),
      item("retracted", { kind: "decision", refs: ["src/a.ts"], retracted: 1 }),
      item("superseded", { kind: "decision", refs: ["src/a.ts"], state: "superseded", superseded_by: "d" }),
      item("other", { kind: "gotcha", refs: ["src/b.ts"] }),
    ];
    expect(itemsForFile(items, new Map([["stale", { verdict: "stale" }]]), "src/a.ts", 10).map((i) => i.id)).toEqual(["d", "g-new"]);
    expect(itemsForFile(items, new Map(), "src/none.ts")).toEqual([]);
  });

  it("lists items whose applies glob matches the file first, two at most, on top of the file's own two", () => {
    const items = [
      item("g", { kind: "gotcha", refs: ["src/routes/a.ts"] }),
      item("d", { kind: "decision", refs: ["src/routes/a.ts"] }),
      item("c-old", { kind: "convention", applies: "src/routes/**", created_at: 1 }),
      item("c-new", { kind: "convention", applies: "src/routes/**", created_at: 2 }),
      item("c-third", { kind: "convention", applies: "src/**/*.ts", created_at: 0 }),
      item("elsewhere", { kind: "convention", applies: "docs/**" }),
      item("fact", { kind: "fact", applies: "src/**" }),
      item("gone", { kind: "convention", applies: "src/**", retracted: 1 }),
    ];
    expect(itemsForFile(items, new Map(), "src/routes/a.ts", 10).map((i) => i.id)).toEqual(["c-new", "c-old", "d", "g"]);
    expect(itemsForFile(items, new Map(), "src/other.ts", 10).map((i) => i.id)).toEqual(["c-third"]);
    expect(itemsForFile(items, new Map(), "docs/x.md", 10).map((i) => i.id)).toEqual(["elsewhere"]);
  });

  it("says a working teammate is editing the file now, and a blocked one is waiting", () => {
    const now = 1_700_000_000_000;
    const working = { agent: "codex", user: "alice", branch: "feature/x", paths: ["src/a.ts"], updated_at: now - 10_000, state: "working" as const, since: now - 60_000 };
    expect(renderEditNotice("src/a.ts", [], [working], now)).toContain("- alice's codex is editing this file now on feature/x.");
    expect(renderEditNotice("src/a.ts", [], [{ ...working, updated_at: now - 180_000 }], now)).toContain("- alice's codex edited this file 3m ago on feature/x and is still working there.");
    expect(renderEditNotice("src/a.ts", [], [{ ...working, state: "blocked" }], now)).toContain("- alice's codex edited this file just now on feature/x and is waiting on a permission prompt.");
    expect(renderEditNotice("src/a.ts", [], [{ ...working, state: "idle", updated_at: now - 120_000 }], now)).toContain("- alice's codex edited this file 2m ago on feature/x.");
  });

  it("says who changed the file and moved on, after presence and before the items", () => {
    const now = 1_700_000_000_000;
    const change = { agent: "codex", user: "bob", branch: "feature/y", path: "src/a.ts", symbols: ["parseToken"], at: now - 720_000, status: "retry budget moved to config" };
    const text = renderEditNotice("src/a.ts", [], [], now, [], new Map(), null, [change]);
    expect(text.split("\n")).toEqual(["Meshpoint, src/a.ts:", '- bob\'s codex changed `parseToken` in this file 12m ago on feature/y (status: "retry budget moved to config"; not committed); read the current shape before relying on what you remember of it.']);
    expect(renderEditNotice("src/a.ts", [], [], now, [], new Map(), null, [])).toBe("");
  });

  it("leads with a teammate's claim on the file, and says how long it has left", () => {
    const now = 1_700_000_000_000;
    const claim = { item_id: "t1aaaaaa", title: "Move retry budget to config", kind: "todo" as const, user: "alice", agent: "claude-code", session: "s1", branch: "feature/retry", started_at: now - 25 * 60_000, renewed_at: now - 3 * 60_000, paths: ["src/a.ts"], lapses_at: now + 117 * 60_000, block: false };
    const text = renderEditNotice("src/a.ts", [], [], now, [], new Map(), claim);
    expect(text).toBe(`Meshpoint, src/a.ts:\n- Claimed: alice's claude-code is working on "Move retry budget to config" ([todo] t1aaaaaa) and holds this file since 25m ago; last activity 3m ago; the claim lapses in 1h 57m without activity. Coordinate with them before changing it, or wait.`);
  });

  it("renders the notice with presence first and nothing when empty", () => {
    const now = 1_000_000;
    const text = renderEditNotice("src/a.ts", [item("g", { title: "Watch the lock", body: "It is held across awaits." })], [{ agent: "codex", user: "alice", branch: "feature/x", paths: ["src/a.ts"], updated_at: now - 150_000, state: "idle", since: now - 150_000 }], now);
    expect(text).toBe(`Meshpoint, src/a.ts:\n- alice's codex edited this file 2m ago on feature/x.\n- [gotcha] Watch the lock: It is held across awaits.\n${PRECEDENCE_LINE}`);
    expect(renderEditNotice("src/a.ts", [], [], now)).toBe("");
    expect(renderEditNotice("src/a.ts", [item("h", { kind: "decision", title: "KV", body: "Edge.", pending: "imp_1" })], [], now)).toBe(`Meshpoint, src/a.ts:\n- [decision] KV: Edge. (held for review; not yet the team's)\n${PRECEDENCE_LINE}`);
  });

  it("caches recall per session, notices a file once, and nudges import once per branch", () => {
    const cache = new SessionCache(dir);
    expect(cache.loadRecall("s1")).toBeNull();
    cache.saveRecall("s1", { project: "p", branch: "master", items: [item("x", {})], verdicts: { x: "verified" }, at: 1 });
    expect(cache.loadRecall("s1")?.items.map((i) => i.id)).toEqual(["x"]);
    expect(cache.firstEdit("s1", "src/a.ts")).toBe(true);
    expect(cache.firstEdit("s1", "src/a.ts")).toBe(false);
    expect(cache.firstEdit("s1", "src/b.ts")).toBe(true);
    expect(cache.firstEdit("s2", "src/a.ts")).toBe(true);
    cache.forget("s1");
    expect(cache.loadRecall("s1")).toBeNull();
    expect(cache.firstEdit("s1", "src/a.ts")).toBe(true);
    expect(cache.firstImportNudge("p", "master")).toBe(true);
    expect(cache.firstImportNudge("p", "master")).toBe(false);
    expect(cache.firstImportNudge("p", "feature")).toBe(true);
  });

  it("lists tracked instruction files and renders the nudge", () => {
    expect(instructionFiles(() => "CLAUDE.md\n.cursor/rules/testing.mdc\n\n")).toEqual(["CLAUDE.md", ".cursor/rules/testing.mdc"]);
    expect(instructionFiles(() => null)).toEqual([]);
    expect(instructionFiles(() => "")).toEqual([]);
    expect(renderImportNudge(["CLAUDE.md"])).toContain("Run the meshpoint-import skill once");
  });
});

describe("budget line", () => {
  it("names the inject cost and each instruction file", () => {
    expect(budgetLine(14, 1900, [{ file: "CLAUDE.md", tokens: 4200 }, { file: "AGENTS.md", tokens: 800 }])).toBe("Budget: 14 items, ~1,900 tokens; CLAUDE.md ~4,200 tokens, AGENTS.md ~800 tokens.");
    expect(budgetLine(1, 120, [])).toBe("Budget: 1 item, ~120 tokens.");
  });
  it("measures instruction files that exist and skips the rest", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "mp-budget-"));
    writeFileSync(path.join(dir, "CLAUDE.md"), "x".repeat(401));
    expect(instructionTokens(dir, ["CLAUDE.md", "AGENTS.md"])).toEqual([{ file: "CLAUDE.md", tokens: 101 }]);
    rmSync(dir, { recursive: true, force: true });
  });
});

describe("stale items at the edit", async () => {
  const { itemsForFile, renderEditNotice, staleForFile, verdictSuffix } = await import("../src/context.js");
  const base = { branch: "master", body: "b", created_at: 5, confirmations: 0, retracted: 0, provenance: "", paths: [], commit_sha: "", state: "ok" as const, verified_at: 0, stale_count: 0, key: "", superseded_by: "", confirmed_at: 0 };
  const items = [
    { ...base, id: "s1", kind: "fact" as const, title: "Old quote", refs: ["src/a.ts"] },
    { ...base, id: "s2", kind: "todo" as const, title: "Old todo", refs: ["src/a.ts"], created_at: 9 },
    { ...base, id: "ok", kind: "gotcha" as const, title: "Fine", refs: ["src/a.ts"] },
    { ...base, id: "s3", kind: "fact" as const, title: "Elsewhere", refs: ["src/b.ts"] },
  ];
  const verdicts = new Map<string, Detail>([
    ["s1", { verdict: "stale" }],
    ["s2", { verdict: "stale" }],
    ["s3", { verdict: "stale" }],
    ["ok", { verdict: "verified" }],
  ]);

  it("lists stale items naming the file, newest first, of any kind; a gone quote outranks a changed line", () => {
    expect(staleForFile(items, verdicts, "src/a.ts", 10).map((i) => i.id)).toEqual(["s2", "s1"]);
    expect(staleForFile(items, new Map(), "src/a.ts", 10)).toEqual([]);
    const changed = new Map<string, Detail>([
      ["s1", { verdict: "stale", note: "quoted `a` no longer in src/a.ts" }],
      ["s2", { verdict: "suspect", note: "the line holding `b` in src/a.ts changed since", line: "const b = 2;" }],
      ["ok", { verdict: "suspect", note: "src/old.ts moved to src/a.ts" }],
    ]);
    expect(staleForFile(items, changed, "src/a.ts", 10).map((i) => i.id)).toEqual(["s1", "s2"]);
    expect(itemsForFile(items, changed, "src/a.ts", 10).map((i) => i.id)).toEqual(["ok"]);
  });

  it("says why an item is stale or suspect and how to fix it", () => {
    const details = new Map([
      ["s1", { verdict: "stale" as const, note: "quoted `oldName` no longer in src/a.ts" }],
      ["ok", { verdict: "suspect" as const, note: "the line holding `x` in src/a.ts changed since" }],
      ["s2", { verdict: "stale" as const }],
    ]);
    expect(verdictSuffix("s1", details)).toBe("");
    expect(verdictSuffix("ok", details)).toBe(" (? the line holding `x` in src/a.ts changed since)");
    expect(verdictSuffix("s2", details)).toBe("");
    expect(renderEditNotice("src/a.ts", [items[0]!, items[2]!, items[1]!], [], 10, [], details)).toBe(
      `Meshpoint, src/a.ts:\n- Possibly stale, quoted \`oldName\` no longer in src/a.ts: [fact] Old quote: b Verify, then retract s1 or write the corrected item with --supersedes s1.\n- [gotcha] Fine: b (? the line holding \`x\` in src/a.ts changed since)\n- [todo] Old todo: b\n${PRECEDENCE_LINE}`,
    );
  });

  it("leads with the platform's revert reason where this checkout reached no verdict, and drops it once it did", () => {
    const reverted = { ...base, id: "rv", kind: "decision" as const, title: "Use KV", refs: ["src/a.ts"], commit_sha: "b".repeat(40), state: "suspect" as const, state_note: "reverted by acme/web#13" };
    const none = new Map<string, Detail>();
    expect(staleForFile([reverted, ...items], none, "src/a.ts", 10).map((i) => i.id)).toEqual(["rv"]);
    expect(itemsForFile([reverted, ...items], none, "src/a.ts", 10).map((i) => i.id)).not.toContain("rv");
    expect(renderEditNotice("src/a.ts", [reverted], [], 10, [], none)).toBe(
      `Meshpoint, src/a.ts:\n- Possibly stale, reverted by acme/web#13: [decision] Use KV: b Verify, then confirm rv if it still holds, else retract rv or write the corrected item with --supersedes rv.\n${PRECEDENCE_LINE}`,
    );
    const verified = new Map<string, Detail>([["rv", { verdict: "verified" }]]);
    expect(staleForFile([reverted], verified, "src/a.ts", 10)).toEqual([]);
    expect(renderEditNotice("src/a.ts", [reverted], [], 10, [], verified)).toBe(`Meshpoint, src/a.ts:\n- [decision] Use KV: b\n${PRECEDENCE_LINE}`);
  });
});
