import { randomUUID } from "node:crypto";
import path from "node:path";
import { readFileSync } from "node:fs";
import { ClaimRefused, ITEM_SOURCES, KINDS, ME_BRANCH, ME_PROJECT, MeshpointClient, ORG_BRANCH, ORG_PROJECT, UPSTREAM_PROJECT, type Anchor, type Check, type Claim, type Item, type ItemInput, type ItemSource, type Kind, type PutResult } from "@meshpoint/sdk";
import { deriveAnchors, lineRanges, parseAnchorFlag } from "./anchors.js";
import type { Checkpoints } from "./checkpoints.js";
import type { Config, RepoContext } from "./config.js";
import { directDependencies } from "./lockfile.js";
import { extractRefs, headSha, isForeignRef } from "./refs.js";
import type { Touched } from "./touched.js";

export const ITEMS_MAX = 60;
export const ID_PREFIX_CHARS = 8;

// The id as the inject and the CLI show it: the first ID_PREFIX_CHARS of a platform id (a UUID),
// the whole id when it is a readable one such as `gh-review-4770675118`, which a prefix would make
// ambiguous between two review items.
export function shortId(id: string): string {
  return /^[0-9a-f]{8}-/i.test(id) ? id.slice(0, ID_PREFIX_CHARS) : id;
}
const ALL_ITEMS_BUDGET = 100_000;
const TITLE_MAX = 200;
const BODY_MAX = 2000;

export interface ItemDraft {
  kind: Kind;
  title: string;
  body: string;
  // Slot per branch and kind; a new item with the same key replaces the old one.
  key?: string;
  // Id prefixes (as shown in the inject) of items this one replaces.
  supersedes?: string[];
  // Rule for the edit hook: files matching glob, text matching pattern; block denies the edit.
  check?: Check;
  // Glob of the files the item holds for; the edit hook shows it before a write to one of them.
  applies?: string;
  // Quotes that pin the item to its files, given by hand; the rest are read from the text.
  anchors?: Array<{ path: string; text: string }>;
  // Where the knowledge came from; absent is the agent's own observation. A test item carries
  // evidence: the command run and what it showed.
  source?: ItemSource;
  evidence?: string;
}

const EVIDENCE_MAX = 1000;

function withSource(d: ItemDraft, i: number | string, source: unknown): ItemDraft {
  if (typeof source !== "string" || !(ITEM_SOURCES as readonly string[]).includes(source)) throw new Error(`item ${i}: source must be one of ${ITEM_SOURCES.join(", ")}`);
  return { ...d, source: source as ItemSource };
}

function withEvidence(d: ItemDraft, i: number | string, evidence: unknown): ItemDraft {
  if (typeof evidence !== "string" || !evidence.trim() || evidence.length > EVIDENCE_MAX) throw new Error(`item ${i}: evidence must be 1-${EVIDENCE_MAX} characters`);
  return { ...d, evidence: evidence.trim() };
}

// A test item is the claim that something was run: it needs the command and what it showed.
function checkedSource(d: ItemDraft, i: number | string): ItemDraft {
  if (d.source === "test" && !d.evidence) throw new Error(`item ${i}: a test item needs --evidence, the command run and what it showed`);
  return d;
}

const CHECK_MAX = 256;
const ANCHORS_EXPLICIT_MAX = 6;

function withAnchor(d: ItemDraft, i: number | string, raw: unknown): ItemDraft {
  if (typeof raw !== "string") throw new Error(`item ${i}: anchor must be <path>:<text>`);
  const a = parseAnchorFlag(raw);
  const anchors = [...(d.anchors ?? []), a];
  if (anchors.length > ANCHORS_EXPLICIT_MAX) throw new Error(`item ${i}: at most ${ANCHORS_EXPLICIT_MAX} anchors`);
  return { ...d, anchors };
}

function withCheck(d: ItemDraft, i: number | string, glob: unknown, pattern: unknown, block: unknown = undefined): ItemDraft {
  if (typeof glob !== "string" || !glob.trim() || glob.length > CHECK_MAX) throw new Error(`item ${i}: check glob must be 1-${CHECK_MAX} characters`);
  if (typeof pattern !== "string" || !pattern || pattern.length > CHECK_MAX) throw new Error(`item ${i}: check pattern must be 1-${CHECK_MAX} characters`);
  try {
    new RegExp(pattern);
  } catch {
    throw new Error(`item ${i}: check pattern is not a valid regular expression`);
  }
  if (block !== undefined && typeof block !== "boolean") throw new Error(`item ${i}: check block must be true or false`);
  return { ...d, check: { glob: glob.trim(), pattern, ...(block ? { block: true } : {}) } };
}

