import { readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { isExpired, type Item } from "@meshpoint/sdk";

// The team's conventions as a committed block in AGENTS.md, for agents that read that file but
// have no Meshpoint hook (and for teammates without Meshpoint at all). The block is the only
// part of the file the CLI touches; every line carries its item id so the session-start inject
// can leave out what the harness already read from the file.

export const AGENTS_FILE = "AGENTS.md";
export const BLOCK_START = "<!-- meshpoint:conventions start -->";
export const BLOCK_END = "<!-- meshpoint:conventions end -->";
// The session-start context for a job that has no hook (CI, cloud agents): written per checkout, not committed.
export const CONTEXT_START = "<!-- meshpoint:context start -->";
export const CONTEXT_END = "<!-- meshpoint:context end -->";
// The organization's team-wide block (GET /v1/org/agents-md), for a global AGENTS.md or CLAUDE.md;
// it coexists with a project's conventions block in the same file.
export const ORG_START = "<!-- meshpoint:org start -->";
export const ORG_END = "<!-- meshpoint:org end -->";
const ID_TAG = /<!--\s*mp:([A-Za-z0-9_-]{8,})\s*-->/g;
const CLAUDE_IMPORT = /^@(?:\.\/)?AGENTS\.md\s*$/m;

// Harnesses that read AGENTS.md at the repository root on their own. Claude Code reads CLAUDE.md,
// follows an `@AGENTS.md` import line, and falls back to AGENTS.md when there is no CLAUDE.md; the
// rest get no deduplication. Cursor and Antigravity also read the rule files `meshpoint export`
// writes; Claude Code loads `.claude/rules/meshpoint.md` at launch (its path-scoped rule files load
// only when a matching file is read or edited, so they never count here).
const AGENTS_MD_READERS: ReadonlySet<string> = new Set(["codex", "cursor", "antigravity", "pi", "opencode"]);
const RULE_FILES: Readonly<Record<string, readonly string[]>> = {
  cursor: [".cursor/rules/meshpoint.mdc", ".cursor/rules/meshpoint-files.mdc"],
  antigravity: [".agents/rules/meshpoint.md", ".agents/rules/meshpoint-files.md"],
};
const CLAUDE_RULES_FILE = ".claude/rules/meshpoint.md";

export function currentConventions(items: readonly Item[], now = Date.now()): Item[] {
  return items
    .filter((i) => i.kind === "convention" && !i.retracted && i.state !== "dropped" && i.state !== "superseded" && !isExpired(i, now))
    .sort((a, b) => a.created_at - b.created_at || (a.id < b.id ? -1 : 1));
}

function oneLine(s: string): string {
  return s.replace(/\s+/g, " ").trim();
}

function sentence(s: string): string {
  const t = oneLine(s);
  return /[.!?:]$/.test(t) ? t : `${t}.`;
}

export const ORG_SECTION = "### Across the organization";
export const UPSTREAM_SECTION = "### Dependencies";

export function renderBlock(items: readonly Item[]): string {
  const lines = [BLOCK_START, "## Team conventions", "Kept by Meshpoint from the team's conventions. Refresh with `meshpoint export agents`; change the items in Meshpoint, not here.", ""];
  const own = items.filter((i) => i.scope === undefined);
  const orgWide = items.filter((i) => i.scope === "org");
  const upstream = items.filter((i) => i.scope === "upstream");
  if (own.length === 0) lines.push(orgWide.length > 0 || upstream.length > 0 ? "No conventions recorded for this repository yet." : "No conventions recorded yet.");
  for (const i of own) lines.push(`- ${sentence(i.title)} ${oneLine(i.body)} <!-- mp:${i.id} -->`);
  // Organization-scope conventions hold in every repository of the organization.
  if (orgWide.length > 0) lines.push("", ORG_SECTION);
  for (const i of orgWide) lines.push(`- ${sentence(i.title)} ${oneLine(i.body)} <!-- mp:${i.id} -->`);
  // Upstream conventions hold for a package at the version the lockfile resolved when this was written.
  if (upstream.length > 0) lines.push("", UPSTREAM_SECTION);
  for (const i of upstream) lines.push(`- ${i.package ?? i.branch}: ${sentence(i.title)} ${oneLine(i.body)} <!-- mp:${i.id} -->`);
  lines.push(BLOCK_END);
  return lines.join("\n");
}

// Replaces the block in place, appends it to a file without one, or starts a new file.
export function applyBlock(existing: string | null, block: string, markers: [string, string] = [BLOCK_START, BLOCK_END]): string {
  if (existing === null) return `# Agent instructions\n\n${block}\n`;
  const start = existing.indexOf(markers[0]);
  const end = existing.indexOf(markers[1], start);
  if (start >= 0 && end > start) return `${existing.slice(0, start)}${block}${existing.slice(end + markers[1].length)}`;
  const head = existing.replace(/\s+$/, "");
  return `${head ? `${head}\n\n` : ""}${block}\n`;
}

export function blockIds(text: string): Set<string> {
  return new Set([...text.matchAll(ID_TAG)].map((m) => m[1] as string));
}

export interface ExportOptions {
  // Repo-relative target; AGENTS.md by default.
  file?: string;
  // Report whether the file would change; write nothing.
  check?: boolean;
  now?: number;
}

export interface ExportOutcome {
  file: string;
  created: boolean;
  changed: boolean;
  count: number;
}

export function exportConventions(items: readonly Item[], root: string, opts: ExportOptions = {}): ExportOutcome {
  const rel = opts.file ?? AGENTS_FILE;
  const abs = path.join(root, rel);
  const existing = read(abs);
  const conventions = currentConventions(items, opts.now);
  const next = applyBlock(existing, renderBlock(conventions));
  const changed = next !== existing;
  if (changed && !opts.check) writeFileSync(abs, next);
  return { file: rel, created: existing === null, changed, count: conventions.length };
}

// Writes the organization's block as the platform rendered it (markers included) into `file`, an
// absolute path or one relative to the working directory: a global AGENTS.md lives outside any repo.
export function exportOrgBlock(markdown: string, file: string, opts: { check?: boolean } = {}): { file: string; created: boolean; changed: boolean } {
  const abs = path.resolve(file);
  const existing = read(abs);
  const block = markdown.trim();
  if (!block.startsWith(ORG_START) || !block.endsWith(ORG_END)) throw new Error("the platform's answer is not a Meshpoint org block");
  const next = applyBlock(existing, block, [ORG_START, ORG_END]);
  const changed = next !== existing;
  if (changed && !opts.check) writeFileSync(abs, next);
  return { file, created: existing === null, changed };
}

// The inject text as a block for a checkout without hooks. Replaces an earlier block, leaves the
// conventions block alone, and answers whether the file changed.
export function writeContext(text: string, root: string, file = AGENTS_FILE): { file: string; created: boolean; changed: boolean } {
  const abs = path.join(root, file);
  const existing = read(abs);
  const body = text.trim() || "No team knowledge for this branch yet.";
  const next = applyBlock(existing, `${CONTEXT_START}\n${body}\n${CONTEXT_END}`, [CONTEXT_START, CONTEXT_END]);
  const changed = next !== existing;
  if (changed) writeFileSync(abs, next);
  return { file, created: existing === null, changed };
}

export function hasBlock(root: string, file = AGENTS_FILE): boolean {
  const text = read(path.join(root, file));
  return text !== null && text.includes(BLOCK_START) && text.includes(BLOCK_END);
}

export interface CommittedConventions {
  // The file the harness reads, repo-relative.
  file: string;
  ids: Set<string>;
}

// Convention ids this harness already has in front of it from a committed file, or null.
export function committedConventions(root: string, harness: string): CommittedConventions | null {
  if (harness === "claude-code") {
    const claude = read(path.join(root, "CLAUDE.md"));
    const ids = claude ? blockIds(claude) : blockIds(read(path.join(root, AGENTS_FILE)) ?? "");
    let file = claude ? "CLAUDE.md" : AGENTS_FILE;
    if (claude && CLAUDE_IMPORT.test(claude)) for (const id of blockIds(read(path.join(root, AGENTS_FILE)) ?? "")) ids.add(id);
    const ruleIds = blockIds(read(path.join(root, CLAUDE_RULES_FILE)) ?? "");
    if (ids.size === 0 && ruleIds.size > 0) file = CLAUDE_RULES_FILE;
    for (const id of ruleIds) ids.add(id);
    return ids.size > 0 ? { file, ids } : null;
  }
  if (!AGENTS_MD_READERS.has(harness)) return null;
  const ids = blockIds(read(path.join(root, AGENTS_FILE)) ?? "");
  let file = AGENTS_FILE;
  for (const rel of RULE_FILES[harness] ?? []) {
    const ruleIds = blockIds(read(path.join(root, rel)) ?? "");
    if (ruleIds.size === 0) continue;
    if (ids.size === 0) file = rel;
    for (const id of ruleIds) ids.add(id);
  }
  return ids.size > 0 ? { file, ids } : null;
}

// Where this harness already reads the organization's team principles block: the repository's
// instruction file, or the user-level one (`~/.claude/CLAUDE.md`, `~/.codex/AGENTS.md`). Null when
// nowhere, so the session-start context carries the block itself.
export function committedPrinciples(root: string, harness: string, home = homedir()): string | null {
  const candidates =
    harness === "claude-code"
      ? [path.join(root, "CLAUDE.md"), path.join(root, AGENTS_FILE), path.join(home, ".claude", "CLAUDE.md")]
      : harness === "codex"
        ? [path.join(root, AGENTS_FILE), path.join(home, ".codex", AGENTS_FILE)]
        : AGENTS_MD_READERS.has(harness)
          ? [path.join(root, AGENTS_FILE)]
          : [];
  for (const abs of candidates) {
    const text = read(abs);
    if (text && text.includes(ORG_START) && text.includes(ORG_END)) return abs.startsWith(root) ? path.relative(root, abs) : abs.startsWith(home) ? `~${abs.slice(home.length)}` : abs;
  }
  return null;
}

function read(abs: string): string | null {
  try {
    return readFileSync(abs, "utf8");
  } catch {
    return null;
  }
}
