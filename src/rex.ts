// Rex terminal integration. Two surfaces, both through what Rex already exposes: the OSC 7501
// program-status record for the tab indicator, session-picker mark and background notification,
// and the `rex` CLI for landing a handed-off session as a new tab in the session whose panes sit
// in the repository. No Rex plugin, no config file: the CLI notices REX_BLOCK and acts.
import { execFileSync } from "node:child_process";
import { closeSync, openSync, writeSync } from "node:fs";

export type RexRun = (args: string[]) => string | null;

export function inRex(env: NodeJS.ProcessEnv = process.env): boolean {
  return Boolean(env.REX_BLOCK);
}

// The pane this process runs in, as Rex names it, for presence and the fleet view.
export function rexPane(env: NodeJS.ProcessEnv = process.env): string | undefined {
  return env.REX_BLOCK || undefined;
}

export type RexState = "idle" | "working" | "done" | "blocked" | "error" | "clear";

// `ESC ] 7501 ; state=<state>[:kind=<kind>][:msg=<base64>]:id=meshpoint ESC \`. Rex keeps one record
// per id, so Meshpoint's never clobbers the harness's own (Claude Code writes app=claude-code).
export function statusSequence(state: RexState, opts: { kind?: string; msg?: string; id?: string } = {}): string {
  const parts = [`state=${state}`];
  if (opts.kind) parts.push(`kind=${opts.kind}`);
  if (opts.msg) parts.push(`msg=${Buffer.from(opts.msg, "utf8").toString("base64")}`);
  parts.push(`id=${opts.id ?? "meshpoint"}`);
  return `\u001b]7501;${parts.join(":")}\u001b\\`;
}

function writeTty(s: string): boolean {
  try {
    const fd = openSync("/dev/tty", "w");
    try {
      writeSync(fd, s);
    } finally {
      closeSync(fd);
    }
    return true;
  } catch {
    return false;
  }
}

// A question waiting for the user: shown on the tab, in the session picker, and as a system
// notification when Rex is in the background. Nothing happens outside Rex.
export function notifyRex(msg: string, opts: { env?: NodeJS.ProcessEnv; write?: (s: string) => boolean } = {}): boolean {
  if (!inRex(opts.env ?? process.env)) return false;
  return (opts.write ?? writeTty)(statusSequence("blocked", { kind: "question", msg }));
}

export function clearRex(opts: { env?: NodeJS.ProcessEnv; write?: (s: string) => boolean } = {}): boolean {
  if (!inRex(opts.env ?? process.env)) return false;
  return (opts.write ?? writeTty)(statusSequence("clear"));
}

export function defaultRexRun(args: string[]): string | null {
  try {
    return execFileSync("rex", args, { stdio: ["ignore", "pipe", "ignore"], timeout: 15_000 }).toString();
  } catch {
    return null;
  }
}

export function rexAvailable(run: RexRun = defaultRexRun): boolean {
  return run(["--version"]) !== null;
}

function parse(out: string | null): Record<string, unknown> | null {
  if (!out) return null;
  try {
    const v = JSON.parse(out) as unknown;
    return v !== null && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

// The first array of objects in an API answer, whatever Rex names it.
function rows(obj: Record<string, unknown> | null): Array<Record<string, unknown>> {
  if (!obj) return [];
  for (const v of Object.values(obj)) {
    if (Array.isArray(v) && v.every((x) => x !== null && typeof x === "object")) return v as Array<Record<string, unknown>>;
  }
  return [];
}

function pathOf(pwd: unknown): string | null {
  if (typeof pwd !== "string") return null;
  try {
    return pwd.startsWith("file://") ? decodeURIComponent(new URL(pwd).pathname) : pwd;
  } catch {
    return null;
  }
}

// The Rex session whose panes sit in `root` (a pane's working directory inside it), if any.
export function rexSessionFor(root: string, run: RexRun = defaultRexRun): string | null {
  const inside = (p: string) => p === root || p.startsWith(`${root}/`);
  for (const s of rows(parse(run(["api", "call", "session.list"])))) {
    const id = typeof s.session_id === "string" ? s.session_id : typeof s.id === "string" ? s.id : null;
    if (!id) continue;
    for (const b of rows(parse(run(["api", "call", "-s", id, "session.list_blocks"])))) {
      const block = typeof b.block_id === "string" ? b.block_id : typeof b.id === "string" ? b.id : null;
      if (!block) continue;
      const p = pathOf(parse(run(["block", "call", "-b", block, "pwd"]))?.pwd);
      if (p && inside(p)) return id;
    }
  }
  return null;
}

export interface Landing {
  // Where the tab went: an existing session that holds the repository, or a new session.
  session: string | null;
  created: "window" | "session";
  id: string | null;
}

// A new tab running `command` in `cwd`: in the session that holds the repository when there is
// one, else a new session labeled after the repository.
export function rexLand(opts: { root: string; cwd: string; label: string; sessionLabel: string; command: string[]; run?: RexRun }): Landing | null {
  const run = opts.run ?? defaultRexRun;
  const session = rexSessionFor(opts.root, run);
  if (session) {
    const out = parse(run(["window", "new", "-s", session, opts.label, "--cwd", opts.cwd, "--keep-open", "--json", "--", ...opts.command]));
    if (!out) return null;
    return { session, created: "window", id: idOf(out) };
  }
  const out = parse(run(["new", opts.sessionLabel, "--window", opts.label, "--cwd", opts.cwd, "--keep-open", "--json", "--", ...opts.command]));
  if (!out) return null;
  return { session: idOf(out), created: "session", id: idOf(out) };
}

function idOf(obj: Record<string, unknown>): string | null {
  for (const k of ["window_id", "session_id", "id"]) if (typeof obj[k] === "string") return obj[k] as string;
  for (const v of Object.values(obj)) {
    if (v !== null && typeof v === "object" && !Array.isArray(v)) {
      const inner = idOf(v as Record<string, unknown>);
      if (inner) return inner;
    }
  }
  return null;
}