// `--applies <glob>`: the files the item holds for, shown at the edit with nothing to pattern-match.
function withApplies(d: ItemDraft, i: number | string, glob: unknown): ItemDraft {
  if (typeof glob !== "string" || !glob.trim() || glob.length > CHECK_MAX) throw new Error(`item ${i}: applies glob must be 1-${CHECK_MAX} characters`);
  return { ...d, applies: glob.trim() };
}

// `--block` after a check: the edit hook denies a matching edit instead of warning (admins and owners).
function withBlock(d: ItemDraft, i: number): ItemDraft {
  if (!d.check) throw new Error(`item ${i}: --block must follow --check`);
  return { ...d, check: { ...d.check, block: true } };
}

const KEY_RE = /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,127}$/;
const SUPERSEDES_MAX = 20;

function withKey(d: ItemDraft, i: number | string, key: unknown): ItemDraft {
  if (typeof key !== "string" || !KEY_RE.test(key)) throw new Error(`item ${i}: key must be 1-128 characters of letters, digits, . _ : / -`);
  return { ...d, key };
}

function withSupersedes(d: ItemDraft, i: number | string, ids: unknown): ItemDraft {
  const list = typeof ids === "string" ? ids.split(",") : ids;
  if (!Array.isArray(list) || !list.every((s) => typeof s === "string")) throw new Error(`item ${i}: supersedes must be a list of item ids`);
  const clean = list.map((s) => s.trim()).filter(Boolean);
  if (clean.length === 0 || clean.length > SUPERSEDES_MAX) throw new Error(`item ${i}: supersedes takes 1 to ${SUPERSEDES_MAX} item ids`);
  return { ...d, supersedes: [...(d.supersedes ?? []), ...clean] };
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function draft(i: number | string, kind: unknown, title: unknown, body: unknown): ItemDraft {
  if (typeof kind !== "string" || !(KINDS as readonly string[]).includes(kind)) throw new Error(`item ${i}: kind must be one of ${KINDS.join(", ")}`);
  if (typeof title !== "string" || !title.trim()) throw new Error(`item ${i}: title required`);
  if (typeof body !== "string" || !body.trim()) throw new Error(`item ${i}: body required`);
  return { kind: kind as Kind, title: title.trim().slice(0, TITLE_MAX), body: body.trim().slice(0, BODY_MAX) };
}

// `--item <kind> <title> <body>`, repeated, each followed by optional `--key <key>`,
// `--supersedes <id>[,<id>]`, `--check <glob> <pattern> [--block]` and `--applies <glob>` modifiers. Plain arguments: no JSON for a shell guard to object to.
export function parseItemArgs(args: readonly string[]): ItemDraft[] {
  const drafts: ItemDraft[] = [];
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    const last = drafts.length - 1;
    if (arg === "--item") {
      drafts.push(draft(drafts.length, args[i + 1], args[i + 2], args[i + 3]));
      i += 3;
    } else if (arg === "--key" && last >= 0) {
      drafts[last] = withKey(drafts[last] as ItemDraft, last, args[i + 1]);
      i += 1;
    } else if (arg === "--supersedes" && last >= 0) {
      drafts[last] = withSupersedes(drafts[last] as ItemDraft, last, args[i + 1]);
      i += 1;
    } else if (arg === "--check" && last >= 0) {
      drafts[last] = withCheck(drafts[last] as ItemDraft, last, args[i + 1], args[i + 2]);
      i += 2;
    } else if (arg === "--block" && last >= 0) {
      drafts[last] = withBlock(drafts[last] as ItemDraft, last);
    } else if (arg === "--applies" && last >= 0) {
      drafts[last] = withApplies(drafts[last] as ItemDraft, last, args[i + 1]);
      i += 1;
    } else if (arg === "--anchor" && last >= 0) {
      drafts[last] = withAnchor(drafts[last] as ItemDraft, last, args[i + 1]);
      i += 1;
    } else if (arg === "--source" && last >= 0) {
      drafts[last] = withSource(drafts[last] as ItemDraft, last, args[i + 1]);
      i += 1;
    } else if (arg === "--evidence" && last >= 0) {
      drafts[last] = withEvidence(drafts[last] as ItemDraft, last, args[i + 1]);
      i += 1;
    } else throw new Error(`unexpected argument ${arg}`);
  }
  if (drafts.length === 0) throw new Error("no items");
  if (drafts.length > ITEMS_MAX) throw new Error(`at most ${ITEMS_MAX} items per put`);
  return drafts.map((d, i) => checkedSource(d, i));
}

