import path from "node:path";
import { isExpired, MeshpointClient, MeshpointError, redact, type Claim, type ClaimNotice, type HookStats, type Item, type Message, type Presence, type PresenceState, type RecallResponse , type TurnCommit } from "@meshpoint/sdk";
import { committedConventions, committedPrinciples, ORG_END, ORG_START, type CommittedConventions } from "./agents-md.js";
import { evaluateChecks, renderViolation, type Violation } from "./checks.js";
import { CHECKPOINT_CHARS, CHECKPOINT_TURNS, type Checkpoints } from "./checkpoints.js";
import { SKILL_NAME } from "./claude-code/skill.js";
import { detectCorrections, isCorrection, renderCorrections } from "./corrections.js";
import type { TranscriptEntry } from "./claude-code/transcript.js";
import { resolveVerbosity, type Config, type RepoContext, type Verbosity } from "./config.js";
import type { Health } from "./health.js";
import { sourceTag, renderClaimBlock, budgetLine, detailsOf, instructionFiles, instructionTokens, itemsForFile, PRECEDENCE_LINE, renderEditNotice, renderImportNudge, staleForFile, type SessionCache } from "./context.js";
import { shortId } from "./items.js";
import { INBOX_CHECK_MS, INBOX_WAIT_MS, renderMessages, SOCKET_RETRY_MS, type InboxLog } from "./inbox.js";
import { renderFrozen, type Handoffs } from "./handoff.js";
import type { RelayPending } from "./relay.js";
import { commitOf } from "./changes.js";
import type { MergeForecast } from "./forecast.js";
import { renderRecovery } from "./recovery.js";
import { directDependencies } from "./lockfile.js";
import type { Spool, SpooledTurn } from "./spool.js";
import type { Touched } from "./touched.js";
import { gitRunner, revertedNote, sightings, verifyDetailed, type Detail, type Verdict } from "./verify.js";

// Checks that need the checkout: verification of items, the search for instruction files, and the
// conventions the harness already reads from a committed AGENTS.md block.
export interface LocalChecks {
  // A verdict per item, with the reason when the checkout found one (CLI 1.30 and later).
  verify(items: readonly Item[]): Map<string, Verdict | Detail>;
  instructionFiles(): string[];
  // Token size of each instruction file, for the budget line under the inject header.
  instructionTokens?(): Array<{ file: string; tokens: number }>;
  committedConventions?(): CommittedConventions | null;
  // The file that already holds the organization's team principles block, or null.
  committedPrinciples?(): string | null;
  // HEAD as sha and subject, for a turn that ran a commit.
  head?(): TurnCommit | undefined;
}

export function localChecks(root: string, harness?: string): LocalChecks {
  const git = gitRunner(root);
  return {
    verify: (items) => verifyDetailed(items, root, { git }),
    instructionFiles: () => instructionFiles(git),
    instructionTokens: () => instructionTokens(root, instructionFiles(git)),
    committedConventions: () => (harness ? committedConventions(root, harness) : null),
    committedPrinciples: () => (harness ? committedPrinciples(root, harness) : null),
    head: () => commitOf(git(["rev-parse", "HEAD"]), git(["log", "-1", "--format=%s"])),
  };
}

export interface TapCoreDeps {
  config: Config;
  repo: RepoContext;
  // The harness's own session id; spool files and nudge records are keyed by it.
  session: string;
  spool: Spool;
  checkpoints: Checkpoints;
  now?: () => number;
  fetch?: typeof fetch;
  // Longest the session-start inject waits for teammates after items have arrived.
  presenceWaitMs?: number;
  // Called once after a 401 (org key rotated, token revoked); returns the renewed config or null.
  refresh?: () => Promise<Config | null>;
  // Files edited on the branch, for the next checkpoint's items. Absent: not recorded.
  touched?: Touched;
  // Session-start items and edit notices already shown, for the edit hook. Absent: no edit context.
  cache?: SessionCache;
  // Verification against the checkout and the import nudge. Absent: items are not verified.
  local?: LocalChecks;
  // Per-run counts (reached the platform or failed open, time spent). Absent: not recorded.
  health?: Health;
  // The checkout's direct dependencies as `name@version`, for upstream items. Absent: read from the lockfile.
  packages?: () => string[];
  // The harness the hooks run in, for the health counts.
  harness?: string;
  // What the nudge lets the agent say about a checkpoint. Absent: resolved from the project file,
  // then the user's config, then quiet.
  verbosity?: Verbosity;
  // Where messages a tap took are written before the agent sees them. Absent: not logged.
  inboxLog?: InboxLog;
  // Opens the inbox WebSocket; tests pass a fake. Absent: the runtime's WebSocket.
  websocket?: (url: string, headers: Record<string, string>) => InboxSocket;
  // Session handoff records (which session is live here, armed, frozen, packets). Absent: no handoffs.
  handoffs?: Handoffs;
  // Starts the detached process that carries out an armed handoff once the turn ends.
  spawnHandoff?: (session: string) => void;
  // This machine's label and the Rex pane the harness runs in, sent with every inbox call.
  machine?: string;
  pane?: string;
  // Shows a waiting handoff offer on the terminal (Rex OSC 7501). Absent: nothing shown.
  notify?: (msg: string) => void;
  // Messages the relay took for this checkout and left for the hooks. Absent: no relay here.
  relayPending?: RelayPending;
  // Merge forecast against teammates' committed changes at the edit. Absent: change lines carry none.
  forecast?: MergeForecast;
}

