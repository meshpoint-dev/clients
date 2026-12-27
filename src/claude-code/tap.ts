import type { Checkpoints } from "../checkpoints.js";
import { renderBlock, type Violation } from "../checks.js";
import { patchFilePaths } from "../codex/transcript.js";
import type { Config, RepoContext, Verbosity } from "../config.js";
import type { Health } from "../health.js";
import type { InboxLog } from "../inbox.js";
import type { Handoffs } from "../handoff.js";
import type { RelayPending } from "../relay.js";
import type { MergeForecast } from "../forecast.js";
import type { SessionCache } from "../context.js";
import type { Spool } from "../spool.js";
import { Tap, type LocalChecks } from "../tap.js";
import type { Touched } from "../touched.js";
import { lastAssistantTurn, lastTurnExtras, parseTranscript as parseClaudeCodeTranscript, type TranscriptEntry } from "./transcript.js";

export { renderInject } from "../tap.js";

export interface HookPayload {
  hook_event_name?: string;
  session_id?: string;
  transcript_path?: string;
  cwd?: string;
  prompt?: string;
  source?: string;
  trigger?: string;
  reason?: string;
  stop_hook_active?: boolean;
  // SubagentStart and SubagentStop.
  agent_id?: string;
  agent_type?: string;
  // PreToolUse and PostToolUse.
  tool_name?: string;
  tool_input?: Record<string, unknown>;
  // Notification: permission_prompt, idle_prompt, and others.
  notification_type?: string;
}

const TOOL_PATH_KEYS = ["file_path", "path", "notebook_path"] as const;
// One apply_patch can touch several files; the notice covers the first few.
const PATCH_FILES_MAX = 3;

// The files an editing tool call is about: Claude Code names one in tool_input; Codex's
// apply_patch carries the whole patch in tool_input.command.
export function toolFilePaths(input: Record<string, unknown> | undefined): string[] {
  for (const key of TOOL_PATH_KEYS) {
    const v = input?.[key];
    if (typeof v === "string" && v) return [v];
  }
  const command = input?.command;
  return typeof command === "string" ? patchFilePaths(command).slice(0, PATCH_FILES_MAX) : [];
}

// The text an editing tool is about to write: Edit's new string, Write's content, every new
// string of a MultiEdit, a notebook cell's new source, or the added lines of Codex's apply_patch.
export function toolNewText(input: Record<string, unknown> | undefined): string {
  if (!input) return "";
  for (const key of ["new_string", "content", "new_source"]) {
    const v = input[key];
    if (typeof v === "string") return v;
  }
  if (Array.isArray(input.edits)) {
    return input.edits
      .map((e) => (typeof (e as { new_string?: unknown })?.new_string === "string" ? ((e as { new_string: string }).new_string as string) : ""))
      .filter(Boolean)
      .join("\n");
  }
  if (typeof input.command === "string" && input.command.includes("*** Begin Patch")) {
    return input.command
      .split("\n")
      .filter((l) => l.startsWith("+") && !l.startsWith("+++"))
      .map((l) => l.slice(1))
      .join("\n");
  }
  return "";
}

export interface TapDeps {
  config: Config;
  repo: (cwd: string) => RepoContext | null;
  readTranscript: (file: string) => string;
  spool: Spool;
  checkpoints: Checkpoints;
  // Transcript reader for the harness; defaults to Claude Code's.
  parseTranscript?: (jsonl: string) => TranscriptEntry[];
  now?: () => number;
  fetch?: typeof fetch;
  presenceWaitMs?: number;
  refresh?: () => Promise<Config | null>;
  touched?: Touched;
  cache?: SessionCache;
  // Built per repository root: verification and instruction-file lookup need the checkout.
  local?: (root: string) => LocalChecks;
  // Hook health counts and the harness they are filed under.
  health?: Health;
  harness?: string;
  // Where messages a hook takes are written before the agent sees them.
  inboxLog?: InboxLog;
  // Overrides the project file and user config; tests and in-process callers.
  verbosity?: Verbosity;
  // Session handoff records and the process that carries an armed handoff out at turn end.
  handoffs?: Handoffs;
  spawnHandoff?: (session: string) => void;
  // This machine's label and the Rex pane, for the fleet view.
  machine?: string;
  pane?: string;
  notify?: (msg: string) => void;
  // Messages the relay left for this checkout's hooks.
  relayPending?: RelayPending;
  // Merge forecast for the checkout, built per repo root like `local`.
  forecast?: (root: string) => MergeForecast;
}

