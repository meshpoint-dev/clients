// `meshpoint check`: the branch's convention checks against files in the checkout, for CI and
// for a look before a push. Same glob and pattern rules as the edit hook, every match with its
// line, exit 1 when anything matches.
import { execFileSync } from "node:child_process";
import { readFileSync, statSync } from "node:fs";
import path from "node:path";
import { isExpired, matchesGlob, type Check, type Item } from "@meshpoint/sdk";
import { CHECK_MATCH_CHARS } from "./checks.js";

export interface Finding {
  path: string;
  line: number;
  item: Item;
  match: string;
  block: boolean;
}

export interface CheckReport {
  branch: string;
  checks: number;
  files: number;
  findings: Finding[];
}

const MAX_FILE_BYTES = 2_000_000;
const FINDINGS_PER_FILE = 50;

// Live items with a check; the edit hook's filter without the local verdicts, which a CI
// checkout has no history for.
export function checkable(items: readonly Item[], now: number): Item[] {
  return items.filter((i) => i.check && !i.retracted && i.state !== "dropped" && i.state !== "superseded" && !isExpired(i, now));
}

function compile(pattern: string): RegExp | null {
  try {
    return new RegExp(pattern, "gm");
  } catch {
    return null;
  }
}

// Every place a check's pattern matches in one file, with the line of each match.
export function scanText(checks: readonly Item[], filePath: string, text: string, now: number): Finding[] {
  const out: Finding[] = [];
  for (const item of checkable(checks, now)) {
    if (!matchesGlob(item.check!.glob, filePath)) continue;
    const re = compile(item.check!.pattern);
    if (!re) continue;
    for (let m = re.exec(text); m && out.length < FINDINGS_PER_FILE; m = re.exec(text)) {
      if (m[0] === "") re.lastIndex += 1;
      const line = text.slice(0, m.index).split("\n").length;
      out.push({ path: filePath, line, item, match: (m[0] || text.slice(m.index, m.index + CHECK_MATCH_CHARS)).replace(/\s+/g, " ").slice(0, CHECK_MATCH_CHARS), block: item.check!.block === true });
    }
  }
  return out;
}

// Text files only: a NUL in the first 8 KB or a size over MAX_FILE_BYTES skips the file.
export function readText(abs: string): string | null {
  try {
    if (statSync(abs).size > MAX_FILE_BYTES) return null;
    const text = readFileSync(abs, "utf8");
    return text.slice(0, 8192).includes("\0") ? null : text;
  } catch {
    return null;
  }
}

function git(args: string[], cwd: string): string | null {
  try {
    return execFileSync("git", args, { cwd, stdio: ["ignore", "pipe", "ignore"], timeout: 10_000, maxBuffer: 64 * 1024 * 1024 }).toString();
  } catch {
    return null;
  }
}

// Tracked files, or those changed since a ref (`<ref>...HEAD`, the merge base when there is one),
// restricted to the given paths (a directory takes everything beneath it).
export function listFiles(root: string, opts: { changed?: string; only?: readonly string[] } = {}): string[] {
  const raw = opts.changed ? (git(["diff", "--name-only", "--diff-filter=ACMR", "-z", `${opts.changed}...HEAD`], root) ?? git(["diff", "--name-only", "--diff-filter=ACMR", "-z", opts.changed], root)) : git(["ls-files", "-z"], root);
  if (raw === null) throw new Error(opts.changed ? `git diff against ${opts.changed} failed; is the ref fetched?` : "git ls-files failed");
  const files = raw.split("\0").filter(Boolean);
  const only = (opts.only ?? []).map((p) => path.relative(root, path.resolve(root, p)).split(path.sep).join("/")).filter((p) => p !== "..");
  return only.length === 0 ? files : files.filter((f) => only.some((o) => o === "" || o === "." || f === o || f.startsWith(`${o}/`)));
}

