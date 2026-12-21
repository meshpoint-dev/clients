import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { isExpired, type Item, type Kind } from "@meshpoint/sdk";

// Rule files for harnesses that read their own format instead of AGENTS.md: Cursor (.mdc), GitHub
// Copilot (.instructions.md), Antigravity (.agents/rules), Kiro (.kiro/steering) and Junie
// (.junie/rules). Each target gets
// files Meshpoint owns outright: the header says so, every rule line carries its item id, and a rerun
// rewrites them. Two files per target where the format allows scoping: one always-on file with the
// conventions, one file-scoped to the paths the gotchas and refs name, so the harness sees "this
// bites on src/x.ts" only when src/x.ts is in play.

export const RULE_TARGETS = ["cursor", "copilot", "antigravity", "kiro", "junie"] as const;
export type RuleTarget = (typeof RULE_TARGETS)[number];

// The kinds that outlive a sprint. status and todo decay and stay out of every export.
export const DURABLE_KINDS: readonly Kind[] = ["convention", "gotcha", "decision", "fact"];

export function isLive(i: Item, now: number): boolean {
  return !i.retracted && i.state !== "dropped" && i.state !== "superseded" && !isExpired(i, now);
}

export function durableItems(items: readonly Item[], now = Date.now()): Item[] {
  return items.filter((i) => DURABLE_KINDS.includes(i.kind) && isLive(i, now)).sort(byAge);
}

export function liveOfKind(items: readonly Item[], kind: Kind, now = Date.now()): Item[] {
  return items.filter((i) => i.kind === kind && isLive(i, now)).sort(byAge);
}

function byAge(a: Item, b: Item): number {
  return a.created_at - b.created_at || (a.id < b.id ? -1 : 1);
}

export function oneLine(s: string): string {
  return s.replace(/\s+/g, " ").trim();
}

export function sentence(s: string): string {
  const t = oneLine(s);
  return /[.!?:]$/.test(t) ? t : `${t}.`;
}

// Refs local to this repository; `<project>:<path>` refs belong to another checkout.
export function localRefs(i: Item): string[] {
  return i.refs.filter((r) => !/^[^/]+:/.test(r));
}

// The files an item holds for: its refs in this repository, the glob it applies to, and the glob its
// check watches. Exact paths and globs mix; every rule format here reads both.
export function scopeGlobs(i: Item): string[] {
  return [...new Set([...localRefs(i), ...(i.applies ? [i.applies] : []), ...(i.check ? [i.check.glob] : [])])];
}

export function ruleLine(i: Item): string {
  const where = scopeGlobs(i);
  return `- ${sentence(i.title)} ${oneLine(i.body)}${where.length > 0 ? ` (${where.join(", ")})` : ""} <!-- mp:${i.id} -->`;
}

// The items a file-scoped rule carries: gotchas on files, and conventions that name files or apply
// to a glob. An organization-scope item belongs to no checkout, so it never scopes to files.
export function scopedItems(items: readonly Item[], now = Date.now()): Item[] {
  return items.filter((i) => (i.kind === "gotcha" || i.kind === "convention") && i.scope === undefined && isLive(i, now) && scopeGlobs(i).length > 0).sort(byAge);
}

export function scopedGlobs(items: readonly Item[]): string[] {
  return [...new Set(items.flatMap(scopeGlobs))].sort();
}

export const OWNED_NOTICE = "Kept by Meshpoint from the team's memory. Refresh with `meshpoint export`; change the items in Meshpoint, not here.";

export interface RuleFile {
  // Repo-relative path.
  file: string;
  text: string;
}

export function body(title: string, lines: string[], empty: string): string {
  return [`# ${title}`, OWNED_NOTICE, "", ...(lines.length > 0 ? lines : [empty]), ""].join("\n");
}

export const ORG_TITLE = "Across the organization";
export const UPSTREAM_TITLE = "Dependencies";

