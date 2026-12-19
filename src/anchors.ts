import type { Anchor } from "@meshpoint/sdk";
import { ANCHOR_TEXT_MAX, ANCHORS_PER_REF_MAX } from "@meshpoint/sdk";
import { isForeignRef, looksLikePath } from "./refs.js";

// Anchors pin an item to the code it describes: short quotes from its referenced files, read out
// of the backticks in its own text. Verification later marks the item stale when a quote is gone
// and `?` when the line holding it changed, instead of marking every item whose file changed.
// A quote qualifies when it reads as an identifier or a dotted, slashed or underscored name,
// four characters or more: `matchesGlob`, `DEFAULT_FLUSH_MAX_TURNS`, `@meshpoint/sdk`. Plain words
// and commands (`redact`, `npm test`) never pin, since they come and go for other reasons.
const BACKTICK_RE = /`([^`\n]+)`/g;
const STRIP = /^[([{'"<]+|[.,;:!?)\]}'">]+$/g;
const IDENT_SHAPE = /[a-z][A-Z]|_|\.|\//;
const VERSION_RE = /^v?\d+(\.\d+)+$/;
// `src/x.ts:L10-L20` or `src/x.ts:L10`: a line range the item points at.
const LINE_RANGE_RE = /([A-Za-z0-9_@~./-]+\.[A-Za-z0-9]+):L(\d+)(?:-L?(\d+))?/g;

export const ANCHORS_PER_ITEM_MAX = 6;

export function anchorCandidates(text: string): string[] {
  const out = new Set<string>();
  for (const m of text.matchAll(BACKTICK_RE)) {
    const token = (m[1] ?? "").trim().replace(STRIP, "");
    if (token.length < 4 || token.length > ANCHOR_TEXT_MAX || /\s/.test(token)) continue;
    if (token.includes("://") || VERSION_RE.test(token) || token.startsWith("-")) continue;
    if (token.startsWith("@") && !token.includes("/")) continue;
    // A path names a ref, not a quote inside one.
    if (looksLikePath(token) && !token.startsWith("@")) continue;
    if (!IDENT_SHAPE.test(token)) continue;
    out.add(token);
  }
  return [...out];
}

// Explicit line ranges in the text, for files that exist.
export function lineRanges(text: string, exists: (rel: string) => boolean): Anchor[] {
  const out: Anchor[] = [];
  for (const m of text.matchAll(LINE_RANGE_RE)) {
    const path = (m[1] ?? "").replace(/^\.\//, "");
    const a = Number(m[2]);
    const b = m[3] === undefined ? a : Number(m[3]);
    if (!path || !Number.isInteger(a) || !Number.isInteger(b) || a < 1 || b < a || !exists(path)) continue;
    out.push({ path, lines: [a, b] });
  }
  return out;
}

// `path:text` as passed to --anchor.
export function parseAnchorFlag(raw: string | undefined): { path: string; text: string } {
  const i = (raw ?? "").indexOf(":");
  if (!raw || i <= 0 || i === raw.length - 1) throw new Error("--anchor takes <path>:<text>");
  const text = raw.slice(i + 1).trim();
  if (text.length > ANCHOR_TEXT_MAX) throw new Error(`anchor text must be at most ${ANCHOR_TEXT_MAX} characters`);
  return { path: raw.slice(0, i).replace(/^\.\//, ""), text };
}

export function lineOf(content: string, index: number): number {
  let line = 1;
  for (let i = 0; i < index; i += 1) if (content.charCodeAt(i) === 10) line += 1;
  return line;
}

// The anchors an item's text yields against its refs: each candidate quote, in each referenced
// file that contains it, with the line where it sits. `read` returns a file's content or null;
// at write time that is the working tree, at verify time the file as of the item's commit.
export function deriveAnchors(text: string, refs: readonly string[], read: (rel: string) => string | null, explicit: readonly Anchor[] = []): Anchor[] {
  const out: Anchor[] = [...explicit];
  const perRef = new Map<string, number>();
  for (const a of explicit) perRef.set(a.path, (perRef.get(a.path) ?? 0) + 1);
  const candidates = anchorCandidates(text);
  if (candidates.length === 0) return out.slice(0, ANCHORS_PER_ITEM_MAX);
  for (const ref of refs) {
    if (isForeignRef(ref)) continue;
    const content = read(ref);
    if (content === null) continue;
    for (const token of candidates) {
      if ((perRef.get(ref) ?? 0) >= ANCHORS_PER_REF_MAX || out.length >= ANCHORS_PER_ITEM_MAX) break;
      if (out.some((a) => a.path === ref && a.text === token)) continue;
      const at = content.indexOf(token);
      if (at < 0) continue;
      out.push({ path: ref, text: token, lines: [lineOf(content, at), lineOf(content, at)] });
      perRef.set(ref, (perRef.get(ref) ?? 0) + 1);
    }
  }
  return out;
}
