import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import type { TranscriptEntry } from "./claude-code/transcript.js";
import { detectCorrections } from "./corrections.js";

// A checkpoint is the agent writing items for a project branch. Its time is recorded here so the
// hooks can tell how much of the session has gone unrecorded. Nudges are recorded per harness
// session so an ignored nudge is not repeated on every prompt. Replies are recorded per session
// as the harness reports them (one Stop, one reply), not read from the transcript, where every
// tool call is its own assistant record and one long turn would look like dozens of replies.
export const CHECKPOINT_TURNS = 20;
// Reply times kept per session; older ones can never matter once this many are newer.
const REPLIES_KEPT = 200;
export const CHECKPOINT_CHARS = 60_000;
// Corrections the user typed since the last checkpoint or nudge that make one due on their own.
export const CHECKPOINT_CORRECTIONS = 2;

function safe(name: string): string {
  return name.replace(/[^A-Za-z0-9._-]/g, "_");
}

export class Checkpoints {
  constructor(private readonly dir: string) {}

  private file(kind: "checkpoints" | "nudges" | "replies" | "presence" | "autoclaim" | "claimdeny" | "inbox", name: string): string {
    return path.join(this.dir, kind, `${safe(name)}.json`);
  }

  private readAt(file: string): number {
    try {
      const v = (JSON.parse(readFileSync(file, "utf8")) as { at?: unknown }).at;
      return typeof v === "number" ? v : 0;
    } catch {
      return 0;
    }
  }

  private writeAt(file: string, at: number): void {
    mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    writeFileSync(file, `${JSON.stringify({ at })}\n`, { mode: 0o600 });
  }

  // The live state last reported for a harness session (working, idle, blocked), so a harness that
  // runs one process per event sends one request per change, not one per event.
  presenceState(session: string): string | null {
    try {
      const v = (JSON.parse(readFileSync(this.file("presence", session), "utf8")) as { state?: unknown }).state;
      return typeof v === "string" ? v : null;
    } catch {
      return null;
    }
  }

  markPresence(session: string, state: string): void {
    const file = this.file("presence", session);
    mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    writeFileSync(file, `${JSON.stringify({ state })}\n`, { mode: 0o600 });
  }

  // When this session last asked the platform for messages, so a hook-spawned tap asks at most
  // every INBOX_CHECK_MS instead of on every tool call.
  lastInboxCheck(session: string): number {
    return this.readAt(this.file("inbox", session));
  }

  markInboxCheck(session: string, at: number): void {
    this.writeAt(this.file("inbox", session), at);
  }

  // Auto-claim is tried once per session, at its first edit.
  autoClaimTried(session: string): boolean {
    return this.readAt(this.file("autoclaim", session)) > 0;
  }

  markAutoClaim(session: string, at: number): void {
    this.writeAt(this.file("autoclaim", session), at);
  }

  // Files whose edit a teammate's claim denied this session: the next edit of one asks the origin
  // again instead of trusting the once-per-file notice gate, so a retry is denied too.
  claimDenied(session: string, rel: string): boolean {
    return this.deniedFiles(session).includes(rel);
  }

  markClaimDenied(session: string, rel: string): void {
    const files = new Set([...this.deniedFiles(session), rel]);
    const file = this.file("claimdeny", session);
    mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    writeFileSync(file, `${JSON.stringify({ files: [...files] })}\n`, { mode: 0o600 });
  }

  private deniedFiles(session: string): string[] {
    try {
      const v = (JSON.parse(readFileSync(this.file("claimdeny", session), "utf8")) as { files?: unknown }).files;
      return Array.isArray(v) ? v.filter((f): f is string => typeof f === "string") : [];
    } catch {
      return [];
    }
  }

  lastCheckpoint(project: string, branch: string): number {
    return this.readAt(this.file("checkpoints", `${project}--${branch}`));
  }

  markCheckpoint(project: string, branch: string, at: number): void {
    this.writeAt(this.file("checkpoints", `${project}--${branch}`), at);
  }

  lastNudge(session: string): number {
    return this.readAt(this.file("nudges", session));
  }

  markNudge(session: string, at: number): void {
    this.writeAt(this.file("nudges", session), at);
  }

  private replies(session: string): number[] {
    try {
      const v = (JSON.parse(readFileSync(this.file("replies", session), "utf8")) as { at?: unknown }).at;
      return Array.isArray(v) ? v.filter((x): x is number => typeof x === "number") : [];
    } catch {
      return [];
    }
  }

  // One reply of the agent, as the harness reported it (Claude Code's Stop, pi's agent_end, ...).
  markReply(session: string, at: number): void {
    const file = this.file("replies", session);
    const kept = [...this.replies(session), at].slice(-REPLIES_KEPT);
    mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    writeFileSync(file, `${JSON.stringify({ at: kept })}\n`, { mode: 0o600 });
  }

  repliesSince(session: string, since: number): number {
    return this.replies(session).filter((at) => at > since).length;
  }

  // Due when the assistant has produced enough since the later of the last checkpoint and the
  // last nudge (CHECKPOINT_TURNS replies or CHECKPOINT_CHARS of text), or when the user corrected
  // it CHECKPOINT_CORRECTIONS times in that span: the mistake is written down while it is fresh.
  due(session: string, project: string, branch: string, entries: readonly TranscriptEntry[]): { turns: number; chars: number; corrections: number } | null {
    const since = Math.max(this.lastCheckpoint(project, branch), this.lastNudge(session));
    const turns = this.repliesSince(session, since);
    let chars = 0;
    for (const e of entries) {
      if (e.role !== "assistant" || e.at <= since) continue;
      chars += e.text.length;
    }
    const corrections = detectCorrections(entries, since).length;
    return turns >= CHECKPOINT_TURNS || chars >= CHECKPOINT_CHARS || corrections >= CHECKPOINT_CORRECTIONS ? { turns, chars, corrections } : null;
  }
}