// Parses the agent's JSON array of {kind, title, body}; anything else is a usage error.
export function parseItems(raw: string): ItemDraft[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error("items must be a JSON array of {kind, title, body}");
  }
  if (!Array.isArray(parsed) || parsed.length === 0) throw new Error("items must be a non-empty JSON array");
  if (parsed.length > ITEMS_MAX) throw new Error(`at most ${ITEMS_MAX} items per put`);
  return parsed.map((v, i) => {
    if (!isRecord(v)) throw new Error(`item ${i}: not an object`);
    let d = draft(i, v.kind, v.title, v.body);
    if (v.key !== undefined && v.key !== "") d = withKey(d, i, v.key);
    if (v.supersedes !== undefined) d = withSupersedes(d, i, v.supersedes);
    if (isRecord(v.check)) d = withCheck(d, i, v.check.glob, v.check.pattern, v.check.block);
    if (v.applies !== undefined && v.applies !== "") d = withApplies(d, i, v.applies);
    if (Array.isArray(v.anchors)) for (const a of v.anchors) d = withAnchor(d, i, isRecord(a) && typeof a.path === "string" && typeof a.text === "string" ? `${a.path}:${a.text}` : a);
    if (v.source !== undefined && v.source !== "") d = withSource(d, i, v.source);
    if (v.evidence !== undefined && v.evidence !== "") d = withEvidence(d, i, v.evidence);
    return checkedSource(d, i);
  });
}

interface ItemDeps {
  config: Config;
  repo: RepoContext;
  fetch?: typeof fetch;
  // The checkout's direct dependencies as `name@version`, for upstream items. Absent: read from the lockfile.
  packages?: readonly string[];
  // The working tree and HEAD, for anchors on a write or a confirm; tests swap them.
  exists?: (abs: string) => boolean;
  read?: (abs: string) => string | null;
  sha?: (root: string) => string;
}

// Items and the scope they were written to: the checkout's branch, the organization scope,
// upstream memory for one package, or the caller's personal memory.
export type ItemScope = "org" | "upstream" | "me";

function clientFor(deps: ItemDeps): MeshpointClient {
  return new MeshpointClient({
    baseUrl: deps.config.baseUrl,
    token: deps.config.token,
    project: deps.repo.project,
    branch: deps.repo.branch,
    ...(deps.fetch ? { fetch: deps.fetch } : {}),
  });
}

export interface PutDeps extends ItemDeps {
  checkpoints: Checkpoints;
  // Organization-scope and upstream items belong to no checkout: no refs, no paths, no commit, no checkpoint.
  scope?: ItemScope;
  // Upstream items: the semver range every item in this write holds for. Empty: every version.
  range?: string;
  // Files edited on the branch since the last checkpoint ride along as the items' paths.
  touched?: Touched;
  now?: () => number;
  // The live session's last test run, attached to status items written without --evidence.
  evidence?: () => string | null;
}

// What one write sent, for the receipt: the agent reads back what it stored, where, and with
// which ids, so it can tell the user and retract a mistake by id.
export interface WrittenItem {
  id: string;
  kind: Kind;
  title: string;
  refs: string[];
  anchors?: Anchor[];
  check?: Check;
}

export interface PutOutcome extends PutResult {
  // Ids the platform held for review (sdk 1.16.0 names them; older answers leave the field out).
  held_ids?: string[];
  missing: string[];
  // Anchors given by hand whose text is not in the file, as `path:text`.
  unanchored?: string[];
  // Conventions whose body gives no reason, by id. Measured 2026-12-21 on 49 real conventions: 6%
  // carried a reason word, so this warns and never drops; the export keeps every rule.
  unreasoned?: string[];
  items: WrittenItem[];
}

// A convention's reason, by the words that introduce one. Bodies also give reasons without them
// ("console.log lines never reach the log drain"), so a miss is a nudge in the receipt, not a verdict.
const REASON_RE = /\b(?:because|so that|since|otherwise|or else|without (?:it|this|that)|which (?:keeps|avoids|prevents|breaks|lets|makes|means)|to (?:keep|avoid|prevent|stop|catch|make sure))\b/i;

export function givesReason(body: string): boolean {
  return REASON_RE.test(body);
}