// The slice of a WebSocket the inbox uses.
export interface InboxSocket {
  addEventListener(type: "message", listener: (event: { data: unknown }) => void): void;
  addEventListener(type: "close" | "error", listener: () => void): void;
  send(data: string): void;
  close(): void;
}

// The hook events the health counts know, independent of a harness's own event names.
export type HookEvent = "start" | "edit" | "prompt" | "reply" | "end" | "inbox";

const DEFAULT_PRESENCE_WAIT_MS = 1500;
// The inject is cut to this many tokens of items; the request asks for everything so the
// verification pass and the edit hook see the whole branch.
export const INJECT_BUDGET_TOKENS = 3000;
const ALL_ITEMS_BUDGET = 100_000;
// Longest the session-start hook waits for the platform to take the sightings.
const VERIFY_SEND_WAIT_MS = 800;
// Longest an edit waits for presence from the origin before the local items go out alone.
const EDIT_WAIT_MS = 1000;
// Longest a hook waits for the platform to take a state change before moving on.
const STATE_WAIT_MS = 800;
const STALE_LIST_MAX = 20;
// Harnesses that feed the nudge back as a user prompt (Cursor) match on this to keep it out of the capture.
export const NUDGE_PREFIX = "Meshpoint checkpoint due";
const STALE_NUDGE_MAX = 3;

function toDetails(m: ReadonlyMap<string, Verdict | Detail>): Map<string, Detail> {
  return new Map([...m].map(([id, d]) => [id, typeof d === "string" ? { verdict: d } : d]));
}

type SendResult = "ok" | "failed" | "unauthorized";

// What one hook run produced and whether the platform answered in time.
interface Outcome<T> {
  out: T;
  reached: boolean;
}

// One harness session's side of the mesh, independent of how the harness delivers events: recall
// and presence rendered for injection at start, turns spooled and flushed in 60s batches, and the
// checkpoint nudge once enough replies pile up. Every method swallows mesh failures: a broken
// mesh must never break the harness.
export class Tap {
  private config: Config;

  constructor(private readonly deps: TapCoreDeps) {
    this.config = deps.config;
  }

  get repo(): RepoContext {
    return this.deps.repo;
  }

  // The harness session this tap serves; claims made through the MCP server are held for it.
  get session(): string {
    return this.deps.session;
  }

  // The context block for the start of a session, or "" when there is nothing to say.
  async start(): Promise<string> {
    return this.timed("start", async () => {
      const packages = this.packages();
      const { recall, presence, claims } = await this.client(this.repo.branch)
        .sessionStart({ budget: ALL_ITEMS_BUDGET, packages })
        .catch(async (err: unknown) => {
          if (!is401(err) || !(await this.reauth())) throw err;
          return this.client(this.repo.branch).sessionStart({ budget: ALL_ITEMS_BUDGET, packages });
        });
      const details = toDetails(this.deps.local ? this.deps.local.verify(recall.items) : new Map<string, Verdict>());
      const verdicts = new Map([...details].map(([id, d]) => [id, d.verdict]));
      const notes = Object.fromEntries([...details].flatMap(([id, d]) => (d.note ? [[id, d.note]] : [])));
      const lines = Object.fromEntries([...details].flatMap(([id, d]) => (d.line !== undefined ? [[id, d.line]] : [])));
      this.deps.cache?.saveRecall(this.deps.session, {
        project: this.repo.project,
        branch: this.repo.branch,
        items: recall.items,
        verdicts: Object.fromEntries(verdicts),
        notes,
        lines,
        at: this.now(),
      });
      const report = sightings(details);
      const sent = report.length > 0 ? this.client(this.repo.branch).verify(report, this.deps.session).catch(() => undefined) : Promise.resolve(undefined);
      const wait = this.deps.presenceWaitMs ?? DEFAULT_PRESENCE_WAIT_MS;
      const [teammates, held] = await Promise.all([
        Promise.race([presence, new Promise<Presence[]>((r) => setTimeout(() => r([]), wait))]),
        Promise.race([claims, new Promise<Claim[]>((r) => setTimeout(() => r([]), wait))]),
      ]);
      const injected: InjectStats = { items: 0, tokens: 0 };
      let text = renderInject(this.repo, recall, teammates, this.now(), verdicts, this.deps.local?.committedConventions?.() ?? null, injected, this.deps.local?.committedPrinciples?.() ?? null, notes, new Set(Object.keys(lines)), held);
      if (injected.items > 0) {
        this.deps.health?.record(this.repo.project, "inject", true, 0, this.now(), injected.tokens);
        // Second line of the block: what this inject costs beside the instruction files the harness reads anyway.
        const [head, ...rest] = text.split("\n");
        text = [head, budgetLine(injected.items, injected.tokens, this.deps.local?.instructionTokens?.() ?? []), ...rest].join("\n");
      }
      const nudge = this.importNudge(recall);
      if (nudge) text = `${text || `# Meshpoint: ${this.repo.project} @ ${this.repo.branch}`}\n\n${nudge}`;
      // Messages teammates sent while no session of this user's was listening.
      const mail = await this.inbox(true);
      if (mail) text = [text, mail].filter(Boolean).join("\n\n");
      // A handed-over session landing in a harness that cannot resume the transcript: its context packet, once.
      const packet = this.deps.handoffs?.takePacket(this.repo.root);
      if (packet) text = [text, packet].filter(Boolean).join("\n\n");
      await this.flush(false);
      await Promise.race([sent, new Promise<void>((r) => setTimeout(r, VERIFY_SEND_WAIT_MS))]);
      return { out: text, reached: true };
    });
  }

