import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import type { Item } from "@meshpoint/sdk";
import { durableItems, localRefs, oneLine } from "./rules.js";

// The branch's durable items as a Kiro memory import file: JSON Lines, one SEMANTIC memory per
// item, scoped to the repository by its remote (`repo:<host>/<owner>/<name>`). Kiro reads the file
// through `/memories` -> import -> From a file, checks every line, and skips duplicates by title, so
// a rerun after new items adds only the new ones. Kiro CLI 3.9 or later.

export const KIRO_TITLE_CHARS = 60;
export const KIRO_SUMMARY_CHARS = 250;
export const KIRO_CONTENT_CHARS = 2000;
export const KIRO_LINES_MAX = 1000;

export interface KiroMemory {
  memoryType: "SEMANTIC";
  scope: string;
  title: string;
  summary: string;
  content: string;
}

// `github.com--acme--api` becomes `repo:github.com/acme/api`; a project without a remote has no
// Kiro scope, and Kiro refuses repository knowledge without one.
export function kiroScope(project: string): string | null {
  const parts = project.split("--");
  if (parts.length < 3 || parts.some((p) => p.length === 0)) return null;
  return `repo:${parts[0]}/${parts.slice(1).join("/")}`;
}

function clip(s: string, max: number): string {
  return s.length <= max ? s : `${s.slice(0, max - 1).trimEnd()}…`;
}

function uniqueTitle(title: string, taken: Set<string>): string {
  const base = clip(oneLine(title), KIRO_TITLE_CHARS);
  let t = base;
  for (let n = 2; taken.has(t.toLowerCase()); n += 1) t = `${clip(base, KIRO_TITLE_CHARS - ` (${n})`.length)} (${n})`;
  taken.add(t.toLowerCase());
  return t;
}

export function kiroMemories(items: readonly Item[], scope: string, now = Date.now()): KiroMemory[] {
  const taken = new Set<string>();
  return durableItems(items, now)
    .slice(0, KIRO_LINES_MAX)
    .map((i) => {
      const refs = localRefs(i);
      const body = i.body.trim();
      const content = `${oneLine(i.title)}. ${body}${refs.length > 0 ? ` Files: ${refs.join(", ")}.` : ""} (${i.kind}, Meshpoint item ${i.id}${i.scope === "upstream" ? `, for the dependency ${i.package ?? i.branch}` : ""})`;
      return { memoryType: "SEMANTIC" as const, scope: i.scope === "org" ? "Global" : scope, title: uniqueTitle(i.title, taken), summary: clip(oneLine(body) || oneLine(i.title), KIRO_SUMMARY_CHARS), content: clip(content, KIRO_CONTENT_CHARS) };
    });
}

export function renderKiroJsonl(memories: readonly KiroMemory[]): string {
  return memories.map((m) => JSON.stringify(m)).join("\n") + (memories.length > 0 ? "\n" : "");
}

export function kiroFile(project: string, home = homedir()): string {
  return path.join(home, ".kiro", `meshpoint-${project}.jsonl`);
}

export interface KiroExportOutcome {
  file: string;
  memories: number;
  changed: boolean;
}

export function exportKiroMemories(items: readonly Item[], ctx: { project: string }, opts: { file?: string; check?: boolean; now?: number; home?: string } = {}): KiroExportOutcome {
  const scope = kiroScope(ctx.project);
  if (!scope) throw new Error(`Kiro scopes repository memories by git remote and ${ctx.project} has none`);
  const memories = kiroMemories(items, scope, opts.now);
  const file = opts.file ? path.resolve(opts.file) : kiroFile(ctx.project, opts.home);
  const text = renderKiroJsonl(memories);
  const existing = existsSync(file) ? readFileSync(file, "utf8") : null;
  const changed = existing !== text;
  if (changed && !opts.check) {
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(file, text);
  }
  return { file, memories: memories.length, changed };
}