// Each item gets its refs (paths named in its text that exist in the checkout), its anchors (quotes
// from its text found in those files, plus any given by hand), the paths edited since the branch's
// last checkpoint, and HEAD. Path-like tokens that resolve to nothing come back as `missing` so the
// writer can fix a typo. Supersedes prefixes are resolved against the branch's live items before the
// write, the way retract resolves them.
export async function putItems(drafts: ItemDraft[], deps: PutDeps): Promise<PutOutcome> {
  const now = deps.now ?? Date.now;
  const org = deps.scope !== undefined;
  const { project, branch, root } = deps.repo;
  const client = clientFor(deps);
  const since = deps.checkpoints.lastCheckpoint(project, branch);
  const paths = org ? [] : (deps.touched?.since(project, branch, since) ?? []);
  const commit_sha = org ? "" : (deps.sha ?? headSha)(root);
  const missing = new Set<string>();
  const unanchored: string[] = [];
  const exists = deps.exists ?? ((abs: string) => readWorkingTree(abs) !== null);
  const read = deps.read ?? readWorkingTree;
  const items: ItemInput[] = [];
  const proof = !org && drafts.some((d) => d.kind === "status" && !d.evidence) ? (deps.evidence?.() ?? null) : null;
  for (const d of drafts) {
    const { supersedes: prefixes, anchors: given, ...rest } = proof && d.kind === "status" && !d.evidence ? { ...d, evidence: proof } : d;
    const text = `${d.title}\n${d.body}`;
    const found = org ? { refs: [], missing: [] } : extractRefs(text, root, deps.exists);
    for (const m of found.missing) missing.add(m);
    const supersedes = prefixes ? await resolveIds(prefixes, deps, client) : undefined;
    const anchors = org ? [] : anchorsFor(text, found.refs, given ?? [], root, exists, read, unanchored);
    items.push({ id: randomUUID(), ...rest, refs: found.refs, ...(anchors.length > 0 ? { anchors } : {}), paths, ...(commit_sha ? { commit_sha } : {}), ...(supersedes ? { supersedes } : {}), ...(deps.scope === "upstream" ? { range: deps.range ?? "" } : {}) });
  }
  const out = (await client.putItems(items)) as PutResult & { held_ids?: string[] };
  if (!org) {
    deps.checkpoints.markCheckpoint(project, branch, now());
    deps.touched?.clear(project, branch);
  }
  const unreasoned = items.filter((i) => i.kind === "convention" && !givesReason(i.body)).map((i) => i.id);
  return { ...out, missing: [...missing], unanchored, ...(unreasoned.length > 0 ? { unreasoned } : {}), items: items.map((i) => ({ id: i.id, kind: i.kind, title: i.title, refs: i.refs ?? [], ...(i.anchors ? { anchors: i.anchors } : {}), ...(i.check ? { check: i.check } : {}), ...(i.applies ? { applies: i.applies } : {}) })) };
}

function readWorkingTree(abs: string): string | null {
  try {
    return readFileSync(abs, "utf8");
  } catch {
    return null;
  }
}

// Explicit anchors first (a path that is a ref or exists, text found in the file), then line ranges
// written as `path:L10-L20`, then quotes from the text found in the refs.
function anchorsFor(text: string, refs: string[], given: ReadonlyArray<{ path: string; text: string }>, root: string, exists: (abs: string) => boolean, read: (abs: string) => string | null, unanchored: string[]): Anchor[] {
  const explicit: Anchor[] = [];
  for (const g of given) {
    const content = read(path.join(root, g.path));
    if (content === null || !content.includes(g.text)) {
      unanchored.push(`${g.path}:${g.text}`);
      continue;
    }
    explicit.push({ path: g.path, text: g.text });
    if (!refs.includes(g.path)) refs.push(g.path);
  }
  const ranges = lineRanges(text, (rel) => exists(path.join(root, rel)));
  for (const r of ranges) if (!refs.includes(r.path)) refs.push(r.path);
  return deriveAnchors(text, refs, (rel) => read(path.join(root, rel)), [...explicit, ...ranges]);
}

