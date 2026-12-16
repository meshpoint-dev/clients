import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import type { Item, Kind } from "@meshpoint/sdk";
import { applyBlock } from "../agents-md.js";
import { durableItems, localRefs, oneLine } from "./rules.js";

// The branch's durable items as notes in Claude Code's auto-memory directory: one topic file per
// item plus a marked block of index lines in MEMORY.md, which Claude Code loads at session start.
// Codex's `/import` reads the same directory, so this is the route into Codex memories too. The
// directory is machine-local and never committed; a rerun replaces every note Meshpoint wrote.

export const MEMORY_START = "<!-- meshpoint:memory start -->";
export const MEMORY_END = "<!-- meshpoint:memory end -->";
export const NOTE_PREFIX = "meshpoint-";
// MEMORY.md loads its first 200 lines; Claude's own notes need room too.
export const INDEX_LINES_MAX = 80;
const INDEX_SUMMARY_CHARS = 110;
const KIND_ORDER: readonly Kind[] = ["convention", "gotcha", "decision", "fact"];

// Claude Code keys the directory on the repository root with every non-alphanumeric character
// replaced by `-`; `autoMemoryDirectory` in any settings file moves it (absolute or `~/` paths).
export function memoryDir(root: string, home = homedir()): string {
  for (const rel of [".claude/settings.local.json", ".claude/settings.json"]) {
    const set = configured(path.join(root, rel), home);
    if (set) return set;
  }
  const user = configured(path.join(home, ".claude", "settings.json"), home);
  if (user) return user;
  return path.join(home, ".claude", "projects", root.replace(/[^A-Za-z0-9]/g, "-"), "memory");
}

function configured(file: string, home: string): string | null {
  try {
    const v = (JSON.parse(readFileSync(file, "utf8")) as { autoMemoryDirectory?: unknown }).autoMemoryDirectory;
    if (typeof v !== "string") return null;
    if (v.startsWith("~/")) return path.join(home, v.slice(2));
    return path.isAbsolute(v) ? v : null;
  } catch {
    return null;
  }
}

// Conventions and gotchas are things the team told agents; decisions and facts describe the project.
function noteType(kind: Kind): "feedback" | "project" {
  return kind === "convention" || kind === "gotcha" ? "feedback" : "project";
}

function yaml(s: string): string {
  return JSON.stringify(oneLine(s));
}

export function noteFile(i: Item): string {
  return `${NOTE_PREFIX}${i.id}.md`;
}

export function renderNote(i: Item, ctx: { project: string; branch: string }): string {
  const refs = localRefs(i);
  const written = new Date(i.created_at).toISOString().slice(0, 10);
  return [
    "---",
    `name: ${NOTE_PREFIX}${i.id}`,
    `description: ${yaml(i.title)}`,
    "metadata:",
    `  type: ${noteType(i.kind)}`,
    `  meshpoint: ${i.id}`,
    "---",
    "",
    `# ${oneLine(i.title)}`,
    "",
    i.body.trim(),
    "",
    `${i.kind[0]!.toUpperCase()}${i.kind.slice(1)} from the team's Meshpoint memory ${i.scope === "org" ? "for every repository of the organization" : i.scope === "upstream" ? `for the dependency ${i.package ?? i.branch}` : `for ${ctx.project} on ${ctx.branch}`}, written ${written}.${refs.length > 0 ? ` Files: ${refs.join(", ")}.` : ""} Kept by \`meshpoint export claude-memory\`; change it in Meshpoint, not here.`,
    "",
  ].join("\n");
}

// Newest first within each kind, conventions before gotchas before decisions before facts, capped.
export function indexedItems(items: readonly Item[], now = Date.now()): { kept: Item[]; dropped: number } {
  const durable = durableItems(items, now);
  const ordered = KIND_ORDER.flatMap((k) => durable.filter((i) => i.kind === k).sort((a, b) => b.created_at - a.created_at || (a.id < b.id ? -1 : 1)));
  return { kept: ordered.slice(0, INDEX_LINES_MAX), dropped: Math.max(0, ordered.length - INDEX_LINES_MAX) };
}

export function renderIndexBlock(items: readonly Item[], ctx: { project: string; branch: string }): string {
  const lines = [MEMORY_START, `<!-- Team memory for ${ctx.project} on ${ctx.branch}, kept by \`meshpoint export claude-memory\`. Change items in Meshpoint, not here. -->`];
  if (items.length === 0) lines.push("- Meshpoint: no durable team items on this branch yet.");
  const line = (i: Item) => {
    const summary = oneLine(i.body);
    return `- [${oneLine(i.title)}](${noteFile(i)}) — ${i.scope === "org" ? "organization " : i.scope === "upstream" ? `${i.package ?? i.branch} ` : ""}${i.kind}: ${summary.length > INDEX_SUMMARY_CHARS ? `${summary.slice(0, INDEX_SUMMARY_CHARS - 1).trimEnd()}…` : summary}`;
  };
  for (const i of items.filter((i) => i.scope !== "upstream")) lines.push(line(i));
  // Items about dependencies close the block under their own heading, named by the installed version.
  const upstream = items.filter((i) => i.scope === "upstream");
  if (upstream.length > 0) lines.push(`Dependencies (from the lockfile):`);
  for (const i of upstream) lines.push(line(i));
  lines.push(MEMORY_END);
  return lines.join("\n");
}

export interface MemoryExportOutcome {
  dir: string;
  notes: number;
  dropped: number;
  written: number;
  removed: number;
  indexChanged: boolean;
}

export function exportClaudeMemory(items: readonly Item[], ctx: { root: string; project: string; branch: string }, opts: { check?: boolean; now?: number; home?: string } = {}): MemoryExportOutcome {
  const dir = memoryDir(ctx.root, opts.home);
  const check = opts.check ?? false;
  const { kept, dropped } = indexedItems(items, opts.now);
  const wanted = new Map(kept.map((i) => [noteFile(i), renderNote(i, ctx)] as const));
  let written = 0;
  let removed = 0;
  const existingNotes = existsSync(dir) ? readdirSync(dir).filter((f) => f.startsWith(NOTE_PREFIX) && f.endsWith(".md")) : [];
  for (const f of existingNotes) {
    if (wanted.has(f)) continue;
    removed += 1;
    if (!check) rmSync(path.join(dir, f));
  }
  for (const [f, text] of wanted) {
    const abs = path.join(dir, f);
    if (existsSync(abs) && readFileSync(abs, "utf8") === text) continue;
    written += 1;
    if (!check) {
      mkdirSync(dir, { recursive: true });
      writeFileSync(abs, text);
    }
  }
  const indexPath = path.join(dir, "MEMORY.md");
  const existing = existsSync(indexPath) ? readFileSync(indexPath, "utf8") : null;
  const next = applyBlock(existing ?? "", renderIndexBlock(kept, ctx), [MEMORY_START, MEMORY_END]);
  const indexChanged = next !== existing;
  if (indexChanged && !check) {
    mkdirSync(dir, { recursive: true });
    writeFileSync(indexPath, next);
  }
  return { dir, notes: kept.length, dropped, written, removed, indexChanged };
}