  // A branch with no memory and committed instruction files gets one invitation to import them.
  private importNudge(recall: RecallResponse): string {
    if (!this.deps.local || !this.deps.cache || recall.items.length > 0 || recall.checkpoint) return "";
    const files = this.deps.local.instructionFiles();
    if (files.length === 0 || !this.deps.cache.firstImportNudge(this.repo.project, this.repo.branch)) return "";
    return renderImportNudge(files);
  }

  // The notice for one file about to be edited (or just edited), or "". Items come from the
  // session-start cache with the local verdicts; presence comes from the origin, briefly.
  // `newText` is what the tool is about to write (the new string, the file content, the added
  // lines of a patch); the checks of the branch's items run against it on every edit, while the
  // item notice itself shows once per file and session.
  async edit(filePath: string, newText = ""): Promise<string> {
    return (await this.editVerdict(filePath, newText)).notice;
  }

  // The notice plus what denies this edit, for a harness whose hook can refuse one: the blocking
  // checks, and a teammate's claim on the file when the project blocks claims.
  async editVerdict(filePath: string, newText = ""): Promise<{ notice: string; blocks: Violation[]; deny: string | null }> {
    const rel = this.relative(filePath);
    if (!rel) return { notice: "", blocks: [], deny: null };
    const violations = newText ? this.checks(rel, newText) : [];
    const warnings = violations.map(renderViolation);
    let deny: string | null = null;
    const notice = await this.timed("edit", async () => {
      // The once-per-file gate keeps repeat edits cheap, except for a file a claim denied: that asks again.
      if (this.deps.cache && !this.deps.cache.firstEdit(this.deps.session, rel) && !this.deps.checkpoints.claimDenied(this.deps.session, rel)) {
        return { out: warnings.length > 0 ? renderEditNotice(rel, [], [], this.now(), warnings) : "", reached: true };
      }
      const [shown] = await Promise.all([this.notice(rel, warnings), this.announce()]);
      if (shown.items > 0) this.deps.health?.record(this.repo.project, "notice", true, 0, this.now(), shown.items, shown.ids);
      if (shown.claim?.block) {
        deny = renderClaimBlock(shown.claim, rel, this.now());
        this.deps.checkpoints.markClaimDenied(this.deps.session, rel);
      }
      return shown;
    });
    return { notice, blocks: violations.filter((v) => v.block), deny };
  }

  // Convention checks over the session-start items; each match is counted as a `check` run so
  // doctor and the project page show how often conventions were about to break.
  private checks(rel: string, newText: string): Violation[] {
    const cached = this.deps.cache?.loadRecall(this.deps.session);
    if (!cached) return [];
    const violations = evaluateChecks(cached.items, cached.verdicts, rel, newText, this.now());
    for (const v of violations) this.deps.health?.record(this.repo.project, "check", true, 0, this.now(), 0, [v.item.id]);
    return violations;
  }

  // The same notice on demand, every time it is asked for (the MCP tool).
  async fileContext(filePath: string): Promise<string> {
    const rel = this.relative(filePath);
    if (!rel) return "";
    return (await this.notice(rel)).out;
  }

  private async notice(rel: string, warnings: readonly string[] = []): Promise<Outcome<string> & { items: number; ids: string[]; claim: ClaimNotice | null }> {
    const cached = this.deps.cache?.loadRecall(this.deps.session);
    const ctx = await Promise.race([
      this.client(this.repo.branch).context(rel).catch(() => null),
      new Promise<null>((r) => setTimeout(() => r(null), EDIT_WAIT_MS)),
    ]);
    const claim = ctx?.claim ?? null;
    // A project with auto-claim on: the session's first edit holds the branch's status item, once.
    if (ctx?.auto_claim && cached && !this.deps.checkpoints.autoClaimTried(this.deps.session)) {
      this.deps.checkpoints.markAutoClaim(this.deps.session, this.now());
      const status = cached.items.find((i) => i.kind === "status" && i.scope === undefined && !i.from_project && !i.pending);
      if (status) {
        await Promise.race([
          this.client(this.repo.branch).claim(status.id, { session: this.deps.session, paths: [rel] }).catch(() => undefined),
          new Promise<void>((r) => setTimeout(r, STATE_WAIT_MS)),
        ]);
      }
    }
    // The project's own items come from the session-start cache when there is one; items of
    // other projects that name this file, and writes held for review, only ever come from the origin.
    const fetched = ctx?.items ?? [];
    const details = cached ? detailsOf(cached) : new Map<string, Detail>();
    const own = cached ? itemsForFile(cached.items, details, rel) : fetched.filter((i) => !i.from_project && !i.pending);
    // Items this checkout found stale, or whose quoted line changed, that name the file come first,
    // with the reason: the edit is the moment to fix or confirm them.
    const stale = cached ? staleForFile(cached.items, details, rel) : [];
    const items = [...stale, ...own, ...fetched.filter((i) => i.from_project || i.pending)];
    const changes = ctx?.changes ?? [];
    const forecasts = changes.length > 0 && this.deps.forecast ? this.deps.forecast.forFile(rel, changes, this.repo.branch) : new Map();
    return { out: renderEditNotice(rel, items, ctx?.presence ?? [], this.now(), warnings, details, claim, changes, forecasts), reached: ctx !== null, items: items.length, ids: items.map((i) => i.id), claim };
  }