// The receipt a write answers in the harness: what landed, with id prefixes the agent can quote or
// retract, what it replaced, and what waits for a reviewer. Plain text, one line per item.
export function renderReceipt(out: PutOutcome, where: { project: string; branch: string; scope?: ItemScope; range?: string }): string {
  const lines: string[] = [];
  const held = out.held ?? 0;
  const place =
    where.scope === "org"
      ? "the organization scope (every repository)"
      : where.scope === "me"
        ? "your personal memory (every repository; only you see them)"
        : where.scope === "upstream"
        ? `upstream memory for ${where.branch}${where.range ? `@${where.range}` : " (every version)"}`
        : `${where.branch} of ${where.project}`;
  // The platform names the held ids; an older platform's answer leaves them out, and then the
  // held items are taken as the last ones sent.
  const heldIds = new Set(out.held_ids ?? (held > 0 ? out.items.slice(out.items.length - held).map((i) => i.id) : []));
  const written = out.items.filter((i) => !heldIds.has(i.id));
  const waiting = out.items.filter((i) => heldIds.has(i.id));
  if (out.count > 0) {
    lines.push(`Meshpoint wrote ${out.count} item${out.count === 1 ? "" : "s"} on ${place}:`);
    for (const i of written) lines.push(receiptLine(i));
  }
  if (held > 0) {
    lines.push(`${out.count > 0 ? "Held" : "Meshpoint held"} ${held} item${held === 1 ? "" : "s"} for review${out.reason ? ` (${out.reason})` : ""}${out.url ? `: ${out.url}` : ""}`);
    for (const i of waiting) lines.push(receiptLine(i));
    lines.push("An admin or owner applies them; until then they are not in the team's memory. Tell the user.");
  }
  if (out.superseded > 0) lines.push(`Superseded ${out.superseded}: ${(out.superseded_ids ?? []).map(shortId).join(", ") || "earlier items"}.`);
  if (out.missing.length > 0) lines.push(`Not found in the checkout, so not linked: ${out.missing.join(", ")}.`);
  if (out.unanchored && out.unanchored.length > 0) lines.push(`Anchor text not in the file, so not pinned: ${out.unanchored.join(", ")}.`);
  if (out.unreasoned && out.unreasoned.length > 0) lines.push(`No reason given: ${out.unreasoned.map(shortId).join(", ")}. A convention is followed when it says why; rewrite it with the reason and --supersedes <id>.`);
  return lines.join("\n");
}

