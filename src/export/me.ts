import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import type { Item } from "@meshpoint/sdk";
import { applyBlock } from "../agents-md.js";
import { isLive, oneLine, sentence } from "./rules.js";

// `meshpoint export me`: the caller's personal items, written into the files on this machine that a
// harness loads in every repository. Claude Code reads ~/.claude/rules/*.md at launch; Codex reads
// ~/.codex/AGENTS.md. Each file is written only where its harness directory exists, so the export
// never installs a harness. The files are the member's own and never committed.
export const ME_CLAUDE_FILE = path.join(".claude", "rules", "meshpoint-me.md");
export const ME_CODEX_FILE = path.join(".codex", "AGENTS.md");
export const ME_START = "<!-- meshpoint:me start -->";
export const ME_END = "<!-- meshpoint:me end -->";
export const ME_TITLE = "How I work";
export const ME_NOTICE = "Kept by `meshpoint export me` from your personal Meshpoint memory; only you see these items. Change them in Meshpoint, not here.";

const DURABLE = new Set(["convention", "gotcha", "decision", "fact"]);

export function personalItems(items: readonly Item[], now = Date.now()): Item[] {
  return items.filter((i) => i.scope === "me" && DURABLE.has(i.kind) && isLive(i, now)).sort((a, b) => a.created_at - b.created_at);
}

function lines(items: readonly Item[]): string[] {
  return items.map((i) => `- ${sentence(i.title)} ${oneLine(i.body)} <!-- mp:${i.id} -->`);
}

// The Claude Code rule file: a heading, the notice, the items.
export function renderMeRules(items: readonly Item[], now = Date.now()): string {
  const mine = personalItems(items, now);
  return [`# ${ME_TITLE}`, ME_NOTICE, "", ...(mine.length > 0 ? lines(mine) : ["No personal items yet."]), ""].join("\n");
}

// The Codex block: the same list between markers, inside whatever else the file holds.
export function renderMeBlock(items: readonly Item[], now = Date.now()): string {
  const mine = personalItems(items, now);
  return [ME_START, `## ${ME_TITLE}`, ME_NOTICE, "", ...(mine.length > 0 ? lines(mine) : ["No personal items yet."]), ME_END].join("\n");
}

export interface MeExport {
  // Files written or, with check, out of date (home-relative).
  changed: string[];
  // Harness files not written because the harness directory is missing.
  skipped: string[];
  // Personal items exported.
  count: number;
  report: string[];
}

export function exportMe(items: readonly Item[], home: string, opts: { check?: boolean; now?: number } = {}): MeExport {
  const now = opts.now ?? Date.now();
  const count = personalItems(items, now).length;
  const changed: string[] = [];
  const skipped: string[] = [];
  const report: string[] = [];
  const what = `${count} personal item${count === 1 ? "" : "s"}`;
  const write = (file: string, next: string, dir: string) => {
    if (!existsSync(path.join(home, dir))) {
      skipped.push(`~/${dir}`);
      return;
    }
    const full = path.join(home, file);
    const current = existsSync(full) ? readFileSync(full, "utf8") : null;
    if (current === next) {
      report.push(`~/${file}: up to date (${what})`);
      return;
    }
    changed.push(`~/${file}`);
    if (opts.check) {
      report.push(`~/${file}: out of date (${what})`);
      return;
    }
    mkdirSync(path.dirname(full), { recursive: true });
    writeFileSync(full, next);
    report.push(`~/${file}: ${current === null ? "created" : "updated"} (${what})`);
  };
  write(ME_CLAUDE_FILE, renderMeRules(items, now), ".claude");
  const codex = path.join(home, ME_CODEX_FILE);
  write(ME_CODEX_FILE, applyBlock(existsSync(codex) ? readFileSync(codex, "utf8") : null, renderMeBlock(items, now), [ME_START, ME_END]), ".codex");
  return { changed, skipped, count, report };
}

// Removes what the export wrote: the Claude Code file whole, the Codex block from its file.
export function removeMeExport(home: string): string[] {
  const removed: string[] = [];
  const claude = path.join(home, ME_CLAUDE_FILE);
  if (existsSync(claude)) {
    rmSync(claude);
    removed.push(`~/${ME_CLAUDE_FILE}`);
  }
  const codex = path.join(home, ME_CODEX_FILE);
  if (existsSync(codex)) {
    const text = readFileSync(codex, "utf8");
    const start = text.indexOf(ME_START);
    const end = text.indexOf(ME_END, start);
    if (start >= 0 && end >= 0) {
      const rest = `${text.slice(0, start)}${text.slice(end + ME_END.length)}`.replace(/\n{3,}/g, "\n\n").replace(/\s+$/, "");
      writeFileSync(codex, rest ? `${rest}\n` : "");
      removed.push(`~/${ME_CODEX_FILE} block`);
    }
  }
  return removed;
}