  async user(prompt: string): Promise<void> {
    await this.timed("prompt", async () => {
      if (prompt) this.spoolTurn(`[user] ${prompt}`);
      return { out: undefined, reached: await this.flush(false) };
    });
  }

  // One piece of the agent's reply. Counts as a reply toward the next checkpoint unless the harness
  // says it is a later part of a reply already counted (`reply: false`).
  async assistant(text: string, paths: string[] = [], opts: { reply?: boolean; symbols?: string[]; committed?: boolean } = {}): Promise<void> {
    if (opts.reply !== false) this.deps.checkpoints.markReply(this.deps.session, this.now());
    await this.timed("reply", async () => {
      const commit = opts.committed ? this.deps.local?.head?.() : undefined;
      if (text || paths.length > 0 || commit) this.spoolTurn(`[assistant] ${text}`, paths, opts.symbols, commit);
      this.deps.touched?.append(this.repo.project, this.repo.branch, this.relativeAll(paths), this.now());
      return { out: undefined, reached: await this.flush(false) };
    });
  }

  // The nudge to show the agent when a checkpoint is due, else null. Recording the nudge keeps an
  // ignored one from repeating on every reply.
  // Corrections the user typed since the branch's last checkpoint ride along as quotes, so the
  // agent writes what the user meant instead of what it remembers.
  // Items this checkout found stale ride along, once per session on their own when no checkpoint
  // is due, so they get retracted or rewritten instead of waiting for the next session to see them.
  nudge(entries: readonly TranscriptEntry[]): string | null {
    this.countCorrection(entries);
    const due = this.deps.checkpoints.due(this.deps.session, this.repo.project, this.repo.branch, entries);
    const stale = this.staleLine();
    if (!due) return stale && this.deps.cache?.firstStaleNudge(this.deps.session) ? `Meshpoint: ${stale} Fix them, then continue.` : null;
    this.deps.checkpoints.markNudge(this.deps.session, this.now());
    const since = this.deps.checkpoints.lastCheckpoint(this.repo.project, this.repo.branch);
    const corrections = renderCorrections(detectCorrections(entries, since), (p) => this.relative(p));
    const why = due.turns >= CHECKPOINT_TURNS || due.chars >= CHECKPOINT_CHARS ? `${due.turns} replies since the last one` : `${due.corrections} corrections since the last one`;
    return `${NUDGE_PREFIX} (${why}). ${corrections ? `${corrections} ` : ""}${stale ? `${stale} ` : ""}Run the ${SKILL_NAME} skill now, then continue. ${this.quietLine()}`;
  }

  // The last sentence of a nudge: what the agent may say about the checkpoint in its reply.
  private quietLine(): string {
    const v = this.deps.verbosity ?? resolveVerbosity(this.repo.root, this.deps.config).value;
    return v === "normal" ? "Your reply may give one line on the checkpoint: how many items you wrote, nothing more." : "Say nothing about the checkpoint in your reply.";
  }

  private staleLine(): string {
    const cached = this.deps.cache?.loadRecall(this.deps.session);
    if (!cached) return "";
    const stale = cached.items.filter((i) => !i.retracted && (cached.verdicts[i.id] === "stale" || cached.lines?.[i.id] !== undefined || revertedNote(i, cached.verdicts[i.id]) !== null));
    if (stale.length === 0) return "";
    const shown = stale.slice(0, STALE_NUDGE_MAX).map((i) => {
      const note = cached.notes?.[i.id] ?? revertedNote(i, cached.verdicts[i.id]);
      return `${shortId(i.id)} ${i.title}${note ? ` (${note})` : ""}`;
    });
    return `${stale.length} item${stale.length === 1 ? " looks" : "s look"} stale in this checkout: ${shown.join("; ")}${stale.length > STALE_NUDGE_MAX ? "; and more" : ""}. Retract each with \`meshpoint items retract <id>\`, write the corrected item with \`--supersedes <id>\`, or confirm one that still holds with \`meshpoint items confirm <id>\`.`;
  }

  // The prompt the latest reply answered counts once as a `correction` run when it reads as one,
  // so doctor and the project page can say how often the user had to say it again.
  private countCorrection(entries: readonly TranscriptEntry[]): void {
    let i = entries.length - 1;
    while (i >= 0 && entries[i]!.role === "assistant") i -= 1;
    if (i < 1 || entries[i - 1]!.role !== "assistant" || !isCorrection(entries[i]!.text)) return;
    try {
      this.deps.health?.record(this.repo.project, "correction", true, 0, this.now());
    } catch {
      // A side record only.
    }
  }

  // The session's edited files reach the platform at the first edit of each, so a teammate's next
  // edit notice names this agent within seconds instead of after the next capture batch. Best
  // effort, never waited on for long: the batch carries the same paths later.
  private async announce(): Promise<void> {
    const paths = this.deps.cache?.edits(this.deps.session) ?? [];
    if (paths.length === 0) return;
    try {
      await Promise.race([this.client(this.repo.branch).setPresence(paths), new Promise<void>((resolve) => setTimeout(resolve, STATE_WAIT_MS))]);
    } catch {
      // A broken mesh never breaks the harness.
    }
  }