// Pins read as `matchesGlob` in src/checks.ts; a line range as src/x.ts:L10-L20.
function pins(anchors: readonly Anchor[] | undefined): string {
  if (!anchors || anchors.length === 0) return "";
  return `; pinned to ${anchors.map((a) => (a.text ? `\`${a.text}\` in ${a.path}` : `${a.path}:L${a.lines?.[0]}-L${a.lines?.[1]}`)).join(", ")}`;
}

function receiptLine(i: WrittenItem): string {
  return `- ${shortId(i.id)} [${i.kind}] ${i.title}${i.refs.length > 0 ? ` (${i.refs.join(", ")}${pins(i.anchors)})` : ""}${i.check ? ` check ${i.check.glob}` : ""}`;
}

// Most items a project holds across branches that a retract will search for a prefix.
const ALL_BRANCHES_ITEMS_MAX = 2000;

// Resolves inject-style id prefixes against the branch's live items; ambiguous or unknown is an
// error, never a guess.
async function resolveIds(prefixes: readonly string[], deps: ItemDeps, client: MeshpointClient): Promise<string[]> {
  const { items } = await client.recall({ budget: ALL_ITEMS_BUDGET, fresh: true });
  return resolveAgainst(prefixes, items, deps.repo.branch);
}

function resolveAgainst(prefixes: readonly string[], items: readonly Item[], branch: string): string[] {
  return prefixes.map((prefix) => {
    const matches = items.filter((i) => i.id.startsWith(prefix)).map((i) => i.id);
    if (matches.length === 0) throw new Error(`no item on ${branch} starts with ${prefix}`);
    if (matches.length > 1) throw new Error(`${prefix} matches ${matches.length} items; give more characters`);
    return matches[0] as string;
  });
}

// The organization scope as a repo context: `meshpoint items put --org` writes there from any directory.
export function orgContext(root: string): RepoContext {
  return { project: ORG_PROJECT, branch: ORG_BRANCH, root };
}

// The caller's personal memory as a repo context: `meshpoint items put --me` writes there from any directory.
export function meContext(root: string): RepoContext {
  return { project: ME_PROJECT, branch: ME_BRANCH, root };
}

// Upstream memory for one npm package as a repo context: `meshpoint items put --package <name@range>`.
// The branch is the package name; the range rides on the items.
export function upstreamContext(spec: string, root: string): { repo: RepoContext; range: string } {
  const at = spec.lastIndexOf("@");
  const name = at > 0 ? spec.slice(0, at) : spec;
  const range = at > 0 ? spec.slice(at + 1).trim() : "";
  if (!PACKAGE_NAME_RE.test(name)) throw new Error(`--package needs an npm package name, optionally with a range: hono@'>=4 <5'; got ${spec}`);
  return { repo: { project: UPSTREAM_PROJECT, branch: name, root }, range };
}

const PACKAGE_NAME_RE = /^(?:@[a-z0-9][a-z0-9._~-]*\/)?[a-z0-9][a-z0-9._~-]*$/;

// Every live item on the branch, fresh from the origin. Organization-scope items ride along with
// `scope: "org"` set and upstream items with `scope: "upstream"`, so exports carry them next to the
// branch's own.
export async function branchItems(deps: ItemDeps): Promise<Item[]> {
  const packages = deps.packages ?? directDependencies(deps.repo.root);
  const { items } = await clientFor(deps).recall({ budget: ALL_ITEMS_BUDGET, fresh: true, packages: [...packages] });
  return items;
}

// Each confirmed item is pinned to this checkout: its anchors are derived again from its text at
// HEAD and sent with the commit, so later checkouts judge it from here and a changed-line mark
// clears. Outside git, or with nothing committed, the confirm goes alone.
export async function confirmItems(prefixes: readonly string[], deps: ItemDeps): Promise<{ confirmed: string[]; pinned: string[] }> {
  if (prefixes.length === 0) throw new Error("confirm needs at least one item id");
  const client = clientFor(deps);
  const { items } = await client.recall({ budget: ALL_ITEMS_BUDGET, fresh: true });
  const root = deps.repo.root;
  const commit_sha = (deps.sha ?? headSha)(root);
  const exists = deps.exists ?? ((abs: string) => readWorkingTree(abs) !== null);
  const read = deps.read ?? readWorkingTree;
  const confirmed: string[] = [];
  const pinned: string[] = [];
  for (const id of resolveAgainst(prefixes, items, deps.repo.branch)) {
    const item = items.find((i) => i.id === id);
    const refs = (item?.refs ?? []).filter((r) => !isForeignRef(r) && exists(path.join(root, r)));
    const pin = commit_sha && item ? { commit_sha, anchors: anchorsFor(`${item.title}\n${item.body}`, refs, [], root, exists, read, []) } : undefined;
    if (!(await client.confirm(id, pin)).found) continue;
    confirmed.push(id);
    if (pin) pinned.push(id);
  }
  return { confirmed, pinned };
}

// The inject shows the first ID_PREFIX_CHARS of each id, so a retract takes a prefix and resolves it
// against the branch's live items; an ambiguous or unknown prefix is an error, never a guess.
// A prefix the branch does not know is tried against every branch of the project: the stale-items
// reminder can name an item written on a feature branch that has since merged, and the agent then
// retracts it from the base branch.
export async function retractItems(prefixes: readonly string[], deps: ItemDeps): Promise<{ retracted: string[] }> {
  if (prefixes.length === 0) throw new Error("retract needs at least one item id");
  const client = clientFor(deps);
  const retracted: string[] = [];
  const { items } = await client.recall({ budget: ALL_ITEMS_BUDGET, fresh: true });
  const onBranch = new Set(items.map((i) => i.id));
  const unknown = prefixes.filter((p) => !items.some((i) => i.id.startsWith(p)));
  const everywhere = unknown.length > 0 ? (await client.listItems({ all: true, limit: ALL_BRANCHES_ITEMS_MAX })).items.filter((i) => !onBranch.has(i.id)) : [];
  const pool = [...items, ...everywhere];
  // A personal item rides in every recall; its retraction goes to personal memory, not the branch.
  const mine = clientFor({ ...deps, repo: meContext(deps.repo.root) });
  for (const id of resolveAgainst(prefixes, pool, unknown.length > 0 ? `${deps.repo.branch} or any other branch` : deps.repo.branch)) {
    const target = pool.find((i) => i.id === id)?.scope === "me" ? mine : client;
    if ((await target.retract(id)).found) retracted.push(id);
  }
  return { retracted };
}

// `meshpoint claim <id>...`: hold todo or status items for this session. A refusal names the holder
// or the cap; the rest are claimed.
export interface ClaimOutcome {
  claimed: Array<{ id: string; title: string; lapses_at: number }>;
  refused: Array<{ id: string; reason: string }>;
}

export async function claimItems(prefixes: readonly string[], deps: ItemDeps, opts: { session?: string } = {}): Promise<ClaimOutcome> {
  if (prefixes.length === 0) throw new Error("claim needs at least one item id");
  const client = clientFor(deps);
  const out: ClaimOutcome = { claimed: [], refused: [] };
  for (const id of await resolveIds(prefixes, deps, client)) {
    try {
      const { claim, lapses_at } = await client.claim(id, { ...(opts.session ? { session: opts.session } : {}) });
      out.claimed.push({ id, title: claim.title, lapses_at });
    } catch (err) {
      if (!(err instanceof ClaimRefused)) throw err;
      out.refused.push({ id, reason: refusal(err) });
    }
  }
  return out;
}

function refusal(err: ClaimRefused): string {
  switch (err.code) {
    case "held":
      return err.claim ? `held by ${err.claim.user} (${err.claim.agent}) since ${age(Date.now() - err.claim.started_at)}${err.lapses_at ? `, lapses in ${left(err.lapses_at - Date.now())} without their activity` : ""}` : "held by a teammate";
    case "kind":
      return "only a todo or status item can be claimed";
    case "session_cap":
      return "this session already holds three claims; release one first";
    case "project_cap":
      return "the project already has fifty live claims";
    default:
      return "no live item with that id";
  }
}

export function renderClaimReceipt(out: ClaimOutcome, now = Date.now()): string {
  const lines = out.claimed.map((c) => `claimed ${shortId(c.id)} "${c.title}"; lapses in ${left(c.lapses_at - now)} without activity, ends when the item is retracted or superseded`);
  for (const r of out.refused) lines.push(`not claimed ${shortId(r.id)}: ${r.reason}`);
  return lines.join("\n");
}

export async function releaseItems(prefixes: readonly string[], deps: ItemDeps): Promise<{ released: string[] }> {
  if (prefixes.length === 0) throw new Error("release needs at least one item id");
  const client = clientFor(deps);
  const released: string[] = [];
  for (const id of await resolveIds(prefixes, deps, client)) {
    if ((await client.release(id)).released) released.push(id);
  }
  return { released };
}

// `meshpoint who [<path>]`: the project's live claims, or those whose scope covers a path or a directory.
export interface WhoResult {
  path: string | null;
  claims: Claim[];
}

export async function whoPath(target: string | undefined, deps: ItemDeps): Promise<WhoResult> {
  const rel = target ? repoRelative(deps.repo.root, target) : null;
  const { claims } = await clientFor(deps).live({ all: true });
  const covers = (p: string) => rel === null || p === rel || p.startsWith(`${rel}/`);
  return { path: rel, claims: claims.filter((c) => c.paths.some(covers)) };
}

export function renderWho(r: WhoResult, now = Date.now()): string {
  if (r.claims.length === 0) return r.path ? `${r.path}: nobody holds a claim covering it.` : "No live claims in this project.";
  const lines = [r.path ? `${r.path}: ${r.claims.length} claim${r.claims.length === 1 ? "" : "s"} cover it` : `${r.claims.length} live claim${r.claims.length === 1 ? "" : "s"}`];
  for (const c of r.claims) lines.push(`- ${shortId(c.item_id)} ${c.user}'s ${c.agent} holds [${c.kind}] ${c.title} on ${c.branch} since ${age(now - c.started_at)}, last activity ${age(now - c.renewed_at)}: ${c.paths.slice(0, 5).join(", ")}${c.paths.length > 5 ? ` and ${c.paths.length - 5} more` : ""}`);
  return lines.join("\n");
}