// The branch whose checks apply: the one checked out, or the remote's default when HEAD is
// detached, as it is in most CI checkouts.
export function defaultBranch(root: string): string {
  const ref = git(["symbolic-ref", "--quiet", "--short", "refs/remotes/origin/HEAD"], root)?.trim();
  return ref ? ref.replace(/^origin\//, "") : "master";
}

export function runCheck(items: readonly Item[], branch: string, root: string, files: readonly string[], now: number, read: (abs: string) => string | null = readText): CheckReport {
  const checks = checkable(items, now);
  const findings: Finding[] = [];
  let scanned = 0;
  for (const f of files) {
    if (!checks.some((c) => matchesGlob(c.check!.glob, f))) continue;
    const text = read(path.join(root, f));
    if (text === null) continue;
    scanned += 1;
    findings.push(...scanText(checks, f, text, now));
  }
  return { branch, checks: checks.length, files: scanned, findings };
}

export function renderCheck(r: CheckReport): string {
  const lines = r.findings.map((f) => `${f.path}:${f.line}: ${f.item.title} [${f.item.id.slice(0, 8)}]: "${f.match}"${f.block ? " (blocks edits)" : ""}`);
  if (r.checks === 0) lines.push(`no convention checks on ${r.branch}`);
  else if (r.findings.length === 0) lines.push(`ok: ${r.files} file${r.files === 1 ? "" : "s"} against ${r.checks} check${r.checks === 1 ? "" : "s"} on ${r.branch}`);
  else lines.push(`${r.findings.length} finding${r.findings.length === 1 ? "" : "s"} in ${new Set(r.findings.map((f) => f.path)).size} file${new Set(r.findings.map((f) => f.path)).size === 1 ? "" : "s"}, ${r.checks} check${r.checks === 1 ? "" : "s"} on ${r.branch}`);
  return lines.join("\n");
}

// Before a blocking check is written, it is run over the checkout. A rule the code already breaks
// in many places would deny edits to every one of those files on the next touch, so over the
// limits the check is written as a warning, with the count, and the writer can fix the code or
// pass --block-anyway. The glob's reach is reported too.
export const BLOCK_GATE_FILES = 10;
export const BLOCK_GATE_HITS = 25;

export interface BlockGate {
  glob: string;
  pattern: string;
  // Files the glob selects, and all files considered.
  matched: number;
  files: number;
  // Places and files where the pattern already matches.
  hits: number;
  hitFiles: number;
  // Whether the check stays blocking.
  blocks: boolean;
}

export function gateBlockingChecks<T extends { check?: Check }>(drafts: readonly T[], root: string, files: readonly string[], now: number, read: (abs: string) => string | null = readText): { drafts: T[]; gates: BlockGate[] } {
  const gates: BlockGate[] = [];
  const out = drafts.map((d, n) => {
    if (!d.check?.block) return d;
    const probe = { id: `draft-${n}`, branch: "", kind: "convention", title: "", body: "", created_at: now, confirmations: 0, retracted: 0, provenance: "", refs: [], paths: [], check: d.check } as unknown as Item;
    const matched = files.filter((f) => matchesGlob(d.check!.glob, f));
    const findings = runCheck([probe], "", root, matched, now, read).findings;
    const hitFiles = new Set(findings.map((f) => f.path)).size;
    const blocks = hitFiles <= BLOCK_GATE_FILES && findings.length <= BLOCK_GATE_HITS;
    gates.push({ glob: d.check.glob, pattern: d.check.pattern, matched: matched.length, files: files.length, hits: findings.length, hitFiles, blocks });
    if (blocks) return d;
    const { block: _dropped, ...check } = d.check;
    return { ...d, check };
  });
  return { drafts: out, gates };
}

export function renderGate(g: BlockGate): string {
  const reach = `${g.matched} of ${g.files} tracked files match ${g.glob}`;
  if (g.blocks) return `check ${g.glob} /${g.pattern}/ blocks: ${g.hits === 0 ? "no hits" : `${g.hits} hit${g.hits === 1 ? "" : "s"} in ${g.hitFiles} file${g.hitFiles === 1 ? "" : "s"}`} in this checkout; ${reach}.`;
  return `check ${g.glob} /${g.pattern}/ written as a warning, not blocking: it already matches ${g.hits} place${g.hits === 1 ? "" : "s"} in ${g.hitFiles} file${g.hitFiles === 1 ? "" : "s"} of this checkout (limit ${BLOCK_GATE_FILES} files or ${BLOCK_GATE_HITS} hits), so blocking would deny the next edit to each of them. Fix or narrow the glob, then rerun with --block; or pass --block-anyway. ${reach}.`;
}