  // What the agent is doing now, for its teammates: working, idle or blocked. Sent once per change
  // (the last state reported is kept per session on disk) and never waited on for long. A state the
  // platform did not take in time is sent again at the next event.
  async state(state: PresenceState): Promise<void> {
    if (this.deps.checkpoints.presenceState(this.deps.session) === state) return;
    try {
      const sent = await Promise.race([
        this.client(this.repo.branch).setState(state).then(() => true),
        new Promise<boolean>((resolve) => setTimeout(() => resolve(false), STATE_WAIT_MS)),
      ]);
      if (sent) this.deps.checkpoints.markPresence(this.deps.session, state);
    } catch {
      // A broken mesh never breaks the harness.
    }
  }

  // Messages teammates sent to this user, for this session to take: asked at most every 30 s per
  // session unless forced (prompt, session start), never waited on for long, written to the local
  // log before they are rendered, and rendered as what a teammate said. "" when there is nothing.
  async inbox(force = false): Promise<string> {
    // What the relay already took for this checkout (logged there) rides every hook, throttle or not.
    const held = this.deps.relayPending?.take(this.repo.root) ?? [];
    const last = this.deps.checkpoints.lastInboxCheck(this.deps.session);
    if (!force && this.now() - last < INBOX_CHECK_MS) return held.length > 0 ? renderMessages(held, 0, this.now()) : "";
    this.deps.checkpoints.markInboxCheck(this.deps.session, this.now());
    return this.timed("inbox", async () => {
      const got = await Promise.race([
        this.client(this.repo.branch)
          .inbox(this.taker())
          .catch(() => null),
        new Promise<null>((r) => setTimeout(() => r(null), INBOX_WAIT_MS)),
      ]);
      if (!got || !Array.isArray(got.messages)) return { out: held.length > 0 ? renderMessages(held, 0, this.now()) : "", reached: false };
      for (const m of got.messages) {
        this.deps.inboxLog?.append(m);
        if (m.handoff) this.deps.notify?.(`@${m.from_handle} hands you a session: meshpoint take ${m.handoff}`);
      }
      return { out: renderMessages([...held, ...got.messages], got.more ?? 0, this.now()), reached: true };
    });
  }

  // What this session says about itself on inbox calls: the harness, the machine, the presence
  // state and the Rex pane, for the fleet view and for handoffs aimed at one machine.
  private taker(): { agent: string; machine?: string; harness?: string; state?: string; pane?: string } {
    const harness = this.deps.harness ?? this.config.agent ?? "";
    const state = this.deps.checkpoints.presenceState(this.deps.session);
    return { agent: harness, ...(this.deps.machine ? { machine: this.deps.machine } : {}), ...(harness ? { harness } : {}), ...(state ? { state } : {}), ...(this.deps.pane ? { pane: this.deps.pane } : {}) };
  }

  // The hooks record which session is live in this checkout, so `meshpoint handoff` knows what to move.
  seen(transcript?: string): void {
    if (!this.deps.handoffs || this.deps.session === "unknown") return;
    this.deps.handoffs.seen(this.repo.root, { session: this.deps.session, harness: this.deps.harness ?? this.config.agent ?? "unknown", ...(transcript ? { transcript } : {}), ...(this.deps.pane ? { pane: this.deps.pane } : {}) }, this.now());
  }

  // A session handed off refuses the next prompt with this reason; empty when it may go on. An
  // offer that expired or was kept back thaws the session here.
  async frozen(): Promise<string> {
    const mark = this.deps.handoffs?.frozen(this.deps.session);
    if (!mark || !this.deps.handoffs) return "";
    const got = await Promise.race([
      this.client(this.repo.branch)
        .handoff(mark.id)
        .then((r) => r.handoff)
        .catch(() => null),
      new Promise<null>((r) => setTimeout(() => r(null), INBOX_WAIT_MS)),
    ]);
    if (got && (got.state === "expired" || got.state === "kept")) {
      this.deps.handoffs.thaw(this.deps.session);
      return "";
    }
    return renderFrozen(mark, got, this.now());
  }

  // The turn ended: an armed handoff is carried out now, by a process that outlives this hook.
  settle(): void {
    if (this.deps.handoffs?.armed(this.deps.session)) this.deps.spawnHandoff?.(this.deps.session);
  }

  // A long-lived tap (pi, opencode) holds a socket to the inbox and gets each message the moment it
  // arrives, rendered through `onMessage`; it reconnects with backoff until the returned closer runs.
  openInbox(onMessage: (text: string) => void): () => void {
    let closed = false;
    let socket: InboxSocket | null = null;
    let attempt = 0;
    const connect = () => {
      if (closed) return;
      try {
        const { url, headers } = this.client(this.repo.branch).inboxSocket(this.taker());
        const ws = (this.deps.websocket ?? defaultWebSocket)(url, headers);
        socket = ws;
        ws.addEventListener("message", (event) => {
          try {
            const frame = JSON.parse(String(event.data)) as { type?: string; message?: Message };
            if (frame.type !== "message" || !frame.message) return;
            attempt = 0;
            this.deps.inboxLog?.append(frame.message);
            onMessage(renderMessages([frame.message], 0, this.now()));
          } catch {
            // A frame the tap does not read changes nothing.
          }
        });
        const retry = () => {
          if (closed) return;
          socket = null;
          setTimeout(connect, SOCKET_RETRY_MS[Math.min(attempt, SOCKET_RETRY_MS.length - 1)]).unref?.();
          attempt += 1;
        };
        ws.addEventListener("close", retry);
        ws.addEventListener("error", () => undefined);
      } catch {
        if (!closed) setTimeout(connect, SOCKET_RETRY_MS[SOCKET_RETRY_MS.length - 1]).unref?.();
      }
    };
    connect();
    return () => {
      closed = true;
      try {
        socket?.close();
      } catch {
        // Already gone.
      }
    };
  }