function left(ms: number): string {
  if (ms <= 0) return "a moment";
  const m = Math.ceil(ms / 60_000);
  return m < 60 ? `${m}m` : `${Math.floor(m / 60)}h${m % 60 ? ` ${m % 60}m` : ""}`;
}

// `meshpoint why <path>`: the branch's items about one file. Those whose refs name it come first;
// then those written while it was being edited (the item's paths). Superseded and dropped items
// are left out; retracted ones never reach recall.
export interface WhyResult {
  path: string;
  branch: string;
  refs: Item[];
  edited: Item[];
}

export async function whyPath(target: string, deps: ItemDeps): Promise<WhyResult> {
  const rel = repoRelative(deps.repo.root, target);
  const items = (await branchItems(deps)).filter((i) => i.state !== "superseded" && i.state !== "dropped");
  return {
    path: rel,
    branch: deps.repo.branch,
    refs: items.filter((i) => i.refs.includes(rel)),
    edited: items.filter((i) => !i.refs.includes(rel) && i.paths.includes(rel)),
  };
}

// A path typed from anywhere in the checkout, as the repo-relative form items carry. A path that
// does not resolve inside the root is taken as already relative.
function repoRelative(root: string, target: string): string {
  const rel = path.relative(root, path.resolve(target));
  if (!rel || rel.startsWith("..") || path.isAbsolute(rel)) return target.replace(/^\.\//, "").split(path.sep).join("/");
  return rel.split(path.sep).join("/");
}

export function renderWhy(r: WhyResult, now = Date.now()): string {
  const total = r.refs.length + r.edited.length;
  if (total === 0) return `${r.path}: no items on ${r.branch} name it or were written while it was being edited.`;
  const lines = [`${r.path}: ${total} item${total === 1 ? "" : "s"} on ${r.branch}`];
  for (const i of r.refs) lines.push(itemLine(i, now));
  if (r.edited.length > 0) {
    lines.push("", "Written while this file was being edited:");
    for (const i of r.edited) lines.push(itemLine(i, now));
  }
  return lines.join("\n");
}

function itemLine(i: Item, now: number): string {
  const p = parseProvenance(i.provenance);
  return `- ${shortId(i.id)} [${i.kind}] ${i.title} — ${i.body} (${who(p)}, ${age(now - i.created_at)})`;
}

// `meshpoint blame <id>`: one item with everything the platform knows about where it came from.
export async function blameItem(prefix: string, deps: ItemDeps): Promise<Item> {
  if (!prefix) throw new Error("blame needs an item id or prefix");
  const items = await branchItems(deps);
  const matches = items.filter((i) => i.id.startsWith(prefix));
  if (matches.length === 0) throw new Error(`no item on ${deps.repo.branch} starts with ${prefix}`);
  if (matches.length > 1) throw new Error(`${prefix} matches ${matches.length} items; give more characters`);
  return matches[0] as Item;
}

export function renderBlame(i: Item, now = Date.now()): string {
  const p = parseProvenance(i.provenance);
  const lines = [`${i.id} [${i.kind}] ${i.title}`, i.body, "", `by: ${who(p)}`, `source: ${sourceWord(i.source)}`];
  if (i.evidence) lines.push(`evidence: ${i.evidence}`);
  if (p.url) lines.push(`review: ${p.url}${p.pr ? ` (PR #${p.pr}${p.line ? `, line ${p.line}` : ""})` : ""}`);
  lines.push(`when: ${new Date(i.created_at).toISOString()} (${age(now - i.created_at)})${i.commit_sha ? ` at ${i.commit_sha.slice(0, 7)}` : ""}`);
  lines.push(`branch: ${i.branch}${i.key ? ` · key ${i.key}` : ""}`);
  const state = [i.state, i.confirmations > 0 ? `${i.confirmations} confirmation${i.confirmations === 1 ? "" : "s"}` : "", i.verified_at ? `verified ${age(now - i.verified_at)}` : "", i.stale_count > 0 ? `stale ${i.stale_count}×` : ""].filter(Boolean);
  lines.push(`state: ${state.join(", ")}`);
  if (i.superseded_by) lines.push(`superseded by: ${i.superseded_by}`);
  if (i.refs.length > 0) lines.push(`refs: ${i.refs.join(", ")}`);
  if (i.paths.length > 0) lines.push(`edited then: ${i.paths.join(", ")}`);
  if (i.check) lines.push(`check: ${i.check.glob} must not match ${i.check.pattern}${i.check.block ? " (blocks)" : ""}`);
  return lines.join("\n");
}

interface Provenance {
  agent: string;
  user: string;
  github: string;
  url: string;
  pr: number;
  line: number;
}

function parseProvenance(raw: string): Provenance {
  try {
    const p = JSON.parse(raw) as Partial<Record<keyof Provenance, unknown>>;
    return {
      agent: typeof p.agent === "string" ? p.agent : "",
      user: typeof p.user === "string" ? p.user : "",
      github: typeof p.github === "string" ? p.github : "",
      url: typeof p.url === "string" ? p.url : "",
      pr: typeof p.pr === "number" ? p.pr : 0,
      line: typeof p.line === "number" ? p.line : 0,
    };
  } catch {
    return { agent: raw, user: "", github: "", url: "", pr: 0, line: 0 };
  }
}

function sourceWord(s: ItemSource | undefined): string {
  switch (s) {
    case "human":
      return "human, a person wrote it";
    case "test":
      return "test, the writer ran something and attached the evidence";
    case "peer":
      return "peer, relayed from what a teammate said and not verified by the writer";
    default:
      return "agent, the writing agent's own observation";
  }
}

function who(p: Provenance): string {
  if (p.github) return `@${p.github} in a GitHub review`;
  if (p.agent.startsWith("import:")) return `imported from ${p.agent.slice(7)}${p.user ? ` by ${p.user}` : ""}`;
  return [p.user || "unknown user", p.agent ? `via ${p.agent}` : ""].filter(Boolean).join(" ");
}

function age(ms: number): string {
  const m = Math.floor(ms / 60_000);
  if (m < 1) return "just now";
  if (m < 60) return `${m}m ago`;
  const h = Math.floor(m / 60);
  if (h < 48) return `${h}h ago`;
  return `${Math.floor(h / 24)}d ago`;
}
