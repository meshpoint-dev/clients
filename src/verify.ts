import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import type { Anchor, Item, SightingResult } from "@meshpoint/sdk";
import { ANCHORS_PER_ITEM_MAX, deriveAnchors } from "./anchors.js";
import { isForeignRef } from "./refs.js";

// Deterministic verification of items against the checkout, with no model. What an item quotes
// from its files (its anchors) must still be there: a quote gone is stale, the line holding a
// quote changed since the item is suspect, a referenced file gone is stale unless git shows it
// moved, in which case the item is suspect and the new path is named. A file that changed in
// lines the item does not quote leaves the item verified: that change is not about this item.
// A checkout that does not contain the item's commit is older than the item and cannot judge it.
export type Verdict = SightingResult | "skipped";

export interface Detail {
  verdict: Verdict;
  // Why, for the stale list and the console: which quote is gone, which file moved where.
  note?: string;
  // The line now holding the quote, trimmed, when the item is suspect because that line changed.
  line?: string;
}

export const CHANGED_LINE_MAX = 120;

// A suspect verdict earned by a changed line is shown like a stale one: the benchmark found that
// an agent reads a bare `?` as noise and a reason-led line as a reason to act.
export function changedLine(d: Detail | undefined): boolean {
  return d?.verdict === "suspect" && d.line !== undefined;
}

// Items the inject and the edit notice set apart from the rest, with the reason.
export function flagged(d: Detail | undefined): boolean {
  return d?.verdict === "stale" || changedLine(d);
}

// The platform's own reason on an item whose change was reverted: the GitHub App marks the items
// written at a reverted pull request's commits suspect with `reverted by owner/repo#13`. No file in
// this checkout can show that, so the mark stands wherever this checkout reached no verdict of its
// own, and the item is listed with that reason rather than a bare `?`.
export const REVERTED_NOTE_PREFIX = "reverted by ";

export function revertedNote(item: Pick<Item, "state" | "state_note">, local?: Verdict): string | null {
  if (local !== undefined && local !== "skipped") return null;
  return item.state === "suspect" && item.state_note?.startsWith(REVERTED_NOTE_PREFIX) ? item.state_note : null;
}

export interface Git {
  // Runs git in the repo root; null on a non-zero exit or a failure to run.
  (args: string[]): string | null;
}

export interface VerifyOptions {
  git?: Git;
  exists?: (abs: string) => boolean;
  read?: (abs: string) => string | null;
  now?: () => number;
  // Wall-clock budget for the whole pass; items past it are left unverified.
  budgetMs?: number;
}

export const VERIFY_BUDGET_MS = 3000;
const UNCOMMITTED_SHA = "0".repeat(40);

export function gitRunner(root: string): Git {
  return (args) => {
    try {
      return execFileSync("git", args, { cwd: root, stdio: ["ignore", "pipe", "ignore"], timeout: 2000, maxBuffer: 8 * 1024 * 1024 }).toString();
    } catch {
      return null;
    }
  };
}

function readFile(abs: string): string | null {
  try {
    return readFileSync(abs, "utf8");
  } catch {
    return null;
  }
}

// Where a path that is gone from the checkout went, by the renames git recorded, newest first.
// A pathspec would hide the other side of a rename, so recent history is scanned whole and a
// chain of renames is followed a few hops.
const RENAME_SCAN_COMMITS = 500;
const RENAME_HOPS = 3;

export function renamedTo(git: Git, rel: string): string | null {
  const out = git(["log", `-${RENAME_SCAN_COMMITS}`, "--diff-filter=R", "--name-status", "--format=", "-M", "--reverse"]);
  if (!out) return null;
  const renames: Array<[string, string]> = [];
  for (const line of out.split("\n")) {
    const m = /^R\d*\t([^\t]+)\t([^\t]+)$/.exec(line);
    if (m) renames.push([m[1] as string, m[2] as string]);
  }
  let current = rel;
  let moved = false;
  for (let hop = 0; hop < RENAME_HOPS; hop += 1) {
    const next = renames.find(([from]) => from === current);
    if (!next) break;
    current = next[1];
    moved = true;
  }
  return moved ? current : null;
}

// True when the line was last changed after the item: by a commit the item's commit does not
// contain, or by an uncommitted edit; without a commit on the item, by committer time.
function lineChanged(git: Git, rel: string, line: number, item: Pick<Item, "commit_sha" | "created_at">): boolean {
  const blame = git(["blame", "-L", `${line},${line}`, "--porcelain", "--", rel]);
  if (!blame) return false;
  const sha = blame.split(" ")[0] ?? "";
  if (!/^[0-9a-f]{40}$/.test(sha)) return false;
  if (sha === UNCOMMITTED_SHA) return true;
  if (item.commit_sha) return sha !== item.commit_sha && git(["merge-base", "--is-ancestor", sha, item.commit_sha]) === null;
  const t = /^committer-time (\d+)$/m.exec(blame);
  return t !== null && Number(t[1]) * 1000 > item.created_at;
}