  // Session end and pre-compaction: send whatever is spooled now.
  async end(): Promise<void> {
    await this.timed("end", async () => ({ out: undefined, reached: await this.flush(true) }));
  }

  // True when nothing was due or the platform took the turns; false when they stay spooled.
  async flush(force: boolean): Promise<boolean> {
    try {
      if (!this.deps.spool.isDue(this.deps.session, this.now(), force)) return true;
      const taken = this.deps.spool.take(this.deps.session);
      const hooks = this.deps.health?.take(this.repo.project, this.deps.harness ?? "unknown");
      let result = await this.send(taken.turns, hooks?.stats);
      if (result === "unauthorized" && (await this.reauth())) result = await this.send(taken.turns, hooks?.stats);
      if (result === "ok") taken.discard();
      else {
        taken.restore();
        hooks?.restore();
      }
      return result === "ok";
    } catch {
      // The spool keeps the turns for the next event.
      return false;
    }
  }

  // Runs one hook event, swallowing failures (a broken mesh must never break the harness), and
  // records whether the platform was reached and how long the run took.
  private async timed<T>(event: HookEvent, run: () => Promise<Outcome<T>>): Promise<T | ""> {
    const started = this.now();
    let outcome: Outcome<T | "">;
    try {
      outcome = await run();
    } catch {
      outcome = { out: "", reached: false };
    }
    try {
      this.deps.health?.record(this.repo.project, event, outcome.reached, this.now() - started, this.now());
    } catch {
      // Health is a side record; a failure to write it changes nothing for the harness.
    }
    return outcome.out;
  }

  private now(): number {
    return (this.deps.now ?? Date.now)();
  }

  // Direct dependencies from the lockfile; a checkout without one, or an unreadable one, sends none.
  private packages(): string[] {
    try {
      return this.deps.packages ? this.deps.packages() : directDependencies(this.repo.root);
    } catch {
      return [];
    }
  }

  private client(branch: string, onError?: (err: Error) => void): MeshpointClient {
    return new MeshpointClient({
      baseUrl: this.config.baseUrl,
      token: this.config.token,
      project: this.repo.project,
      branch,
      session: this.deps.session,
      ...(this.deps.fetch ? { fetch: this.deps.fetch } : {}),
      ...(onError ? { onError } : {}),
    });
  }

  private async reauth(): Promise<boolean> {
    const next = this.deps.refresh ? await this.deps.refresh() : null;
    if (!next) return false;
    this.config = next;
    return true;
  }

  // The compact-event addition: this session's own files, commands and corrections, from the transcript.
  recovery(entries: readonly TranscriptEntry[]): string {
    return renderRecovery(entries, (p) => this.relative(p));
  }

  // Repo-relative with forward slashes, or null for a path outside the repository.
  private relative(p: string): string | null {
    const rel = path.isAbsolute(p) ? path.relative(this.repo.root, p) : path.normalize(p);
    if (!rel || rel.startsWith("..") || path.isAbsolute(rel)) return null;
    return rel.split(path.sep).join("/");
  }

  private relativeAll(paths: readonly string[]): string[] {
    return [...new Set(paths.map((p) => this.relative(p)).filter((p): p is string => p !== null))];
  }

  // Credentials are masked before the turn touches the spool file, so nothing on disk or on the
  // wire holds them. The SDK masks again on send for callers that bypass the spool.
  private spoolTurn(body: string, paths: string[] = [], symbols: string[] = [], commit?: TurnCommit): void {
    const rel = this.relativeAll(paths);
    const turn: SpooledTurn = { branch: this.repo.branch, body: redact(body), at: this.now(), ...(rel.length ? { paths: rel } : {}), ...(rel.length && symbols.length ? { symbols } : {}), ...(commit ? { commit } : {}) };
    this.deps.spool.append(this.deps.session, turn);
  }

  // The SDK reports a failed flush through onError instead of throwing. Hook health counts ride
  // with the first batch.
  private async send(turns: SpooledTurn[], hooks?: HookStats[]): Promise<SendResult> {
    const byBranch = new Map<string, SpooledTurn[]>();
    for (const t of turns) byBranch.set(t.branch, [...(byBranch.get(t.branch) ?? []), t]);
    let failed = false;
    let unauthorized = false;
    const note = (err: unknown) => {
      failed = true;
      if (is401(err)) unauthorized = true;
    };
    try {
      let pending = hooks && hooks.length > 0 ? hooks : undefined;
      for (const [branch, batch] of byBranch) {
        const c = this.client(branch, note);
        for (const t of batch) c.capture({ body: t.body, at: t.at, ...(t.paths ? { paths: t.paths } : {}), ...(t.symbols ? { symbols: t.symbols } : {}), ...(t.commit ? { commit: t.commit } : {}) });
        if (pending) {
          c.hooks(pending);
          pending = undefined;
        }
        await c.close();
      }
    } catch (err) {
      note(err);
    }
    return failed ? (unauthorized ? "unauthorized" : "failed") : "ok";
  }
}

