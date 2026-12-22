// Session handoff, client side. `meshpoint handoff @bob` arms the live session in this checkout;
// when its turn ends (or at once with --now) the CLI packs the harness transcript, the commits not
// on origin and the tracked diff, encrypts the bundle with a fresh key, uploads it, and freezes the
// session: its hooks refuse the next prompt until the offer is taken back (`keep`) or forked
// (`continue`). On bob's machine `meshpoint take <id>` downloads and decrypts the bundle, adds a
// git worktree next to his clone on the branch, applies the diff, installs the transcript into his
// harness's store when it is the same harness (Claude Code, Codex, pi) or writes a context packet
// for the next session start otherwise, and opens a Rex tab running the resume command.
import { execFileSync, spawnSync } from "node:child_process";
import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { HANDOFF_MAX_BYTES, MeshpointClient, type Fleet, type Handoff, type HandoffSummary, type Message } from "@meshpoint/sdk";
import { parseTranscript as parseClaudeCodeTranscript, type TranscriptEntry } from "./claude-code/transcript.js";
import { parseCodexTranscript } from "./codex/transcript.js";
import { repoContext, type Config, type RepoContext } from "./config.js";
import { shortMessageId } from "./inbox.js";
import { rexAvailable, rexLand, type Landing, type RexRun } from "./rex.js";

export const HANDOFF_VERSION = 1;
// A session mark older than this no longer says which session is live in a checkout.
export const SESSION_MARK_MAX_AGE_MS = 6 * 3_600_000;
// Harnesses whose own store takes the transcript back, so the session resumes natively.
export const NATIVE_HARNESSES: ReadonlySet<string> = new Set(["claude-code", "codex", "pi"]);
// Untracked files that never leave with a bundle, by name.
export const SECRET_FILE_RE = /(^|\/)(\.env(\..*)?|.*\.(pem|key|p12|pfx|keystore|jks)|id_(rsa|ed25519|ecdsa|dsa)(\.pub)?|\.npmrc|\.netrc|.*secret.*|.*credential.*|.*\.token)$/i;
// The context packet a harness without native resume gets at its next session start.
export const PACKET_CHARS = 12_000;

export interface SessionMark {
  session: string;
  harness: string;
  transcript?: string;
  pane?: string;
  at: number;
}

export interface ArmMark {
  to: string;
  title: string;
  withUntracked: boolean;
  root: string;
  session: string;
  harness: string;
  transcript?: string;
  at: number;
}

export interface FrozenMark {
  id: string;
  to: string;
  root: string;
  at: number;
}

function safe(name: string): string {
  return name.replace(/[^A-Za-z0-9._-]/g, "_");
}

function readJson<T>(file: string): T | null {
  try {
    return JSON.parse(readFileSync(file, "utf8")) as T;
  } catch {
    return null;
  }
}

function writeJson(file: string, value: unknown): void {
  mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  writeFileSync(file, JSON.stringify(value), { mode: 0o600 });
}

// On-disk records under the state directory: which session is live in each checkout (written by the
// hooks), which sessions are armed to hand off at turn end, which are frozen after one, and the
// context packets waiting for a session start.
export class Handoffs {
  constructor(private readonly dir: string) {}

  private file(kind: "sessions" | "arm" | "frozen" | "packets", name: string): string {
    return path.join(this.dir, "handoffs", kind, `${safe(name)}${kind === "packets" ? ".md" : ".json"}`);
  }

  // Every hook says which session it serves; rewritten only when something changed or a minute passed.
  seen(root: string, mark: Omit<SessionMark, "at">, now = Date.now()): void {
    const file = this.file("sessions", root);
    const prev = readJson<SessionMark>(file);
    if (prev && prev.session === mark.session && prev.harness === mark.harness && (prev.transcript ?? "") === (mark.transcript ?? "") && (prev.pane ?? "") === (mark.pane ?? "") && now - prev.at < 60_000) return;
    try {
      writeJson(file, { ...mark, at: now });
    } catch {
      // A record only.
    }
  }

  session(root: string, now = Date.now()): SessionMark | null {
    const mark = readJson<SessionMark>(this.file("sessions", root));
    return mark && now - mark.at <= SESSION_MARK_MAX_AGE_MS ? mark : null;
  }

  arm(mark: ArmMark): void {
    writeJson(this.file("arm", mark.session), mark);
  }

  armed(session: string): ArmMark | null {
    return readJson<ArmMark>(this.file("arm", session));
  }

