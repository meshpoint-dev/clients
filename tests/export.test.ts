import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { Item } from "@meshpoint/sdk";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { committedConventions } from "../src/agents-md.js";
import { exportClaudeMemory, indexedItems, INDEX_LINES_MAX, MEMORY_END, MEMORY_START, memoryDir, renderIndexBlock, renderNote } from "../src/export/claude-memory.js";
import { exportKiroMemories, kiroScope, type KiroMemory } from "../src/export/kiro.js";
import { durableItems, exportRules, localRefs, ORG_TITLE, renderAntigravity, renderCopilot, renderCursor, renderJunie, renderKiro, scopedGlobs, scopedItems, UPSTREAM_TITLE } from "../src/export/rules.js";
import { ORG_SECTION, renderBlock, UPSTREAM_SECTION } from "../src/agents-md.js";
import { kiroMemories } from "../src/export/kiro.js";

let root: string;
let home: string;
beforeEach(() => {
  root = mkdtempSync(path.join(tmpdir(), "mp-export-"));
  home = mkdtempSync(path.join(tmpdir(), "mp-home-"));
});
afterEach(() => {
  rmSync(root, { recursive: true, force: true });
  rmSync(home, { recursive: true, force: true });
});

function item(id: string, over: Partial<Item> = {}): Item {
  return { id, branch: "master", kind: "convention", title: `Rule ${id}`, body: `Body ${id}`, created_at: 1, confirmations: 0, retracted: 0, provenance: "", refs: [], paths: [], commit_sha: "", state: "ok", verified_at: 0, stale_count: 0, key: "", superseded_by: "", confirmed_at: 0, ...over };
}

const NOW = 10_000;
const items: Item[] = [
  item("conv0001", { title: "Use rg", body: "Not grep.", created_at: 2 }),
  item("conv0002", { title: "Tests run with vitest", body: "npm test.", created_at: 1, refs: ["package.json"] }),
  item("gotcha01", { kind: "gotcha", title: "D1 rolls back renames", body: "Copy out, drop, create.", refs: ["migrations/0015.sql", "src/stripe.ts"], created_at: 3 }),
  item("gotcha02", { kind: "gotcha", title: "Other repo", body: "Lives elsewhere.", refs: ["github.com--acme--api:src/x.ts"] }),
  item("deci0001", { kind: "decision", title: "Master branch", body: "Not main." }),
  item("fact0001", { kind: "fact", title: "Worker on Cloudflare", body: "One DO per project." }),
  item("todo1", { kind: "todo", title: "Fresh todo", body: "Soon.", created_at: NOW }),
  item("old-todo", { kind: "todo", title: "Old todo", body: "Expired.", created_at: 0 }),
  item("retracted", { retracted: 1 }),
  item("superseded", { state: "superseded" }),
];

describe("selection", () => {
  it("keeps live durable kinds only, oldest first", () => {
    expect(durableItems(items, NOW).map((i) => i.id)).toEqual(["conv0002", "deci0001", "fact0001", "gotcha02", "conv0001", "gotcha01"]);
  });

  it("scopes gotchas and conventions with local refs, and ignores cross-repo refs", () => {
    expect(localRefs(items[3]!)).toEqual([]);
    expect(scopedItems(items, NOW).map((i) => i.id)).toEqual(["conv0002", "gotcha01"]);
    expect(scopedGlobs(scopedItems(items, NOW))).toEqual(["migrations/0015.sql", "package.json", "src/stripe.ts"]);
  });
});