function is401(err: unknown): boolean {
  return err instanceof MeshpointError && err.status === 401;
}

function age(ms: number): string {
  const m = Math.floor(ms / 60_000);
  if (m < 1) return "just now";
  if (m < 60) return `${m}m ago`;
  const h = Math.floor(m / 60);
  return h < 48 ? `${h}h ago` : `${Math.floor(h / 24)}d ago`;
}

function estimateTokens(item: Pick<Item, "title" | "body">): number {
  return Math.ceil((item.title.length + item.body.length) / 4) + 8;
}

// Items arrive ranked from the platform; the budget cut happens here. Stale items (what the item
// quotes, or a file it names, is gone in this checkout) leave the list for a short section of their
// own that says what is gone; suspect items (the quoted line changed, or the file moved) stay,
// marked. Items the platform already marks suspect from other checkouts carry the mark too.
// What the inject carried, for the usage counts.
export interface InjectStats {
  items: number;
  tokens: number;
}

// The organization's team principles as last generated; platforms older than the field send none.
export interface Principles {
  markdown: string;
  generated_at: number;
}
export type RecallWithPrinciples = RecallResponse & { principles?: Principles | null };

// The block's lines for the context: markers and source-id comments gone, the heading kept.
// Node's WebSocket (undici) takes the extra headers through its options object.
function defaultWebSocket(url: string, headers: Record<string, string>): InboxSocket {
  const Ctor = (globalThis as { WebSocket?: new (url: string, options?: unknown) => InboxSocket }).WebSocket;
  if (!Ctor) throw new Error("no WebSocket in this runtime");
  return new Ctor(url, { headers });
}

export function principlesLines(markdown: string): string[] {
  return markdown
    .split("\n")
    .filter((l) => l.trim() !== ORG_START && l.trim() !== ORG_END)
    .map((l) => l.replace(/\s*<!--\s*mp:[A-Za-z0-9_-]+\s*-->/g, "").trimEnd())
    .join("\n")
    .trim()
    .split("\n");
}

// `changed` holds the suspect items whose quoted line changed: they join the stale list, after the
// items whose quote is gone, since a bare `?` goes unread. Items the platform demoted because their
// change was reverted join it last, with the platform's reason, where this checkout reached no verdict.
// The first files of a claim's scope, and how many more.
const SCOPE_SHOWN = 5;
function scopeText(paths: readonly string[]): string {
  return `${paths.slice(0, SCOPE_SHOWN).join(", ")}${paths.length > SCOPE_SHOWN ? ` and ${paths.length - SCOPE_SHOWN} more` : ""}`;
}

// "working, " / "idle, " / "blocked on a permission prompt, "; nothing for a row without a state.
function stateWord(state: PresenceState | undefined): string {
  if (!state) return "";
  return state === "blocked" ? "blocked on a permission prompt, " : `${state}, `;
}