  disarm(session: string): void {
    try {
      unlinkSync(this.file("arm", session));
    } catch {
      // Nothing armed.
    }
  }

  freeze(session: string, mark: FrozenMark): void {
    writeJson(this.file("frozen", session), mark);
  }

  frozen(session: string): FrozenMark | null {
    return readJson<FrozenMark>(this.file("frozen", session));
  }

  thaw(session: string): void {
    try {
      unlinkSync(this.file("frozen", session));
    } catch {
      // Nothing frozen.
    }
  }

  // The frozen or armed handoff of the checkout's live session, for `keep` and `continue` without an id.
  current(root: string, now = Date.now()): { session: string; frozen: FrozenMark | null; armed: ArmMark | null } | null {
    const mark = this.session(root, now);
    if (!mark) return null;
    return { session: mark.session, frozen: this.frozen(mark.session), armed: this.armed(mark.session) };
  }

  writePacket(root: string, text: string): string {
    const file = this.file("packets", root);
    mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    writeFileSync(file, text, { mode: 0o600 });
    return file;
  }

  // The packet for a checkout, once: the session start that reads it consumes it.
  takePacket(root: string): string | null {
    const file = this.file("packets", root);
    try {
      const text = readFileSync(file, "utf8");
      unlinkSync(file);
      return text;
    } catch {
      return null;
    }
  }
}

export type Git = (args: string[], cwd: string) => string | null;

export function defaultGit(args: string[], cwd: string): string | null {
  try {
    return execFileSync("git", args, { cwd, stdio: ["ignore", "pipe", "ignore"], timeout: 60_000, maxBuffer: 256 * 1024 * 1024 }).toString().replace(/\n$/, "");
  } catch {
    return null;
  }
}

function gitOk(args: string[], cwd: string): boolean {
  return spawnSync("git", args, { cwd, stdio: "ignore", timeout: 120_000 }).status === 0;
}

export interface Manifest {
  version: number;
  harness: string;
  session: string;
  project: string;
  branch: string;
  head: string;
  base: string;
  commits: number;
  files: number;
  // Repository-relative paths of the untracked files that travel, and of those left behind by name.
  untracked: string[];
  skipped: string[];
  transcript: string | null;
  title: string;
  root: string;
  machine: string;
  created_at: number;
}

export interface Packed {
  file: string;
  bytes: Uint8Array;
  manifest: Manifest;
  summary: HandoffSummary;
}

// The bundle: transcript.jsonl, commits.bundle (base..HEAD, base the merge-base with origin's copy of
// the branch or its default branch), tracked.diff (`git diff HEAD --binary`), untracked/ when asked,
// and manifest.json, as one gzip tar.
export function packBundle(opts: { repo: RepoContext; harness: string; session: string; transcript?: string; title: string; withUntracked: boolean; machine: string; workDir: string; git?: Git; now?: number }): Packed {
  const git = opts.git ?? defaultGit;
  const { root } = opts.repo;
  const work = path.join(opts.workDir, "bundle");
  rmSync(opts.workDir, { recursive: true, force: true });
  mkdirSync(work, { recursive: true, mode: 0o700 });
  const head = git(["rev-parse", "HEAD"], root);
  if (!head) throw new Error(`${root} has no commits to hand off`);
  const upstream = git(["rev-parse", "--verify", "--quiet", `origin/${opts.repo.branch}`], root) ? `origin/${opts.repo.branch}` : git(["rev-parse", "--verify", "--quiet", "origin/HEAD"], root) ? "origin/HEAD" : null;
  const base = upstream ? (git(["merge-base", "HEAD", upstream], root) ?? "") : "";
  const commits = base && base !== head ? Number(git(["rev-list", "--count", `${base}..HEAD`], root) ?? 0) : 0;
  if (commits > 0 && !gitOk(["bundle", "create", path.join(work, "commits.bundle"), `${base}..HEAD`], root)) throw new Error("git bundle create failed");
  const changed = (git(["diff", "HEAD", "--name-only"], root) ?? "").split("\n").filter(Boolean);
  if (changed.length > 0) {
    const diff = execFileSync("git", ["diff", "HEAD", "--binary"], { cwd: root, maxBuffer: 256 * 1024 * 1024 });
    writeFileSync(path.join(work, "tracked.diff"), diff);
  }
  const others = (git(["ls-files", "--others", "--exclude-standard"], root) ?? "").split("\n").filter(Boolean);
  const skipped = others.filter((f) => SECRET_FILE_RE.test(f));
  const untracked = opts.withUntracked ? others.filter((f) => !SECRET_FILE_RE.test(f)) : [];
  for (const f of untracked) {
    const to = path.join(work, "untracked", f);
    mkdirSync(path.dirname(to), { recursive: true });
    cpSync(path.join(root, f), to);
  }
  let transcript: string | null = null;
  if (opts.transcript && existsSync(opts.transcript)) {
    transcript = path.basename(opts.transcript);
    cpSync(opts.transcript, path.join(work, "transcript.jsonl"));
  }
  const manifest: Manifest = {
    version: HANDOFF_VERSION,
    harness: opts.harness,
    session: opts.session,
    project: opts.repo.project,
    branch: opts.repo.branch,
    head,
    base,
    commits,
    files: changed.length,
    untracked,
    skipped,
    transcript,
    title: opts.title,
    root,
    machine: opts.machine,
    created_at: opts.now ?? Date.now(),
  };
  writeFileSync(path.join(work, "manifest.json"), JSON.stringify(manifest, null, 2));
  const file = path.join(opts.workDir, "bundle.tgz");
  const tar = spawnSync("tar", ["-czf", file, "-C", work, "."], { stdio: "ignore" });
  if (tar.status !== 0) throw new Error("tar failed while packing the bundle");
  const bytes = new Uint8Array(readFileSync(file));
  if (bytes.length > HANDOFF_MAX_BYTES) throw new Error(`the bundle is ${(bytes.length / 1024 / 1024).toFixed(1)} MiB; a handoff carries at most ${HANDOFF_MAX_BYTES / 1024 / 1024} MiB. Leave untracked files out or push some commits first`);
  const summary: HandoffSummary = { title: opts.title, commits, files: changed.length, untracked: untracked.length, head: head.slice(0, 12), base: base.slice(0, 12), transcript: transcript !== null };
  return { file, bytes, manifest, summary };
}