describe("rule files", () => {
  it("renders Cursor rules: an always-on file and a glob-scoped one, every line tagged with its id", () => {
    const [always, scoped] = renderCursor(items, NOW);
    expect(always!.file).toBe(".cursor/rules/meshpoint.mdc");
    expect(always!.text.startsWith("---\nalwaysApply: true\n---\n")).toBe(true);
    expect(always!.text).toContain("- Use rg. Not grep. <!-- mp:conv0001 -->");
    expect(always!.text).toContain("- Tests run with vitest. npm test. (package.json) <!-- mp:conv0002 -->");
    expect(always!.text).not.toContain("gotcha01");
    expect(scoped!.file).toBe(".cursor/rules/meshpoint-files.mdc");
    expect(scoped!.text).toContain("globs: migrations/0015.sql, package.json, src/stripe.ts\nalwaysApply: false");
    expect(scoped!.text).toContain("- D1 rolls back renames. Copy out, drop, create. (migrations/0015.sql, src/stripe.ts) <!-- mp:gotcha01 -->");
  });

  it("renders Copilot and Antigravity frontmatter in their own glob syntax", () => {
    const [cAlways, cScoped] = renderCopilot(items, NOW);
    expect(cAlways!.text.startsWith('---\napplyTo: "**"\n---\n')).toBe(true);
    expect(cScoped!.text).toContain('applyTo: "migrations/0015.sql,package.json,src/stripe.ts"');
    const [aAlways, aScoped] = renderAntigravity(items, NOW);
    expect(aAlways!.text).toContain("trigger: always_on");
    expect(aScoped!.text).toContain('trigger: glob\nglobs: "migrations/0015.sql, package.json, src/stripe.ts"');
  });

  it("renders one Junie file, leaving conventions to AGENTS.md when the block is there", () => {
    const [withConv] = renderJunie(items, { conventionsInAgentsMd: false }, NOW);
    expect(withConv!.file).toBe(".junie/rules/meshpoint.md");
    expect(withConv!.text).toContain("<!-- mp:conv0001 -->");
    expect(withConv!.text).toContain("## What the team knows about these files");
    const [without] = renderJunie(items, { conventionsInAgentsMd: true }, NOW);
    expect(without!.text).not.toContain("<!-- mp:conv0001 -->");
    expect(without!.text).toContain("<!-- mp:gotcha01 -->");
    expect(renderJunie([], { conventionsInAgentsMd: true }, NOW)[0]!.text).toContain("Conventions are in AGENTS.md");
  });

  it("writes, reports unchanged, honours --check, and removes the scoped file once nothing is scoped", () => {
    const first = exportRules("cursor", items, root, { now: NOW });
    expect(first.changed).toEqual([".cursor/rules/meshpoint.mdc", ".cursor/rules/meshpoint-files.mdc"]);
    expect(first.conventions).toBe(2);
    expect(first.scoped).toBe(2);
    expect(exportRules("cursor", items, root, { now: NOW }).changed).toEqual([]);
    const check = exportRules("cursor", items.slice(0, 1), root, { now: NOW, check: true });
    expect(check.changed).toEqual([".cursor/rules/meshpoint.mdc"]);
    expect(check.removed).toEqual([".cursor/rules/meshpoint-files.mdc"]);
    expect(existsSync(path.join(root, ".cursor/rules/meshpoint-files.mdc"))).toBe(true);
    const shrunk = exportRules("cursor", items.slice(0, 1), root, { now: NOW });
    expect(shrunk.removed).toEqual([".cursor/rules/meshpoint-files.mdc"]);
    expect(existsSync(path.join(root, ".cursor/rules/meshpoint-files.mdc"))).toBe(false);
    expect(readFileSync(path.join(root, ".cursor/rules/meshpoint.mdc"), "utf8")).not.toContain("conv0002");
  });

  it("feeds the rule files into session-start deduplication for Cursor and Antigravity", () => {
    exportRules("cursor", items, root, { now: NOW });
    exportRules("antigravity", items, root, { now: NOW });
    expect(committedConventions(root, "cursor")).toEqual({ file: ".cursor/rules/meshpoint.mdc", ids: new Set(["conv0001", "conv0002", "gotcha01"]) });
    expect(committedConventions(root, "antigravity")?.ids.has("gotcha01")).toBe(true);
    expect(committedConventions(root, "codex")).toBeNull();
    writeFileSync(path.join(root, "AGENTS.md"), "# x\n- rule <!-- mp:conv0009 -->\n");
    expect(committedConventions(root, "cursor")).toEqual({ file: "AGENTS.md", ids: new Set(["conv0009", "conv0001", "conv0002", "gotcha01"]) });
    expect(committedConventions(root, "claude-code")).toEqual({ file: "AGENTS.md", ids: new Set(["conv0009"]) });
  });
});