// This repository's conventions, then the organization's, then the dependencies', each under their own heading.
export function alwaysRules(items: readonly Item[], now: number): string[] {
  const conventions = liveOfKind(items, "convention", now);
  const own = conventions.filter((i) => i.scope === undefined).map(ruleLine);
  const orgWide = conventions.filter((i) => i.scope === "org").map(ruleLine);
  // Upstream items belong to no checkout, so no file list follows them.
  const upstream = conventions.filter((i) => i.scope === "upstream").map((i) => `- ${i.package ?? i.branch}: ${sentence(i.title)} ${oneLine(i.body)} <!-- mp:${i.id} -->`);
  if (orgWide.length === 0 && upstream.length === 0) return own;
  return [
    ...(own.length > 0 ? own : ["No conventions recorded for this repository yet."]),
    ...(orgWide.length > 0 ? ["", `## ${ORG_TITLE}`, ...orgWide] : []),
    ...(upstream.length > 0 ? ["", `## ${UPSTREAM_TITLE}`, ...upstream] : []),
  ];
}

function scopedRules(items: readonly Item[], now: number): string[] {
  return scopedItems(items, now).map(ruleLine);
}

export const CONVENTIONS_TITLE = "Team conventions";
export const FILES_TITLE = "What the team knows about these files";
export const NO_CONVENTIONS = "No conventions recorded yet.";

// Comma-separated glob strings, as Cursor and Antigravity read them. Refs are repository paths, so
// none starts with `*` and YAML reads them as plain text.
function globList(globs: readonly string[]): string {
  return globs.join(", ");
}

export function renderCursor(items: readonly Item[], now = Date.now()): RuleFile[] {
  const out: RuleFile[] = [{ file: ".cursor/rules/meshpoint.mdc", text: `---\nalwaysApply: true\n---\n\n${body(CONVENTIONS_TITLE, alwaysRules(items, now), NO_CONVENTIONS)}` }];
  const scoped = scopedItems(items, now);
  if (scoped.length > 0) out.push({ file: ".cursor/rules/meshpoint-files.mdc", text: `---\nglobs: ${globList(scopedGlobs(scoped))}\nalwaysApply: false\n---\n\n${body(FILES_TITLE, scoped.map(ruleLine), "")}` });
  return out;
}

export function renderCopilot(items: readonly Item[], now = Date.now()): RuleFile[] {
  const out: RuleFile[] = [{ file: ".github/instructions/meshpoint.instructions.md", text: `---\napplyTo: "**"\n---\n\n${body(CONVENTIONS_TITLE, alwaysRules(items, now), NO_CONVENTIONS)}` }];
  const scoped = scopedItems(items, now);
  if (scoped.length > 0) out.push({ file: ".github/instructions/meshpoint-files.instructions.md", text: `---\napplyTo: "${scopedGlobs(scoped).join(",")}"\n---\n\n${body(FILES_TITLE, scoped.map(ruleLine), "")}` });
  return out;
}

export function renderAntigravity(items: readonly Item[], now = Date.now()): RuleFile[] {
  const out: RuleFile[] = [{ file: ".agents/rules/meshpoint.md", text: `---\ntrigger: always_on\ndescription: "The team's conventions for this repository, kept by Meshpoint."\n---\n\n${body(CONVENTIONS_TITLE, alwaysRules(items, now), NO_CONVENTIONS)}` }];
  const scoped = scopedItems(items, now);
  if (scoped.length > 0) out.push({ file: ".agents/rules/meshpoint-files.md", text: `---\ntrigger: glob\nglobs: "${globList(scopedGlobs(scoped))}"\ndescription: "Gotchas and conventions on specific files, kept by Meshpoint."\n---\n\n${body(FILES_TITLE, scoped.map(ruleLine), "")}` });
  return out;
}

// Kiro steering: front matter first in the file, `fileMatchPattern` as a YAML list.
export function renderKiro(items: readonly Item[], now = Date.now()): RuleFile[] {
  const out: RuleFile[] = [{ file: ".kiro/steering/meshpoint.md", text: `---\ninclusion: always\n---\n\n${body(CONVENTIONS_TITLE, alwaysRules(items, now), NO_CONVENTIONS)}` }];
  const scoped = scopedItems(items, now);
  const patterns = scopedGlobs(scoped).map((g) => JSON.stringify(g)).join(", ");
  if (scoped.length > 0) out.push({ file: ".kiro/steering/meshpoint-files.md", text: ["---", "inclusion: fileMatch", `fileMatchPattern: [${patterns}]`, "---", "", body(FILES_TITLE, scoped.map(ruleLine), "")].join("\n") });
  return out;
}