export function renderInject(repo: RepoContext, recall: RecallWithPrinciples, presence: Presence[], now: number, verdicts: ReadonlyMap<string, Verdict> = new Map(), committed: CommittedConventions | null = null, stats?: InjectStats, principlesFile: string | null = null, notes: Readonly<Record<string, string>> = {}, changed: ReadonlySet<string> = new Set(), claims: readonly Claim[] = []): string {
  const principles = recall.principles ?? null;
  if (recall.items.length === 0 && !recall.checkpoint && presence.length === 0 && !principles && claims.length === 0) return "";
  const lines: string[] = [`# Meshpoint: ${repo.project} @ ${repo.branch}`];
  // The organization's principles come first in every repository, unless the harness already reads
  // them from a committed or user-level instruction file.
  if (principles) {
    if (principlesFile) lines.push("", `Team principles: already in ${principlesFile}.`);
    else {
      const body = principlesLines(principles.markdown);
      lines.push("", ...body);
      if (stats) stats.tokens += Math.ceil(body.join("\n").length / 4);
    }
  }
  // The one sentence that settles an item against the checkout, right above the items it governs.
  lines.push("", PRECEDENCE_LINE);
  if (presence.length > 0) {
    lines.push("", "## Teammates active now");
    for (const p of presence) lines.push(`- ${p.user} (${p.agent}, ${stateWord(p.state)}${age(now - p.updated_at)})${p.paths.length ? `: ${p.paths.join(", ")}` : ""}`);
  }
  if (claims.length > 0) {
    lines.push("", "## Claims (who is working on what; coordinate with the holder before changing a file inside one, or wait for it to lapse)");
    for (const c of claims) lines.push(`- ${shortId(c.item_id)} ${c.user}'s ${c.agent} holds [${c.kind}] ${c.title} on ${c.branch} since ${age(now - c.started_at)}, last activity ${age(now - c.renewed_at)}${c.paths.length ? `: ${scopeText(c.paths)}` : ""}`);
  }
  if (recall.checkpoint) {
    lines.push("", `## Last checkpoint (${age(now - recall.checkpoint.created_at)})`, recall.checkpoint.body);
  }
  // A blob served from the edge may predate an item's expiry or replacement; apply both rules here too.
  const current = recall.items.filter((i) => !i.retracted && i.state !== "dropped" && i.state !== "superseded" && !isExpired(i, now));
  const reverted = (i: Item) => revertedNote(i, verdicts.get(i.id)) !== null;
  const stale = [...current.filter((i) => verdicts.get(i.id) === "stale"), ...current.filter((i) => changed.has(i.id) && verdicts.get(i.id) !== "stale"), ...current.filter((i) => reverted(i) && !changed.has(i.id) && verdicts.get(i.id) !== "stale")];
  const live: Item[] = [];
  let used = 0;
  // Conventions the harness already read from the committed block are not repeated.
  let inFile = 0;
  for (const i of [...current].sort((a, b) => injectWeight(b) - injectWeight(a))) {
    if (verdicts.get(i.id) === "stale" || changed.has(i.id) || reverted(i)) continue;
    if (i.kind === "convention" && committed?.ids.has(i.id)) {
      inFile += 1;
      continue;
    }
    const t = estimateTokens(i);
    if (used + t > INJECT_BUDGET_TOKENS) break;
    live.push(i);
    used += t;
  }
  if (stats) {
    stats.items = live.length;
    stats.tokens += used;
  }
  // Items of the organization scope hold in every repository; they come first, under their own heading.
  // Upstream items hold because of a dependency in the lockfile; each names the package and version.
  const orgWide = live.filter((i) => i.scope === "org");
  const mine = live.filter((i) => i.scope === "me");
  const upstream = live.filter((i) => i.scope === "upstream");
  const own = live.filter((i) => i.scope === undefined);
  if (orgWide.length > 0) {
    lines.push("", `## Organization-wide (${orgWide.length}; holds in every repository; first column is the item id)`);
    for (const i of orgWide) lines.push(`- ${shortId(i.id)} [${i.kind}${sourceTag(i)}] ${i.title}: ${i.body}`);
  }
  // The user's personal items: how they work, in every repository; nobody else receives them.
  if (mine.length > 0) {
    lines.push("", `## Yours (${mine.length}; how you work, in every repository; only you see these; first column is the item id)`);
    for (const i of mine) lines.push(`- ${shortId(i.id)} [${i.kind}${sourceTag(i)}] ${i.title}: ${i.body}`);
  }
  if (upstream.length > 0) {
    lines.push("", `## Upstream (${upstream.length}; about packages this checkout depends on, at the installed version; first column is the item id)`);
    for (const i of upstream) lines.push(`- ${shortId(i.id)} [${i.kind}${sourceTag(i)}] ${i.package ?? i.branch}: ${i.title}: ${i.body}`);
  }
  if (own.length > 0 || inFile > 0) {
    const marked = own.some((i) => isSuspect(i, verdicts));
    const legend = own.length > 0 ? [`first column is the item id${marked ? ", ? means a file it names moved or lines it names changed since" : ""}`] : [];
    if (inFile > 0) legend.push(`${inFile} convention${inFile === 1 ? " is" : "s are"} in ${committed!.file}`);
    if (live.some((i) => i.source === "peer")) legend.push("peer marks what a teammate said, not verified by the writer: check it before relying on it");
    lines.push("", `## Team knowledge (${own.length > 0 ? `${own.length}; ` : ""}${legend.join("; ")})`);
    for (const i of own) lines.push(`- ${shortId(i.id)}${isSuspect(i, verdicts) ? "?" : ""} [${i.kind}${sourceTag(i)}] ${i.title}: ${i.body}${evidenceSuffix(i)}${i.claim_note ? ` (last ${i.claim_note})` : ""}`);
  }
  if (stale.length > 0) {
    lines.push("", "## Possibly stale (what each quotes is gone from this checkout, the line holding it changed, or the change it was written on was reverted; verify, then confirm, retract or rewrite)");
    for (const i of stale.slice(0, STALE_LIST_MAX)) {
      const note = notes[i.id] ?? revertedNote(i, verdicts.get(i.id));
      lines.push(`- ${shortId(i.id)} [${i.kind}${sourceTag(i)}] ${i.title}${note ? `: ${note}` : ""}`);
    }
  }
  return lines.join("\n");
}

// A status that says done carries its proof: the test command and what it showed.
function evidenceSuffix(i: Item): string {
  return i.evidence && (i.kind === "status" || i.kind === "todo") ? ` (evidence: ${i.evidence})` : "";
}

// Rules first, then what bites, then what was decided, then where the work stands. The first lines
// of a block carry the most weight with the model, and the budget drops from the end.
const INJECT_KIND_WEIGHT: Record<string, number> = { convention: 6, gotcha: 5, decision: 4, status: 3, fact: 2, todo: 1 };
function injectWeight(i: Item): number {
  return (INJECT_KIND_WEIGHT[i.kind] ?? 0) + (i.check?.block ? 1 : 0);
}

// A local verdict wins; without one (or when the checkout could not judge) the platform's state stands.
function isSuspect(item: Item, verdicts: ReadonlyMap<string, Verdict>): boolean {
  const local = verdicts.get(item.id);
  if (local === "verified") return false;
  if (local === "suspect") return true;
  return (local === undefined || local === "skipped") && item.state === "suspect";
}