describe("Claude Code auto memory", () => {
  it("derives the directory from the repository root and honours autoMemoryDirectory", () => {
    expect(memoryDir("/home/u/Code/my_repo", home)).toBe(path.join(home, ".claude/projects/-home-u-Code-my-repo/memory"));
    mkdirSync(path.join(home, ".claude"), { recursive: true });
    writeFileSync(path.join(home, ".claude/settings.json"), JSON.stringify({ autoMemoryDirectory: "~/mem" }));
    expect(memoryDir(root, home)).toBe(path.join(home, "mem"));
    mkdirSync(path.join(root, ".claude"), { recursive: true });
    writeFileSync(path.join(root, ".claude/settings.json"), JSON.stringify({ autoMemoryDirectory: "/abs/project-mem" }));
    expect(memoryDir(root, home)).toBe("/abs/project-mem");
    writeFileSync(path.join(root, ".claude/settings.local.json"), JSON.stringify({ autoMemoryDirectory: "relative/ignored" }));
    expect(memoryDir(root, home)).toBe("/abs/project-mem");
  });

  it("renders a note with frontmatter, body and provenance line", () => {
    const text = renderNote(items[2]!, { project: "github.com--acme--api", branch: "master" });
    expect(text.startsWith("---\nname: meshpoint-gotcha01\ndescription: \"D1 rolls back renames\"\nmetadata:\n  type: feedback\n  meshpoint: gotcha01\n---\n")).toBe(true);
    expect(text).toContain("# D1 rolls back renames\n\nCopy out, drop, create.\n");
    expect(text).toContain("Gotcha from the team's Meshpoint memory for github.com--acme--api on master, written 1970-01-01. Files: migrations/0015.sql, src/stripe.ts.");
    expect(renderNote(items[4]!, { project: "p", branch: "b" })).toContain("type: project");
  });

  it("orders the index by kind then newest and caps it", () => {
    const many = Array.from({ length: INDEX_LINES_MAX + 5 }, (_, n) => item(`fact${String(n).padStart(4, "0")}`, { kind: "fact", created_at: n }));
    const { kept, dropped } = indexedItems([...many, items[0]!, items[2]!], NOW);
    expect(kept.length).toBe(INDEX_LINES_MAX);
    expect(dropped).toBe(7);
    expect(kept[0]!.id).toBe("conv0001");
    expect(kept[1]!.id).toBe("gotcha01");
    expect(kept[2]!.id).toBe(`fact${String(INDEX_LINES_MAX + 4).padStart(4, "0")}`);
  });

  it("writes notes and the index block, keeps Claude's own lines, removes stale notes", () => {
    const dir = memoryDir(root, home);
    mkdirSync(dir, { recursive: true });
    writeFileSync(path.join(dir, "MEMORY.md"), "- [Mine](mine.md) — keep\n");
    writeFileSync(path.join(dir, "meshpoint-old.md"), "stale");
    const ctx = { root, project: "github.com--acme--api", branch: "master" };
    const out = exportClaudeMemory(items, ctx, { now: NOW, home });
    expect(out).toMatchObject({ dir, notes: 6, dropped: 0, written: 6, removed: 1, indexChanged: true });
    expect(existsSync(path.join(dir, "meshpoint-old.md"))).toBe(false);
    const index = readFileSync(path.join(dir, "MEMORY.md"), "utf8");
    expect(index.startsWith("- [Mine](mine.md) — keep\n\n" + MEMORY_START)).toBe(true);
    expect(index).toContain("- [Use rg](meshpoint-conv0001.md) — convention: Not grep.");
    expect(index.trimEnd().endsWith(MEMORY_END)).toBe(true);
    expect(index.indexOf(MEMORY_START)).toBe(index.lastIndexOf(MEMORY_START));
    expect(exportClaudeMemory(items, ctx, { now: NOW, home })).toMatchObject({ written: 0, removed: 0, indexChanged: false });
    const check = exportClaudeMemory(items.slice(0, 1), ctx, { now: NOW, home, check: true });
    expect(check).toMatchObject({ notes: 1, removed: 5, written: 0, indexChanged: true });
    expect(existsSync(path.join(dir, "meshpoint-gotcha01.md"))).toBe(true);
  });
});