// One hook event in, one JSON answer out. Claude Code and Codex share the hook protocol (event
// names, payload fields, additionalContext), so one wrapper serves both. The Tap swallows mesh
// failures; this layer only speaks the hook protocol.
//
// Nothing here blocks a Stop. Claude Code shows every Stop block as "Stop hook reported a
// problem" with the reason under it, so a routine nudge read as an error in every session. A due
// checkpoint instead rides as additionalContext on the next UserPromptSubmit, which the user does
// not see, and on the session start that follows a compaction.
export async function runClaudeCodeTap(payload: HookPayload, deps: TapDeps): Promise<string> {
  const event = payload.hook_event_name ?? "";
  const empty = "{}";
  const repo = deps.repo(payload.cwd ?? process.cwd());
  if (!repo) return empty;
  const tap = new Tap({
    config: deps.config,
    repo,
    session: payload.session_id ?? "unknown",
    spool: deps.spool,
    checkpoints: deps.checkpoints,
    ...(deps.now ? { now: deps.now } : {}),
    ...(deps.fetch ? { fetch: deps.fetch } : {}),
    ...(deps.presenceWaitMs !== undefined ? { presenceWaitMs: deps.presenceWaitMs } : {}),
    ...(deps.refresh ? { refresh: deps.refresh } : {}),
    ...(deps.touched ? { touched: deps.touched } : {}),
    ...(deps.cache ? { cache: deps.cache } : {}),
    ...(deps.local ? { local: deps.local(repo.root) } : {}),
    ...(deps.health ? { health: deps.health } : {}),
    ...(deps.harness ? { harness: deps.harness } : {}),
    ...(deps.inboxLog ? { inboxLog: deps.inboxLog } : {}),
    ...(deps.verbosity ? { verbosity: deps.verbosity } : {}),
    ...(deps.handoffs ? { handoffs: deps.handoffs } : {}),
    ...(deps.spawnHandoff ? { spawnHandoff: deps.spawnHandoff } : {}),
    ...(deps.machine ? { machine: deps.machine } : {}),
    ...(deps.pane ? { pane: deps.pane } : {}),
    ...(deps.notify ? { notify: deps.notify } : {}),
    ...(deps.relayPending ? { relayPending: deps.relayPending } : {}),
    ...(deps.forecast ? { forecast: deps.forecast(repo.root) } : {}),
  });
  tap.seen(payload.transcript_path);

  const transcript = (): TranscriptEntry[] => {
    if (!payload.transcript_path) return [];
    try {
      return (deps.parseTranscript ?? parseClaudeCodeTranscript)(deps.readTranscript(payload.transcript_path));
    } catch {
      return [];
    }
  };

  switch (event) {
    // A subagent shares the session id but not the parent's context, so it gets the same block the
    // parent got at session start: rules first, then the items, teammates and checkpoint.
    case "SessionStart":
    case "SubagentStart": {
      // After a compaction the items come back, and so do the session's own files, commands and
      // corrections, which the summary keeps worst.
      const compact = event === "SessionStart" && payload.source === "compact";
      const entries = compact ? transcript() : [];
      const text = [await tap.start(), ...(compact ? [tap.recovery(entries), tap.nudge(entries)] : [])].filter(Boolean).join("\n\n");
      return text ? JSON.stringify({ hookSpecificOutput: { hookEventName: event, additionalContext: text } }) : "{}";
    }
    case "UserPromptSubmit": {
      // A session handed to a teammate stays where it is; the user forks it or takes it back.
      const frozen = await tap.frozen();
      if (frozen) return JSON.stringify({ decision: "block", reason: frozen });
      await tap.state("working");
      await tap.user(payload.prompt ?? "");
      // The nudge answers the replies already given, so the agent writes its items as the first
      // thing of this turn. The transcript may still lack this prompt; nothing here needs it.
      // Teammates' messages always ride the prompt: the turn is the moment to act on them.
      const text = [tap.nudge(transcript()), await tap.inbox(true)].filter(Boolean).join("\n\n");
      return text ? JSON.stringify({ hookSpecificOutput: { hookEventName: event, additionalContext: text } }) : "{}";
    }
    // PostToolUse runs on every tool: a non-editing tool carries only the inbox check, which asks
    // the platform at most every 30 s per session, so a teammate's message reaches a working agent.
    case "PreToolUse":
    case "PostToolUse": {
      await tap.state("working");
      const notices: string[] = [];
      const blocks: Violation[] = [];
      const denies: string[] = [];
      const newText = toolNewText(payload.tool_input);
      for (const file of toolFilePaths(payload.tool_input)) {
        const verdict = await tap.editVerdict(file, newText);
        if (verdict.notice) notices.push(verdict.notice);
        blocks.push(...verdict.blocks);
        if (verdict.deny) denies.push(verdict.deny);
      }
      const mail = await tap.inbox(false);
      if (mail) notices.push(mail);
      // A blocking check, or a teammate's claim where the project blocks claims, denies the tool call
      // before it runs; Claude Code reads the reason to the agent. Codex shares the protocol but not
      // the decision field, so it gets the reason as a warning.
      if (event === "PreToolUse" && (blocks.length > 0 || denies.length > 0)) {
        const reason = denies[0] ?? renderBlock(blocks);
        if (deps.harness === "codex") notices.unshift(reason);
        else return JSON.stringify({ hookSpecificOutput: { hookEventName: event, permissionDecision: "deny", permissionDecisionReason: reason, ...(notices.length > 0 ? { additionalContext: notices.join("\n\n") } : {}) } });
      }
      return notices.length > 0 ? JSON.stringify({ hookSpecificOutput: { hookEventName: event, additionalContext: notices.join("\n\n") } }) : "{}";
    }
    case "Stop": {
      const entries = transcript();
      const turn = lastAssistantTurn(entries);
      await tap.assistant(turn?.text ?? "", turn?.paths ?? [], lastTurnExtras(entries));
      await tap.state("idle");
      tap.settle();
      return "{}";
    }
    // Teammates see a blocked agent (a permission prompt nobody has answered) or an idle one.
    case "Notification": {
      if (payload.notification_type === "permission_prompt") await tap.state("blocked");
      else if (payload.notification_type === "idle_prompt") await tap.state("idle");
      return "{}";
    }
    case "PreCompact":
      await tap.end();
      return "{}";
    case "SessionEnd":
      await tap.end();
      await tap.state("idle");
      return "{}";
    default:
      return empty;
  }
}