// AES-256-GCM: a 12-byte nonce, the ciphertext, the 16-byte tag.
export function encryptBundle(plain: Uint8Array, key: Uint8Array): Uint8Array {
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  const body = Buffer.concat([cipher.update(plain), cipher.final()]);
  return new Uint8Array(Buffer.concat([iv, body, cipher.getAuthTag()]));
}

export function decryptBundle(sealed: Uint8Array, key: Uint8Array): Uint8Array {
  if (sealed.length < 28) throw new Error("the bundle is too short to be a sealed handoff");
  const iv = sealed.subarray(0, 12);
  const tag = sealed.subarray(sealed.length - 16);
  const body = sealed.subarray(12, sealed.length - 16);
  const decipher = createDecipheriv("aes-256-gcm", key, iv);
  decipher.setAuthTag(tag);
  return new Uint8Array(Buffer.concat([decipher.update(body), decipher.final()]));
}

export function b64url(bytes: Uint8Array): string {
  return Buffer.from(bytes).toString("base64").replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

export function b64urlDecode(s: string): Uint8Array {
  return new Uint8Array(Buffer.from(s.replace(/-/g, "+").replace(/_/g, "/"), "base64"));
}

export interface HandoffDeps {
  config: Config;
  machine: string;
  handoffs: Handoffs;
  workDir: string;
  fetch?: typeof fetch;
  git?: Git;
  now?: () => number;
  // Resolves a checkout to its project and branch; tests pass their own.
  repoContext?: (cwd: string) => RepoContext | null;
}

function clientFor(deps: HandoffDeps, repo: RepoContext, session?: string): MeshpointClient {
  return new MeshpointClient({ baseUrl: deps.config.baseUrl, token: deps.config.token, project: repo.project, branch: repo.branch, ...(session ? { session } : {}), ...(deps.fetch ? { fetch: deps.fetch } : {}) });
}

// The armed handoff of a session, carried out: pack, encrypt, announce, upload, freeze.
export async function executeHandoff(arm: ArmMark, deps: HandoffDeps): Promise<Handoff> {
  const repo = (deps.repoContext ?? repoContext)(arm.root);
  if (!repo) throw new Error(`${arm.root} is no longer a git checkout with an origin remote`);
  const packed = packBundle({ repo, harness: arm.harness, session: arm.session, ...(arm.transcript ? { transcript: arm.transcript } : {}), title: arm.title, withUntracked: arm.withUntracked, machine: deps.machine, workDir: deps.workDir, ...(deps.git ? { git: deps.git } : {}), ...(deps.now ? { now: deps.now() } : {}) });
  try {
    const key = randomBytes(32);
    const sealed = encryptBundle(packed.bytes, key);
    const client = clientFor(deps, repo, arm.session);
    const made = await client.handoffCreate({ to: arm.to, harness: arm.harness, session: arm.session, machine: deps.machine, summary: packed.summary, size: sealed.length, key: b64url(key) });
    const { handoff } = await client.handoffUpload(made.id, sealed);
    deps.handoffs.disarm(arm.session);
    deps.handoffs.freeze(arm.session, { id: handoff.id, to: `@${handoff.to_handle}${handoff.to_machine ? `/${handoff.to_machine}` : ""}`, root: arm.root, at: deps.now?.() ?? Date.now() });
    return handoff;
  } finally {
    rmSync(deps.workDir, { recursive: true, force: true });
  }
}

export function renderHandoff(h: Handoff, now = Date.now()): string {
  const s = h.summary;
  const parts = [`${s.commits} commit${s.commits === 1 ? "" : "s"}`, `${s.files} file${s.files === 1 ? "" : "s"} changed`];
  if (s.untracked > 0) parts.push(`${s.untracked} untracked`);
  if (!s.transcript) parts.push("no transcript");
  const to = `@${h.to_handle}${h.to_machine ? `/${h.to_machine}` : ""}`;
  const state =
    h.state === "offered"
      ? `offered ${age(now - (h.offered_at ?? h.created_at))}, not yet taken`
      : h.state === "taken"
        ? `taken ${age(now - (h.taken_at ?? now))} by ${h.taken_agent ?? "an agent"}${h.taken_machine ? ` on ${h.taken_machine}` : ""}${h.continued_at ? "; sender continued in a fork" : ""}`
        : h.state;
  return `handoff ${h.id}: @${h.from_handle} → ${to}, ${projectLabel(h.project)} @ ${h.branch} (${h.harness}; ${parts.join(", ")})${s.title ? `: ${s.title}` : ""}. ${state}.`;
}

// The reason a frozen session's hook gives for refusing a prompt.
export function renderFrozen(mark: FrozenMark, h: Handoff | null, now = Date.now()): string {
  const who = h ? `@${h.to_handle}${h.to_machine ? `/${h.to_machine}` : ""}` : mark.to;
  const state = !h ? "the platform could not be reached" : h.state === "taken" ? `taken ${age(now - (h.taken_at ?? now))} by ${h.taken_agent ?? "an agent"}${h.taken_machine ? ` on ${h.taken_machine}` : ""}` : h.state === "offered" ? `offered ${age(now - (h.offered_at ?? mark.at))}, not yet taken` : h.state;
  return `This session was handed to ${who} (${state}). Its work continues there; prompts here are refused. \`meshpoint continue\` forks it so you can go on here as well${h?.state === "offered" ? "; `meshpoint keep` takes the offer back while nobody has taken it" : ""}.`;
}

function age(ms: number): string {
  const m = Math.floor(ms / 60_000);
  if (m < 1) return "just now";
  if (m < 60) return `${m}m ago`;
  const h = Math.floor(m / 60);
  return h < 48 ? `${h}h ago` : `${Math.floor(h / 24)}d ago`;
}

function projectLabel(project: string): string {
  const parts = project.split("--");
  return parts.length >= 3 ? parts.slice(1).join("/") : project;
}

// A handoff offer as the hooks show it to the agent: the user decides, the agent only relays.
export function renderHandoffMessage(m: Message, now: number): string {
  return `Meshpoint handoff ${shortMessageId(m.id)} from @${m.from_handle} (sent ${age(now - m.sent_at)}): ${JSON.stringify(m.text)}`;
}

// Where a harness keeps its sessions, and how a session file is found by id.
export function harnessStores(home = homedir(), env: NodeJS.ProcessEnv = process.env) {
  return {
    "claude-code": path.join(env.CLAUDE_CONFIG_DIR || path.join(home, ".claude"), "projects"),
    codex: path.join(env.CODEX_HOME || path.join(home, ".codex"), "sessions"),
    pi: path.join(env.PI_CODING_AGENT_DIR || path.join(home, ".pi", "agent"), "sessions"),
  } as const;
}

export function claudeProjectDir(cwd: string): string {
  return cwd.replace(/[^A-Za-z0-9]/g, "-");
}

export function piSessionDir(cwd: string): string {
  return `-${cwd.replace(/[^A-Za-z0-9]/g, "-")}--`;
}

function* walk(dir: string, depth: number): Generator<string> {
  let entries: string[];
  try {
    entries = readdirSync(dir);
  } catch {
    return;
  }
  for (const e of entries) {
    const full = path.join(dir, e);
    let st;
    try {
      st = statSync(full);
    } catch {
      continue;
    }
    if (st.isDirectory()) {
      if (depth > 0) yield* walk(full, depth - 1);
    } else yield full;
  }
}

// The transcript file of a session the hooks did not name (pi and Codex hand the id, not the path).
export function findTranscript(harness: string, session: string, home = homedir(), env: NodeJS.ProcessEnv = process.env): string | null {
  const stores = harnessStores(home, env);
  if (harness === "claude-code") {
    for (const f of walk(stores["claude-code"], 1)) if (path.basename(f) === `${session}.jsonl`) return f;
  } else if (harness === "codex") {
    for (const f of walk(stores.codex, 4)) if (path.basename(f).endsWith(`-${session}.jsonl`) && path.basename(f).startsWith("rollout-")) return f;
  } else if (harness === "pi") {
    for (const f of walk(stores.pi, 1)) if (path.basename(f).endsWith(`_${session}.jsonl`)) return f;
  }
  return null;
}

// Puts a transcript into the taker's own harness store under the worktree, with the records' working
// directory rewritten so the harness lists it there, and names the command that resumes it.
export function installTranscript(opts: { harness: string; transcript: string; manifest: Manifest; worktree: string; home?: string; env?: NodeJS.ProcessEnv; now?: number }): string[] | null {
  const home = opts.home ?? homedir();
  const env = opts.env ?? process.env;
  const stores = harnessStores(home, env);
  const raw = readFileSync(opts.transcript, "utf8");
  const rewritten = raw
    .split("\n")
    .map((line) => {
      if (!line.trim()) return line;
      try {
        const r = JSON.parse(line) as Record<string, unknown>;
        if (typeof r.cwd === "string") r.cwd = opts.worktree;
        if (typeof r.gitBranch === "string") r.gitBranch = opts.manifest.branch;
        const payload = r.payload;
        if (payload !== null && typeof payload === "object" && typeof (payload as Record<string, unknown>).cwd === "string") {
          (payload as Record<string, unknown>).cwd = opts.worktree;
          if (Array.isArray((payload as Record<string, unknown>).runtime_workspace_roots)) (payload as Record<string, unknown>).runtime_workspace_roots = [opts.worktree];
        }
        return JSON.stringify(r);
      } catch {
        return line;
      }
    })
    .join("\n");
  const session = opts.manifest.session;
  if (opts.harness === "claude-code") {
    const dir = path.join(stores["claude-code"], claudeProjectDir(opts.worktree));
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    writeFileSync(path.join(dir, `${session}.jsonl`), rewritten, { mode: 0o600 });
    return ["claude", "--resume", session];
  }
  if (opts.harness === "codex") {
    const d = new Date(opts.now ?? Date.now());
    const dir = path.join(stores.codex, String(d.getUTCFullYear()), String(d.getUTCMonth() + 1).padStart(2, "0"), String(d.getUTCDate()).padStart(2, "0"));
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const name = opts.manifest.transcript?.startsWith("rollout-") ? opts.manifest.transcript : `rollout-${d.toISOString().replace(/[:.]/g, "-")}-${session}.jsonl`;
    writeFileSync(path.join(dir, name), rewritten, { mode: 0o600 });
    return ["codex", "resume", session];
  }
  if (opts.harness === "pi") {
    const dir = path.join(stores.pi, piSessionDir(opts.worktree));
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const name = opts.manifest.transcript?.endsWith(`_${session}.jsonl`) ? opts.manifest.transcript : `${new Date(opts.now ?? Date.now()).toISOString().replace(/[:.]/g, "-")}_${session}.jsonl`;
    const file = path.join(dir, name);
    writeFileSync(file, rewritten, { mode: 0o600 });
    return ["pi", "--session", file];
  }
  return null;
}

function piEntries(jsonl: string): TranscriptEntry[] {
  const out: TranscriptEntry[] = [];
  for (const line of jsonl.split("\n")) {
    if (!line.trim()) continue;
    try {
      const r = JSON.parse(line) as { type?: string; message?: { role?: string; content?: unknown }; timestamp?: string };
      if (r.type !== "message" || !r.message) continue;
      const role = r.message.role;
      if (role !== "user" && role !== "assistant") continue;
      const c = r.message.content;
      const text = typeof c === "string" ? c : Array.isArray(c) ? c.map((x) => (x && typeof x === "object" && (x as { type?: string }).type === "text" ? String((x as { text?: string }).text ?? "") : "")).join("\n") : "";
      if (text.trim()) out.push({ role, text: text.trim(), paths: [], at: r.timestamp ? Date.parse(r.timestamp) || 0 : 0 });
    } catch {
      continue;
    }
  }
  return out;
}

export function transcriptEntries(harness: string, jsonl: string): TranscriptEntry[] {
  if (harness === "codex") return parseCodexTranscript(jsonl);
  if (harness === "pi") return piEntries(jsonl);
  return parseClaudeCodeTranscript(jsonl);
}

// The context packet for a harness that cannot resume the transcript: where the work stands, what
// changed, then the conversation newest first within the budget.
export function renderPacket(h: Handoff, manifest: Manifest, entries: readonly TranscriptEntry[], worktree: string): string {
  const head = [
    `# Handed over from @${h.from_handle}: ${projectLabel(h.project)} @ ${manifest.branch}`,
    "",
    `This checkout (${worktree}) continues a ${manifest.harness} session that @${h.from_handle} handed to you${manifest.title ? `. Where it stands: ${manifest.title}` : ""}.`,
    `It carries ${manifest.commits} commit${manifest.commits === 1 ? "" : "s"} not on origin and ${manifest.files} changed file${manifest.files === 1 ? "" : "s"}${manifest.untracked.length > 0 ? `, plus ${manifest.untracked.length} untracked file${manifest.untracked.length === 1 ? "" : "s"}` : ""}. Read the diff before you build on it.`,
  ];
  if (manifest.skipped.length > 0) head.push(`Left behind by name (secrets never travel): ${manifest.skipped.join(", ")}.`);
  const lines = [...head, "", "## The conversation, newest first", ""];
  let used = lines.join("\n").length;
  for (const e of [...entries].reverse()) {
    const text = e.text.length > 1500 ? `${e.text.slice(0, 1500)}…` : e.text;
    const line = `- ${e.role}: ${text.replace(/\n+/g, " ")}`;
    if (used + line.length > PACKET_CHARS) break;
    lines.push(line);
    used += line.length + 1;
  }
  if (entries.length === 0) lines.push("- (no transcript travelled with this handoff)");
  return `${lines.join("\n")}\n`;
}

export interface TakeDeps extends HandoffDeps {
  cwd: string;
  home?: string;
  env?: NodeJS.ProcessEnv;
  rexRun?: RexRun;
  // Yes or no to the offer; absent means already confirmed.
  confirm?: (text: string) => Promise<boolean>;
}

export interface TakeOptions {
  // Take without the question.
  yes?: boolean;
  // Where the worktree goes; default next to the clone as <repo>--<branch>.
  dir?: string;
  // The harness to land in; default the sender's when it is installed here, else a context packet.
  as?: string;
  // Do not open a Rex tab.
  noRex?: boolean;
  // The clone of the project when the current directory is not one.
  repo?: string;
}

export interface Taken {
  handoff: Handoff;
  manifest: Manifest;
  worktree: string;
  branch: string;
  applied: { commits: number; diff: boolean; untracked: number };
  skipped: string[];
  resume: string[] | null;
  packet: string | null;
  landing: Landing | null;
  warnings: string[];
}

function has(cmd: string): boolean {
  return spawnSync(cmd, ["--version"], { stdio: "ignore", timeout: 10_000 }).status !== null;
}

// `meshpoint take <id>`.
export async function takeHandoff(id: string, deps: TakeDeps, opts: TakeOptions = {}): Promise<Taken> {
  const probe = new MeshpointClient({ baseUrl: deps.config.baseUrl, token: deps.config.token, project: "_", branch: "_", ...(deps.fetch ? { fetch: deps.fetch } : {}) });
  const { handoff: offer } = await probe.handoff(id);
  const repoDir = opts.repo ?? deps.cwd;
  const repo = (deps.repoContext ?? repoContext)(repoDir);
  if (!repo || repo.project !== offer.project) {
    const parts = offer.project.split("--");
    const url = parts.length >= 3 ? `https://${parts[0]}/${parts.slice(1).join("/")}.git` : offer.project;
    throw new Error(`run this inside your clone of ${projectLabel(offer.project)} (or pass --repo <path>); without one: git clone ${url}`);
  }
  if (offer.state !== "offered") throw new Error(renderHandoff(offer, deps.now?.() ?? Date.now()));
  if (!opts.yes) {
    if (!deps.confirm) throw new Error(`${renderHandoff(offer, deps.now?.() ?? Date.now())}\nTaking it adds a worktree next to this clone and installs the transcript in your harness. Pass --yes to proceed.`);
    if (!(await deps.confirm(renderHandoff(offer, deps.now?.() ?? Date.now())))) throw new Error("not taken");
  }
  const taken = await probe.handoffTake(id, { session: offer.from_session, machine: deps.machine });
  const key = b64urlDecode(taken.key);
  const target = probe.handoffBundle(id);
  const res = await (deps.fetch ?? fetch)(target.url, { headers: target.headers });
  if (res.status !== 200) throw new Error(`bundle download failed: ${res.status} ${await res.text()}`);
  const plain = decryptBundle(new Uint8Array(await res.arrayBuffer()), key);
  const work = path.join(deps.workDir, "take");
  rmSync(deps.workDir, { recursive: true, force: true });
  mkdirSync(work, { recursive: true, mode: 0o700 });
  const warnings: string[] = [];
  try {
    const tgz = path.join(deps.workDir, "bundle.tgz");
    writeFileSync(tgz, plain, { mode: 0o600 });
    if (spawnSync("tar", ["-xzf", tgz, "-C", work], { stdio: "ignore" }).status !== 0) throw new Error("tar failed while opening the bundle");
    const manifest = readJson<Manifest>(path.join(work, "manifest.json"));
    if (!manifest || manifest.version !== HANDOFF_VERSION) throw new Error("the bundle has no manifest this version of meshpoint reads");
    const git = deps.git ?? defaultGit;

    git(["fetch", "origin"], repo.root);
    const bundleFile = path.join(work, "commits.bundle");
    if (manifest.commits > 0) {
      if (!existsSync(bundleFile)) throw new Error("the bundle names commits but carries none");
      if (!gitOk(["bundle", "verify", bundleFile], repo.root)) throw new Error("git cannot verify the commits bundle against this clone; fetch origin and try again");
      if (!gitOk(["fetch", bundleFile, "HEAD"], repo.root)) throw new Error("git fetch from the bundle failed");
    } else if (!git(["cat-file", "-e", `${manifest.head}^{commit}`], repo.root) && !gitOk(["cat-file", "-e", `${manifest.head}^{commit}`], repo.root)) {
      throw new Error(`commit ${manifest.head.slice(0, 12)} is not in this clone; fetch origin first`);
    }
    const repoName = path.basename(repo.root);
    const branchDir = manifest.branch.replace(/[^A-Za-z0-9._-]/g, "-");
    const worktree = opts.dir ? path.resolve(deps.cwd, opts.dir) : path.join(path.dirname(repo.root), `${repoName}--${branchDir}`);
    if (existsSync(worktree)) throw new Error(`${worktree} exists; pass --dir <path> for the worktree`);
    let branch = manifest.branch;
    if (!gitOk(["worktree", "add", "-B", branch, worktree, manifest.head], repo.root)) {
      branch = `${manifest.branch}-handoff`;
      if (!gitOk(["worktree", "add", "-B", branch, worktree, manifest.head], repo.root)) throw new Error(`git worktree add failed for ${worktree}`);
      warnings.push(`${manifest.branch} is checked out elsewhere in this clone; the worktree is on ${branch}`);
    }
    const applied = { commits: manifest.commits, diff: false, untracked: 0 };
    const diffFile = path.join(work, "tracked.diff");
    if (existsSync(diffFile)) {
      if (gitOk(["apply", "--binary", diffFile], worktree)) applied.diff = true;
      else warnings.push(`the tracked diff did not apply cleanly; it is at ${path.join(worktree, ".meshpoint-handoff.diff")}`);
      if (!applied.diff) cpSync(diffFile, path.join(worktree, ".meshpoint-handoff.diff"));
    }
    const untrackedDir = path.join(work, "untracked");
    if (existsSync(untrackedDir)) {
      for (const f of manifest.untracked) {
        const from = path.join(untrackedDir, f);
        if (!existsSync(from)) continue;
        mkdirSync(path.dirname(path.join(worktree, f)), { recursive: true });
        cpSync(from, path.join(worktree, f));
        applied.untracked += 1;
      }
    }

    const transcript = path.join(work, "transcript.jsonl");
    const harness = opts.as ?? (NATIVE_HARNESSES.has(manifest.harness) && has(manifest.harness === "claude-code" ? "claude" : manifest.harness) ? manifest.harness : "packet");
    let resume: string[] | null = null;
    let packet: string | null = null;
    if (NATIVE_HARNESSES.has(harness) && harness === manifest.harness && existsSync(transcript)) {
      resume = installTranscript({ harness, transcript, manifest, worktree, ...(deps.home ? { home: deps.home } : {}), ...(deps.env ? { env: deps.env } : {}), ...(deps.now ? { now: deps.now() } : {}) });
    } else {
      const entries = existsSync(transcript) ? transcriptEntries(manifest.harness, readFileSync(transcript, "utf8")) : [];
      packet = deps.handoffs.writePacket(worktree, renderPacket(taken.handoff, manifest, entries, worktree));
      if (harness !== "packet" && harness !== manifest.harness) warnings.push(`${harness} resumes from a context packet at its next session start in ${worktree}; the ${manifest.harness} transcript cannot be opened natively there`);
    }

    let landing: Landing | null = null;
    if (!opts.noRex && resume && rexAvailable(deps.rexRun ?? undefined)) {
      landing = rexLand({ root: repo.root, cwd: worktree, label: `@${taken.handoff.from_handle} → ${branch}`, sessionLabel: repoName, command: resume, ...(deps.rexRun ? { run: deps.rexRun } : {}) });
      if (!landing) warnings.push("Rex did not open a tab; run the resume command yourself");
    }
    return { handoff: taken.handoff, manifest, worktree, branch, applied, skipped: manifest.skipped, resume, packet, landing, warnings };
  } finally {
    rmSync(deps.workDir, { recursive: true, force: true });
  }
}

export function renderTaken(t: Taken): string {
  const lines = [`took handoff ${t.handoff.id} from @${t.handoff.from_handle}: ${projectLabel(t.handoff.project)} @ ${t.branch}`, `  worktree ${t.worktree}`, `  ${t.applied.commits} commit${t.applied.commits === 1 ? "" : "s"} fetched${t.applied.diff ? ", tracked diff applied" : t.manifest.files > 0 ? ", tracked diff NOT applied" : ""}${t.applied.untracked > 0 ? `, ${t.applied.untracked} untracked file${t.applied.untracked === 1 ? "" : "s"} copied` : ""}`];
  if (t.skipped.length > 0) lines.push(`  left behind by name: ${t.skipped.join(", ")}`);
  if (t.resume) {
    lines.push(t.landing ? `  opened in Rex (${t.landing.created === "window" ? "new tab in the session that holds the repo" : "new session"}): ${t.resume.join(" ")}` : `  resume: cd ${t.worktree} && ${t.resume.join(" ")}`);
  } else if (t.packet) {
    lines.push(`  context packet written; the next session start in the worktree reads it`);
  }
  for (const w of t.warnings) lines.push(`  note: ${w}`);
  return lines.join("\n");
}

// `meshpoint now`.
export function renderNow(fleet: Fleet, now = Date.now()): string {
  const lines: string[] = [];
  if (fleet.offers.length > 0) {
    lines.push("Waiting");
    for (const h of fleet.offers) lines.push(`  ${renderHandoff(h, now)}`);
  }
  const live = fleet.members.flatMap((m) => m.sessions.map((s) => ({ m, s }))).sort((a, b) => (a.s.state === "blocked" ? -1 : b.s.state === "blocked" ? 1 : b.s.at - a.s.at));
  lines.push(lines.length > 0 ? "" : "", "Live");
  if (live.length === 0) lines.push("  nobody's agent is running right now");
  for (const { m, s } of live) {
    const where = `${projectLabel(s.project)} @ ${s.branch}`;
    const bits = [s.machine, s.harness ?? s.agent, where, s.state ? `${s.state} (${age(now - s.at)})` : age(now - s.at), s.pane ? `pane ${s.pane}` : ""].filter(Boolean);
    lines.push(`  @${m.handle}  ${bits.join("  ")}`);
  }
  const machines = fleet.members.filter((m) => m.machines.length > 0);
  if (machines.length > 0) {
    lines.push("", "Machines");
    for (const m of machines) lines.push(`  @${m.handle}  ${m.machines.map((x) => `${x.label} (seen ${age(now - x.last_seen)})`).join(", ")}`);
  }
  if (fleet.claims.length > 0) {
    lines.push("", "Claims");
    for (const c of fleet.claims) {
      const who = fleet.members.find((m) => m.user === c.user)?.handle ?? c.user;
      lines.push(`  @${who} holds "${c.title}" (${c.kind}) on ${projectLabel(c.project)} @ ${c.branch}, since ${age(now - c.started_at)}`);
    }
  }
  return lines.join("\n").replace(/^\n/, "");
}
