import { readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import type { Item } from "@meshpoint/sdk";
import { applyBlock } from "../agents-md.js";
import { liveOfKind, localRefs, oneLine, ORG_TITLE, scopeGlobs, scopedItems, sentence, UPSTREAM_TITLE } from "./rules.js";

// Review instructions from the team's memory as a marked block in REVIEW.md at the repository
// root, the file Claude Code's /code-review, Code Review in Claude Ship and Kiro's reviewer read
// from the base branch. The block is the only part of the file Meshpoint touches; a team's own
// review notes live around it. Conventions become things to flag, with the check a convention
// carries spelled out as files and pattern; gotchas on files become things to look at when the
// change touches those files.

export const REVIEW_FILE = "REVIEW.md";
export const REVIEW_START = "<!-- meshpoint:review start -->";
export const REVIEW_END = "<!-- meshpoint:review end -->";
export const REVIEW_NOTICE = "Kept by Meshpoint from the team's memory. Refresh with `meshpoint export review`; change the items in Meshpoint, not here.";

function tag(i: Item): string {
  return `<!-- mp:${i.id} -->`;
}

// `(files src/**, pattern /console\.log/, blocking)` after a convention that carries a check.
function checkNote(i: Item): string {
  if (!i.check) return "";
  return ` (files ${i.check.glob}, pattern /${i.check.pattern}/${i.check.block ? ", blocking" : ""})`;
}

function conventionLine(i: Item): string {
  return `- ${sentence(i.title)} ${oneLine(i.body)}${checkNote(i)} ${tag(i)}`;
}

export function renderReviewBlock(items: readonly Item[], now = Date.now()): string {
  const conventions = liveOfKind(items, "convention", now);
  const own = conventions.filter((i) => i.scope === undefined);
  const orgWide = conventions.filter((i) => i.scope === "org");
  const upstream = conventions.filter((i) => i.scope === "upstream");
  const lines = [REVIEW_START, "## Team conventions", REVIEW_NOTICE, ""];
  if (conventions.length === 0) lines.push("No conventions recorded yet.");
  else {
    lines.push("Flag a change that breaks one of these conventions and name the convention. Where a convention lists files and a pattern, flag a change to a matching file whose new text matches the pattern; a blocking one fails the review.");
    if (own.length === 0) lines.push("", "No conventions recorded for this repository yet.");
    else lines.push("", ...own.map(conventionLine));
    if (orgWide.length > 0) lines.push("", `### ${ORG_TITLE}`, ...orgWide.map(conventionLine));
    if (upstream.length > 0) lines.push("", `### ${UPSTREAM_TITLE}`, ...upstream.map((i) => `- ${i.package ?? i.branch}: ${sentence(i.title)} ${oneLine(i.body)} ${tag(i)}`));
  }
  const gotchas = scopedItems(items, now).filter((i) => i.kind === "gotcha");
  if (gotchas.length > 0) {
    lines.push("", "## Files that bite", "When the change touches the files named, check the change against this:", "");
    for (const i of gotchas) lines.push(`- ${sentence(i.title)} ${oneLine(i.body)} (${(localRefs(i).length > 0 ? localRefs(i) : scopeGlobs(i)).join(", ")}) ${tag(i)}`);
  }
  lines.push(REVIEW_END);
  return lines.join("\n");
}

export interface ReviewExportOutcome {
  file: string;
  created: boolean;
  changed: boolean;
  conventions: number;
  gotchas: number;
}

export function exportReview(items: readonly Item[], root: string, opts: { check?: boolean; now?: number } = {}): ReviewExportOutcome {
  const now = opts.now ?? Date.now();
  const abs = path.join(root, REVIEW_FILE);
  let existing: string | null;
  try {
    existing = readFileSync(abs, "utf8");
  } catch {
    existing = null;
  }
  const block = renderReviewBlock(items, now);
  // A new REVIEW.md opens with a heading of its own; the block is the only content.
  const next = existing === null ? `# Review instructions\n\n${block}\n` : applyBlock(existing, block, [REVIEW_START, REVIEW_END]);
  const changed = next !== existing;
  if (changed && !opts.check) writeFileSync(abs, next);
  return { file: REVIEW_FILE, created: existing === null, changed, conventions: liveOfKind(items, "convention", now).length, gotchas: scopedItems(items, now).filter((i) => i.kind === "gotcha").length };
}
