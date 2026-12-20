import type { Anchor } from "@meshpoint/sdk";
import { ANCHOR_TEXT_MAX, ANCHORS_PER_REF_MAX } from "@meshpoint/sdk";
import { isForeignRef, looksLikePath } from "./refs.js";

// Anchors pin an item to the code it describes: short quotes from its referenced files, read out
// of its own text. Verification later marks the item stale when a quote is gone and `?` when the
// line holding it changed, instead of marking every item whose file changed.
//
// Two kinds of quote qualify. A backticked quote is the author's citation and pins whatever it
// is, once found verbatim in a file: an identifier (`matchesGlob`), a dotted, slashed, hyphenated
// or underscored name (`config.baseUrl`, `@meshpoint/sdk`, `meshpoint-checkpoint`), an expression
// or command (`extra: { additionalContextLimit: CONTEXT_LIMIT }`, `tag=next`). A plain word in
// backticks (`redact`, `latest`) pins only when the file holds it exactly once, since a common
// word comes and goes for other reasons. Outside backticks, only identifier-shaped tokens pin:
// camelCase, snake_case and dotted members (installTapHooks, BLOCK_START, publishConfig.tag);
// prose words, paths, versions, URLs and flags never do.
const BACKTICK_RE = /`([^`\n]+)`/g;
const STRIP = /^[([{'"<]+|[.,;:!?()\]}'">]+$/g;
const TRAILING_CALL = /\(\)?$/;
const IDENT_SHAPE = /[a-z][A-Z]|[A-Za-z0-9]_[A-Za-z0-9]|\.|\/|-/;
const PLAIN_WORD = /^[A-Za-z]+$/;
const VERSION_RE = /^v?\d+(\.\d+)+$/;
const BARE_IDENT_RE = /[A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*)*/g;
const BARE_SHAPE = /[a-z][A-Z]|[A-Za-z0-9]_[A-Za-z0-9]|\./;
// Dotted members of runtime globals and names of tools and languages: present in most files, about none.
const BARE_SKIP = new Set(["json", "math", "object", "array", "promise", "string", "number", "date", "console", "process", "github", "gitlab", "typescript", "javascript", "openai", "graphql", "postgresql", "mysql", "sqlite", "websocket", "websockets", "oauth", "macos", "ios", "youtube", "linkedin", "nodejs", "vscode", "readme", "changelog"]);
// `src/x.ts:L10-L20` or `src/x.ts:L10`: a line range the item points at.
const LINE_RANGE_RE = /([A-Za-z0-9_@~./-]+\.[A-Za-z0-9]+):L(\d+)(?:-L?(\d+))?/g;

export const ANCHORS_PER_ITEM_MAX = 6;

export interface Candidate {
  text: string;
  // Pins only when the file holds the text exactly once.
  once: boolean;
}

function usable(token: string): boolean {
  if (token.length < 4 || token.length > ANCHOR_TEXT_MAX) return false;
  if (token.includes("://") || VERSION_RE.test(token) || token.startsWith("-") || /^\d+$/.test(token)) return false;
  if (token.startsWith("@") && !token.includes("/")) return false;
  // A dotfile is a path too.
  if (/^\.[A-Za-z]/.test(token)) return false;
  // A path names a ref, not a quote inside one.
  if (looksLikePath(token) && !token.startsWith("@")) return false;
  return true;
}

function quoted(text: string): Candidate[] {
  const out: Candidate[] = [];
  for (const m of text.matchAll(BACKTICK_RE)) {
    const raw = (m[1] ?? "").trim();
    // An expression or command keeps its brackets and pins verbatim.
    const token = /\s/.test(raw) ? raw.replace(/[.,;:!?]+$/, "") : raw.replace(STRIP, "").replace(TRAILING_CALL, "");
    if (!usable(token)) continue;
    if (/\s/.test(token)) {
      out.push({ text: token, once: false });
      continue;
    }
    out.push({ text: token, once: PLAIN_WORD.test(token) && !IDENT_SHAPE.test(token) && token !== token.toUpperCase() });
  }
  return out;
}

function bare(text: string): Candidate[] {
  const out: Candidate[] = [];
  for (const raw of text.split(/\s+/)) {
    const token = raw.replace(STRIP, "");
    if (!token || token.includes("://") || token.includes("--") || looksLikePath(token)) continue;
    for (const m of token.matchAll(BARE_IDENT_RE)) {
      const ident = m[0].replace(/\.$/, "");
      if (!usable(ident) || !BARE_SHAPE.test(ident)) continue;
      const head = ident.split(".")[0] ?? "";
      if (BARE_SKIP.has(head.toLowerCase()) || BARE_SKIP.has(ident.toLowerCase())) continue;
      out.push({ text: ident, once: false });
    }
  }
  return out;
}

// Backticked quotes first, in text order, then bare identifiers; each text once.
export function anchorCandidates(text: string): Candidate[] {
  const seen = new Set<string>();
  const out: Candidate[] = [];
  for (const c of [...quoted(text), ...bare(text)]) {
    if (seen.has(c.text)) continue;
    seen.add(c.text);
    out.push(c);
  }
  return out;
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

// Where a candidate sits in the file, or -1: a bare word only when it is there exactly once.
function positionOf(content: string, c: Candidate): number {
  const at = content.indexOf(c.text);
  if (at < 0) return -1;
  if (c.once && content.indexOf(c.text, at + c.text.length) >= 0) return -1;
  return at;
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
    for (const c of candidates) {
      if ((perRef.get(ref) ?? 0) >= ANCHORS_PER_REF_MAX || out.length >= ANCHORS_PER_ITEM_MAX) break;
      if (out.some((a) => a.path === ref && a.text === c.text)) continue;
      const at = positionOf(content, c);
      if (at < 0) continue;
      out.push({ path: ref, text: c.text, lines: [lineOf(content, at), lineOf(content, at)] });
      perRef.set(ref, (perRef.get(ref) ?? 0) + 1);
    }
  }
  return out;
}