function rangeChanged(git: Git, rel: string, [a, b]: [number, number], item: Pick<Item, "commit_sha" | "created_at">): boolean {
  const range = item.commit_sha ? [`${item.commit_sha}..HEAD`] : [`--since=${new Date(item.created_at).toISOString()}`];
  const out = git(["log", "-1", "--format=%H", "-s", ...range, `-L${a},${b}:${rel}`]);
  return out !== null && out.trim() !== "";
}

export function verifyDetailed(items: readonly Item[], root: string, opts: VerifyOptions = {}): Map<string, Detail> {
  const git = opts.git ?? gitRunner(root);
  const exists = opts.exists ?? existsSync;
  const read = opts.read ?? readFile;
  const now = opts.now ?? Date.now;
  const started = now();
  const out = new Map<string, Detail>();
  let headKnown: boolean | null = null;
  const readAt = (item: Item) => (rel: string) => (item.commit_sha ? git(["show", `${item.commit_sha}:${rel}`]) : read(path.join(root, rel)));
  for (const item of items) {
    if (item.retracted) continue;
    // Refs into another project cannot be checked from this checkout.
    const refs = item.refs.filter((r) => !isForeignRef(r));
    if (refs.length === 0) continue;
    if (now() - started > (opts.budgetMs ?? VERIFY_BUDGET_MS)) break;
    if (item.commit_sha) {
      if (headKnown === null) headKnown = git(["rev-parse", "HEAD"]) !== null;
      if (headKnown && git(["merge-base", "--is-ancestor", item.commit_sha, "HEAD"]) === null) {
        out.set(item.id, { verdict: "skipped" });
        continue;
      }
    }
    // Items written before anchors existed get theirs from their text, as of their commit.
    const anchors: Anchor[] = (item.anchors && item.anchors.length > 0 ? item.anchors : deriveAnchors(`${item.title}\n${item.body}`, refs, readAt(item))).filter((a) => !isForeignRef(a.path)).slice(0, ANCHORS_PER_ITEM_MAX);
    const moved = new Map<string, string>();
    let detail: Detail | null = null;
    for (const ref of refs) {
      if (exists(path.join(root, ref))) continue;
      const to = renamedTo(git, ref);
      if (to && exists(path.join(root, to))) {
        moved.set(ref, to);
        detail ??= { verdict: "suspect", note: `${ref} moved to ${to}` };
      } else {
        detail = { verdict: "stale", note: `${ref} is gone` };
        break;
      }
    }
    for (const a of anchors) {
      if (detail?.verdict === "stale") break;
      const rel = moved.get(a.path) ?? a.path;
      if (a.text) {
        const content = read(path.join(root, rel));
        const at = content === null ? -1 : content.indexOf(a.text);
        if (at < 0) {
          detail = { verdict: "stale", note: `quoted \`${a.text}\` no longer in ${rel}` };
        } else if (!detail && content !== null && lineChanged(git, rel, lineOf(content, at), item)) {
          detail = { verdict: "suspect", note: `the line holding \`${a.text}\` in ${rel} changed since`, line: lineText(content, at) };
        }
      } else if (a.lines && !detail && rangeChanged(git, rel, a.lines, item)) {
        detail = { verdict: "suspect", note: `lines ${a.lines[0]}-${a.lines[1]} of ${rel} changed since` };
      }
    }
    out.set(item.id, detail ?? { verdict: "verified" });
  }
  return out;
}

function lineText(content: string, index: number): string {
  const start = content.lastIndexOf("\n", index - 1) + 1;
  const end = content.indexOf("\n", index);
  return content.slice(start, end < 0 ? content.length : end).trim().slice(0, CHANGED_LINE_MAX);
}

function lineOf(content: string, index: number): number {
  let line = 1;
  for (let i = 0; i < index; i += 1) if (content.charCodeAt(i) === 10) line += 1;
  return line;
}

export function verifyItems(items: readonly Item[], root: string, opts: VerifyOptions = {}): Map<string, Verdict> {
  return new Map([...verifyDetailed(items, root, opts)].map(([id, d]) => [id, d.verdict]));
}

// Only real verdicts travel to the platform, with the reason when there is one.
export function sightings(details: ReadonlyMap<string, Detail | Verdict>): Array<{ id: string; result: SightingResult; note?: string }> {
  const out: Array<{ id: string; result: SightingResult; note?: string }> = [];
  for (const [id, d] of details) {
    const detail: Detail = typeof d === "string" ? { verdict: d } : d;
    if (detail.verdict === "skipped") continue;
    out.push({ id, result: detail.verdict, ...(detail.note ? { note: detail.note } : {}) });
  }
  return out;
}
