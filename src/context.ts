import { mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import { type Change, isExpired, matchesGlob, type ClaimNotice, type Item, type Presence } from "@meshpoint/sdk";
import { changeLine } from "./changes.js";
import type { Forecast } from "./forecast.js";
import { shortId } from "./items.js";
import { changedLine, flagged, revertedNote, type Detail, type Verdict } from "./verify.js";

// Per-session state for the edit hook: the branch's items as seen at session start (with the
// local verdicts) and the files already noticed, so one file gets one notice per session.
export const EDIT_ITEMS_MAX = 2;
// Items whose `applies` glob matches the file: a second pool, listed before the file's own items.
// A rule shown just before the write is followed far more often than one shown at session start.
export const APPLIES_ITEMS_MAX = 2;
export const EDIT_KINDS: ReadonlySet<string> = new Set(["gotcha", "decision", "convention"]);
// One sentence that settles a conflict between an item and the checkout. In the study it comes from,
// agents that saw the conflict followed the stale instruction anyway until the file said this.
export const PRECEDENCE_LINE = "If an item disagrees with the code in this checkout, the code is right: say so, then confirm, retract or rewrite the item.";

export interface CachedRecall {
  project: string;
  branch: string;
  items: Item[];
  verdicts: Record<string, Verdict>;
  // Why an item is stale or suspect in this checkout, by id (CLI 1.30 and later).
  notes?: Record<string, string>;
  // The line now holding a suspect item's quote, by id, when that line changed (CLI 1.32 and later).
  lines?: Record<string, string>;
  at: number;
}

export function detailsOf(cached: Pick<CachedRecall, "verdicts" | "notes" | "lines">): Map<string, Detail> {
  return new Map(
    Object.entries(cached.verdicts).map(([id, verdict]) => [id, { verdict, ...(cached.notes?.[id] ? { note: cached.notes[id] } : {}), ...(cached.lines?.[id] !== undefined ? { line: cached.lines[id] } : {}) }]),
  );
}

function safe(name: string): string {
  return name.replace(/[^A-Za-z0-9._-]/g, "_");
}

export class SessionCache {
  constructor(private readonly dir: string) {}

  private recallFile(session: string): string {
    return path.join(this.dir, "recall", `${safe(session)}.json`);
  }

  private editsFile(session: string): string {
    return path.join(this.dir, "edits", `${safe(session)}.json`);
  }

  private write(file: string, value: unknown): void {
    mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    writeFileSync(file, `${JSON.stringify(value)}\n`, { mode: 0o600 });
  }

  saveRecall(session: string, cached: CachedRecall): void {
    this.write(this.recallFile(session), cached);
  }

  loadRecall(session: string): CachedRecall | null {
    try {
      const parsed = JSON.parse(readFileSync(this.recallFile(session), "utf8")) as CachedRecall;
      return Array.isArray(parsed.items) ? parsed : null;
    } catch {
      return null;
    }
  }

  // True once per session: the stale-items reminder at a reply boundary when no checkpoint is due.
  firstStaleNudge(session: string): boolean {
    return this.firstEdit(session, "\u0000stale-nudge");
  }

  // True the first time a file is seen in the session; false afterwards.
  firstEdit(session: string, filePath: string): boolean {
    const file = this.editsFile(session);
    let seen: string[] = [];
    try {
      seen = JSON.parse(readFileSync(file, "utf8")) as string[];
    } catch {
      seen = [];
    }
    if (seen.includes(filePath)) return false;
    this.write(file, [...seen, filePath]);
    return true;
  }

  // The files this session has edited, in order of first edit.
  edits(session: string): string[] {
    try {
      return (JSON.parse(readFileSync(this.editsFile(session), "utf8")) as string[]).filter((f) => !f.startsWith("\u0000"));
    } catch {
      return [];
    }
  }

  forget(session: string): void {
    rmSync(this.recallFile(session), { force: true });
    rmSync(this.editsFile(session), { force: true });
  }

  // The import nudge shows once per project branch on this machine. True the first time.
  firstImportNudge(project: string, branch: string): boolean {
    const file = path.join(this.dir, "import", `${safe(`${project}--${branch}`)}`);
    try {
      readFileSync(file);
      return false;
    } catch {
      this.write(file, { at: Date.now() });
      return true;
    }
  }
}

// Items worth showing when a file is edited: those naming it, of the kinds that bite, not dropped
// locally stale, ranked the way recall ranks them (kind weight, then recency, then confirmations).
const KIND_WEIGHT: Record<string, number> = { decision: 5, gotcha: 4, convention: 3, fact: 2, status: 2, todo: 1 };

// Items that name the file and look stale in this checkout, or sit on a line that changed: the
// edit is the moment to fix or confirm them. A quote that is gone outranks a line that changed.
export const STALE_EDIT_ITEMS_MAX = 2;

export function staleForFile(items: readonly Item[], details: ReadonlyMap<string, Detail>, filePath: string, now = Date.now()): Item[] {
  const rank = (i: Item) => (details.get(i.id)?.verdict === "stale" ? 0 : 1);
  return items
    .filter((i) => !i.retracted && i.state !== "dropped" && i.state !== "superseded" && !isExpired(i, now) && (flagged(details.get(i.id)) || revertedNote(i, details.get(i.id)?.verdict) !== null))
    .filter((i) => i.refs.includes(filePath) || i.paths.includes(filePath))
    .sort((a, b) => rank(a) - rank(b) || b.created_at - a.created_at)
    .slice(0, STALE_EDIT_ITEMS_MAX);
}

export function itemsForFile(items: readonly Item[], details: ReadonlyMap<string, Detail>, filePath: string, now = Date.now()): Item[] {
  const live = items.filter((i) => !i.retracted && i.state !== "dropped" && i.state !== "superseded" && !isExpired(i, now) && EDIT_KINDS.has(i.kind) && !flagged(details.get(i.id)) && revertedNote(i, details.get(i.id)?.verdict) === null);
  const rank = (a: Item, b: Item) => (KIND_WEIGHT[b.kind] ?? 0) - (KIND_WEIGHT[a.kind] ?? 0) || b.created_at - a.created_at || b.confirmations - a.confirmations;
  const applying = live.filter((i) => i.applies !== undefined && matchesGlob(i.applies, filePath)).sort(rank).slice(0, APPLIES_ITEMS_MAX);
  const named = live
    .filter((i) => !applying.includes(i) && (i.refs.includes(filePath) || i.paths.includes(filePath)))
    .sort(rank)
    .slice(0, EDIT_ITEMS_MAX);
  return [...applying, ...named];
}

function age(ms: number): string {
  const m = Math.floor(ms / 60_000);
  return m < 1 ? "just now" : `${m}m ago`;
}

// A working agent that touched the file under a minute ago is editing it now; after that the line
// says how long ago, and whether the agent is still at it or waiting on a permission prompt.
const EDITING_NOW_MS = 60_000;

// The source label beside an item's kind: nothing for the agent's own observation, else the declared
// source, so the reader weighs a person's word, a test result and a relayed claim differently.
export function sourceTag(i: Pick<Item, "source">): string {
  return i.source && i.source !== "agent" ? `, ${i.source}` : "";
}

// A teammate's claim covering the file: who, what they are doing, since when, and how long the
// claim has left without their activity. The agent reads this before the items.
export function claimLine(c: ClaimNotice, now: number): string {
  return `- Claimed: ${c.user}'s ${c.agent} is working on "${c.title}" ([${c.kind}] ${shortId(c.item_id)}) and holds this file since ${age(now - c.started_at)}; last activity ${age(now - c.renewed_at)}; the claim lapses in ${left(c.lapses_at - now)} without activity. Coordinate with them before changing it, or wait.`;
}

// The reason a harness that can refuse an edit gives for one inside a teammate's claim.
export function renderClaimBlock(c: ClaimNotice, filePath: string, now: number): string {
  return `Meshpoint blocked this edit. ${c.user}'s ${c.agent} holds ${filePath} for "${c.title}" ([${c.kind}] ${shortId(c.item_id)}) since ${age(now - c.started_at)}, last activity ${age(now - c.renewed_at)}; the claim lapses in ${left(c.lapses_at - now)} without activity. Coordinate with them, or an admin can release it with meshpoint release ${shortId(c.item_id)}.`;
}

function left(ms: number): string {
  if (ms <= 0) return "a moment";
  const m = Math.ceil(ms / 60_000);
  return m < 60 ? `${m}m` : `${Math.floor(m / 60)}h${m % 60 ? ` ${m % 60}m` : ""}`;
}

export function presenceLine(p: Presence, now: number): string {
  const who = `${p.user}'s ${p.agent}`;
  const since = age(now - p.updated_at);
  if (p.state === "blocked") return `- ${who} edited this file ${since} on ${p.branch} and is waiting on a permission prompt.`;
  if (p.state === "working") return now - p.updated_at < EDITING_NOW_MS ? `- ${who} is editing this file now on ${p.branch}.` : `- ${who} edited this file ${since} on ${p.branch} and is still working there.`;
  return `- ${who} edited this file ${since} on ${p.branch}.`;
}

// The notice injected around an edit, or "" when there is nothing to say. An item this checkout
// found stale or suspect says why, so the agent fixes or retracts it while it has the file open.
export function renderEditNotice(filePath: string, items: readonly Item[], presence: readonly Presence[], now: number, warnings: readonly string[] = [], details: ReadonlyMap<string, Detail> = new Map(), claim: ClaimNotice | null = null, changes: readonly Change[] = [], forecasts: ReadonlyMap<string, Forecast> = new Map()): string {
  if (items.length === 0 && presence.length === 0 && warnings.length === 0 && !claim && changes.length === 0) return "";
  const lines = [`Meshpoint, ${filePath}:`, ...warnings];
  if (claim) lines.push(claimLine(claim, now));
  for (const p of presence) lines.push(presenceLine(p, now));
  for (const c of changes) lines.push(changeLine(c, now, c.commit ? forecasts.get(c.commit.sha) : undefined));
  for (const i of items) {
    const tags = `${i.from_project ? ` (from ${projectLabel(i.from_project)})` : ""}${i.pending ? " (held for review; not yet the team's)" : ""}`;
    const d = details.get(i.id);
    const id = shortId(i.id);
    // A stale item leads with the reason: the agent reads why before what. A changed line is
    // quoted as it reads now, and a confirm is the way out when the item still holds, as it is for
    // an item whose change the platform saw reverted.
    const reverted = revertedNote(i, d?.verdict);
    const confirmAsk = `Verify, then confirm ${id} if it still holds, else retract ${id} or write the corrected item with --supersedes ${id}.`;
    if (d && flagged(d) && d.note) {
      const now = d.line !== undefined ? `, now \`${d.line}\`` : "";
      const ask = changedLine(d) ? confirmAsk : `Verify, then retract ${id} or write the corrected item with --supersedes ${id}.`;
      lines.push(`- Possibly stale, ${d.note}${now}: [${i.kind}${sourceTag(i)}] ${i.title}: ${i.body}${tags} ${ask}`);
    } else if (reverted) lines.push(`- Possibly stale, ${reverted}: [${i.kind}${sourceTag(i)}] ${i.title}: ${i.body}${tags} ${confirmAsk}`);
    else lines.push(`- [${i.kind}${sourceTag(i)}] ${i.title}: ${i.body}${tags}${verdictSuffix(i.id, details)}`);
  }
  if (items.length > 0) lines.push(PRECEDENCE_LINE);
  return lines.join("\n");
}

export function verdictSuffix(id: string, details: ReadonlyMap<string, Detail>): string {
  const d = details.get(id);
  return d?.verdict === "suspect" && d.note && !changedLine(d) ? ` (? ${d.note})` : "";
}

// `github.com--acme--api` reads as `acme/api`.
function projectLabel(project: string): string {
  return project.split("--").slice(1).join("/") || project;
}

// Committed instruction files that can seed a branch with no memory yet. Only tracked files
// count, so a stray local note never triggers the import nudge.
export const INSTRUCTION_FILE_PATTERNS = [
  "CLAUDE.md",
  "AGENTS.md",
  "GEMINI.md",
  ".cursorrules",
  ".claude/CLAUDE.md",
  ".claude/rules/*.md",
  ".cursor/rules/*",
  ".codex/AGENTS.md",
  ".github/copilot-instructions.md",
  ".kiro/steering/*.md",
  ".junie/guidelines.md",
];

export function instructionFiles(git: (args: string[]) => string | null): string[] {
  const out = git(["ls-files", "--", ...INSTRUCTION_FILE_PATTERNS]);
  if (!out) return [];
  return out
    .split("\n")
    .map((l) => l.trim())
    .filter(Boolean)
    .slice(0, 20);
}

// The size of each committed instruction file in tokens (four characters each), for the budget
// line. A file git lists but the checkout lacks is skipped.
export function instructionTokens(root: string, files: readonly string[]): Array<{ file: string; tokens: number }> {
  const out: Array<{ file: string; tokens: number }> = [];
  for (const file of files) {
    try {
      out.push({ file, tokens: Math.ceil(statSync(path.join(root, file)).size / 4) });
    } catch {
      // not in this checkout
    }
  }
  return out;
}

// "Budget: 14 items, ~1,900 tokens; CLAUDE.md ~4,200 tokens." What the inject costs next to what
// the instruction files already cost on every turn.
export function budgetLine(items: number, tokens: number, files: ReadonlyArray<{ file: string; tokens: number }>): string {
  const n = (t: number) => `~${t.toLocaleString("en-US")} tokens`;
  const own = `${items} item${items === 1 ? "" : "s"}, ${n(tokens)}`;
  const rest = files.map((f) => `${f.file} ${n(f.tokens)}`).join(", ");
  return `Budget: ${own}${rest ? `; ${rest}` : ""}.`;
}

export function renderImportNudge(files: readonly string[]): string {
  return [
    "This branch has no team knowledge yet.",
    `Instruction files found: ${files.join(", ")}.`,
    "Run the meshpoint-import skill once to seed items from them, then continue.",
  ].join("\n");
}