// Junie reads `.junie/rules/*.md` together with the root AGENTS.md and has no file scoping. When
// AGENTS.md already carries the conventions block the rule file holds the file knowledge only.
export function renderJunie(items: readonly Item[], opts: { conventionsInAgentsMd: boolean }, now = Date.now()): RuleFile[] {
  const lines = [...(opts.conventionsInAgentsMd ? [] : alwaysRules(items, now))];
  const scoped = scopedRules(items, now);
  if (scoped.length > 0) lines.push(...(lines.length > 0 ? [""] : []), `## ${FILES_TITLE}`, ...scoped);
  const empty = opts.conventionsInAgentsMd ? "Conventions are in AGENTS.md; nothing is known about specific files yet." : NO_CONVENTIONS;
  return [{ file: ".junie/rules/meshpoint.md", text: body(CONVENTIONS_TITLE, lines, empty) }];
}

export interface WriteOutcome {
  // Files written or that would change, repo-relative.
  changed: string[];
  // Owned files removed because the target no longer needs them (the scoped file once nothing is scoped).
  removed: string[];
  // Files owned by this target that exist, after the run.
  files: string[];
}

// Writes the target's files, removes an owned file the target stopped producing, and reports what
// changed. With check set nothing is written.
export function writeRuleFiles(root: string, files: readonly RuleFile[], owned: readonly string[], check: boolean): WriteOutcome {
  const changed: string[] = [];
  const removed: string[] = [];
  for (const f of files) {
    const abs = path.join(root, f.file);
    const existing = existsSync(abs) ? readFileSync(abs, "utf8") : null;
    if (existing === f.text) continue;
    changed.push(f.file);
    if (!check) {
      mkdirSync(path.dirname(abs), { recursive: true });
      writeFileSync(abs, f.text);
    }
  }
  const produced = new Set(files.map((f) => f.file));
  for (const rel of owned) {
    if (produced.has(rel) || !existsSync(path.join(root, rel))) continue;
    removed.push(rel);
    if (!check) rmSync(path.join(root, rel));
  }
  return { changed, removed, files: files.map((f) => f.file) };
}

export const OWNED_FILES: Record<RuleTarget, readonly string[]> = {
  cursor: [".cursor/rules/meshpoint.mdc", ".cursor/rules/meshpoint-files.mdc"],
  copilot: [".github/instructions/meshpoint.instructions.md", ".github/instructions/meshpoint-files.instructions.md"],
  antigravity: [".agents/rules/meshpoint.md", ".agents/rules/meshpoint-files.md"],
  kiro: [".kiro/steering/meshpoint.md", ".kiro/steering/meshpoint-files.md"],
  junie: [".junie/rules/meshpoint.md"],
};

// The directory whose presence says a team uses the harness; `meshpoint export all` refreshes those.
export const TARGET_DIRS: Record<RuleTarget, string> = { cursor: ".cursor", copilot: ".github", antigravity: ".agents", kiro: ".kiro", junie: ".junie" };

export interface ExportRulesOutcome extends WriteOutcome {
  target: RuleTarget;
  conventions: number;
  scoped: number;
}

export function exportRules(target: RuleTarget, items: readonly Item[], root: string, opts: { check?: boolean; conventionsInAgentsMd?: boolean; now?: number } = {}): ExportRulesOutcome {
  const now = opts.now ?? Date.now();
  const files =
    target === "cursor"
      ? renderCursor(items, now)
      : target === "copilot"
        ? renderCopilot(items, now)
        : target === "antigravity"
          ? renderAntigravity(items, now)
          : target === "kiro"
            ? renderKiro(items, now)
            : renderJunie(items, { conventionsInAgentsMd: opts.conventionsInAgentsMd ?? false }, now);
  const out = writeRuleFiles(root, files, OWNED_FILES[target], opts.check ?? false);
  return { target, ...out, conventions: liveOfKind(items, "convention", now).length, scoped: scopedItems(items, now).length };
}