describe("Kiro", () => {
  it("renders steering files with front matter first and a pattern list", () => {
    const [always, scoped] = renderKiro(items, NOW);
    expect(always!.file).toBe(".kiro/steering/meshpoint.md");
    expect(always!.text.startsWith("---\ninclusion: always\n---\n")).toBe(true);
    expect(scoped!.text.startsWith('---\ninclusion: fileMatch\nfileMatchPattern: ["migrations/0015.sql", "package.json", "src/stripe.ts"]\n---\n')).toBe(true);
  });

  it("maps the project id to a repo scope and refuses projects without a remote", () => {
    expect(kiroScope("github.com--acme--api")).toBe("repo:github.com/acme/api");
    expect(kiroScope("smoke-test")).toBeNull();
    expect(() => exportKiroMemories(items, { project: "smoke-test" }, { home })).toThrow(/git remote/);
  });

  it("writes one SEMANTIC line per durable item with unique clipped titles", () => {
    const long = item("longtitle", { title: "x".repeat(80), body: "y".repeat(300), refs: ["src/a.ts"] });
    const dup = item("duplicat", { title: "Use rg", body: "Again." });
    const out = exportKiroMemories([...items, long, dup], { project: "github.com--acme--api" }, { now: NOW, home });
    expect(out.file).toBe(path.join(home, ".kiro", "meshpoint-github.com--acme--api.jsonl"));
    expect(out.memories).toBe(8);
    const lines = readFileSync(out.file, "utf8").trimEnd().split("\n").map((l) => JSON.parse(l) as KiroMemory);
    expect(lines.every((l) => l.memoryType === "SEMANTIC" && l.scope === "repo:github.com/acme/api")).toBe(true);
    expect(lines.every((l) => Object.keys(l).join() === "memoryType,scope,title,summary,content")).toBe(true);
    const titles = lines.map((l) => l.title);
    expect(titles).toContain("Use rg");
    expect(titles).toContain("Use rg (2)");
    expect(titles.find((t) => t.startsWith("xxx"))!.length).toBe(60);
    const big = lines.find((l) => l.title.startsWith("xxx"))!;
    expect(big.summary.length).toBe(250);
    expect(big.content).toContain("Files: src/a.ts. (convention, Meshpoint item longtitle)");
    expect(exportKiroMemories([...items, long, dup], { project: "github.com--acme--api" }, { now: NOW, home }).changed).toBe(false);
  });

  it("carries organization-scope items under their own heading in every export, never file-scoped", () => {
    const own = item("conv0001", { refs: ["src/a.ts"], body: "Own rule on src/a.ts" });
    const org = item("orgc0001", { scope: "org", title: "Use rg", body: "In every repository; src/a.ts is not a ref here", refs: ["src/a.ts"] });
    const items = [own, org];
    expect(scopedItems(items, 10).map((i) => i.id)).toEqual(["conv0001"]);
    for (const file of [renderCursor(items, 10)[0]!, renderCopilot(items, 10)[0]!, renderAntigravity(items, 10)[0]!, renderKiro(items, 10)[0]!, renderJunie(items, { conventionsInAgentsMd: false }, 10)[0]!]) {
      const ownAt = file.text.indexOf("mp:conv0001");
      const headingAt = file.text.indexOf(`## ${ORG_TITLE}`);
      const orgAt = file.text.indexOf("mp:orgc0001");
      expect(ownAt).toBeGreaterThan(0);
      expect(headingAt).toBeGreaterThan(ownAt);
      expect(orgAt).toBeGreaterThan(headingAt);
    }
    expect(renderCursor([org], 10)[0]!.text).toContain("No conventions recorded for this repository yet.");
    expect(renderCursor([org], 10)).toHaveLength(1);
    const block = renderBlock([own, org]);
    expect(block.indexOf(ORG_SECTION)).toBeGreaterThan(block.indexOf("mp:conv0001"));
    expect(block.indexOf("mp:orgc0001")).toBeGreaterThan(block.indexOf(ORG_SECTION));
    expect(renderBlock([org])).toContain("No conventions recorded for this repository yet.");
    expect(renderNote(org, { project: "github.com--acme--api", branch: "main" })).toContain("for every repository of the organization");
    expect(kiroMemories([own, org], "repo:github.com/acme/api", 10).map((m) => m.scope)).toEqual(["repo:github.com/acme/api", "Global"]);
  });

  it("carries upstream items under a Dependencies heading named by the installed version, never file-scoped", () => {
    const own = item("conv0001", { refs: ["src/a.ts"], body: "Own rule on src/a.ts" });
    const org = item("orgc0001", { scope: "org", title: "Use rg", body: "Everywhere" });
    const up = item("upst0001", { scope: "upstream", title: "Use c.json", body: "Not new Response; src/a.ts is not a ref here", refs: ["src/a.ts"], package: "hono@4.6.2", range: ">=4 <5" });
    const items = [own, org, up];
    expect(scopedItems(items, 10).map((i) => i.id)).toEqual(["conv0001"]);
    for (const file of [renderCursor(items, 10)[0]!, renderCopilot(items, 10)[0]!, renderAntigravity(items, 10)[0]!, renderKiro(items, 10)[0]!, renderJunie(items, { conventionsInAgentsMd: false }, 10)[0]!]) {
      const orgAt = file.text.indexOf("mp:orgc0001");
      const headingAt = file.text.indexOf(`## ${UPSTREAM_TITLE}`);
      expect(headingAt).toBeGreaterThan(orgAt);
      expect(file.text).toContain("- hono@4.6.2: Use c.json. Not new Response; src/a.ts is not a ref here <!-- mp:upst0001 -->");
    }
    expect(renderCursor([up], 10)[0]!.text).toContain("No conventions recorded for this repository yet.");
    const block = renderBlock(items);
    expect(block.indexOf(UPSTREAM_SECTION)).toBeGreaterThan(block.indexOf(ORG_SECTION));
    expect(block).toContain("- hono@4.6.2: Use c.json. Not new Response; src/a.ts is not a ref here <!-- mp:upst0001 -->");
    expect(renderNote(up, { project: "github.com--acme--api", branch: "main" })).toContain("for the dependency hono@4.6.2");
    const index = renderIndexBlock([own, up], { project: "github.com--acme--api", branch: "main" });
    expect(index.indexOf("Dependencies (from the lockfile):")).toBeGreaterThan(index.indexOf("conv0001"));
    expect(index).toContain("— hono@4.6.2 convention:");
    expect(kiroMemories([up], "repo:github.com/acme/api", 10)[0]!.content).toContain("for the dependency hono@4.6.2)");
  });
});
