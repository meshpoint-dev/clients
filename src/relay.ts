// The relay: one process per machine that holds an inbox socket for every live Claude Code session
// here and writes each message into that session's own messaging socket, so a working agent reads it
// between tool calls and a handoff offer wakes an idle one. Without the relay the hooks deliver as
// before, on the next prompt or tool call; the relay only makes it sooner.
//
// Claude Code publishes every interactive session in `<config dir>/sessions/<pid>.json` (session id,
// checkout, socket path, busy or idle) beside a `<pid>.<hash>.key` file holding the socket's auth
// token, so nothing has to be recorded by the hooks. The socket takes newline-delimited JSON: an
// optional `{"type":"auth","token"}` line, then `{"type":"user","message":{"role":"user","content"}}`,
// which Claude Code shows as a message from another session.
import { execFileSync } from "node:child_process";
import { closeSync, existsSync, mkdirSync, openSync, readdirSync, readFileSync, readlinkSync, realpathSync, rmSync, unlinkSync, writeFileSync, writeSync } from "node:fs";
import net from "node:net";
import { homedir } from "node:os";
import path from "node:path";
import { MeshpointClient, type Message } from "@meshpoint/sdk";
import type { Config, Environment, RepoContext } from "./config.js";
import { renderMessages, senderLabel, shortMessageId, SOCKET_RETRY_MS, type InboxLog } from "./inbox.js";
import { statusSequence } from "./rex.js";
import type { InboxSocket } from "./tap.js";

// How often the relay rereads Claude Code's session registry.
export const RELAY_SCAN_MS = 5_000;
// Longest a write into a Claude Code socket may take before the message stays for the hooks.
export const RELAY_PUSH_WAIT_MS = 3_000;
// A status file older than this says the relay is not running, whatever its pid file claims.
export const RELAY_STALE_MS = 60_000;
export const RELAY_HARNESS = "claude-code";

// One interactive Claude Code session as its registry entry describes it.
export interface ClaudeSession {
  pid: number;
  session: string;
  cwd: string;
  status: string;
  socket: string;
  token: string | null;
}

export function claudeSessionsDir(env: Environment = process.env, home = homedir()): string {
  return path.join(env.CLAUDE_CONFIG_DIR || path.join(home, ".claude"), "sessions");
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "EPERM";
  }
}

// The sessions whose process is alive and whose inbox socket exists, with the token when readable.
export function readClaudeSessions(dir: string, isAlive: (pid: number) => boolean = alive, socketExists: (p: string) => boolean = existsSync): ClaudeSession[] {
  let names: string[];
  try {
    names = readdirSync(dir);
  } catch {
    return [];
  }
  const out: ClaudeSession[] = [];
  for (const name of names) {
    const m = /^(\d+)\.json$/.exec(name);
    if (!m) continue;
    const pid = Number(m[1]);
    let reg: { sessionId?: unknown; cwd?: unknown; status?: unknown; messagingSocketPath?: unknown; kind?: unknown };
    try {
      reg = JSON.parse(readFileSync(path.join(dir, name), "utf8")) as typeof reg;
    } catch {
      continue;
    }
    if (typeof reg.sessionId !== "string" || typeof reg.cwd !== "string" || typeof reg.messagingSocketPath !== "string") continue;
    if (reg.kind !== undefined && reg.kind !== "interactive") continue;
    if (!isAlive(pid) || !socketExists(reg.messagingSocketPath)) continue;
    const keyFile = names.find((n) => n.startsWith(`${pid}.`) && n.endsWith(".key"));
    let token: string | null = null;
    if (keyFile) {
      try {
        const key = JSON.parse(readFileSync(path.join(dir, keyFile), "utf8")) as { peerToken?: unknown };
        if (typeof key.peerToken === "string") token = key.peerToken;
      } catch {
        token = null;
      }
    }
    out.push({ pid, session: reg.sessionId, cwd: reg.cwd, status: typeof reg.status === "string" ? reg.status : "unknown", socket: reg.messagingSocketPath, token });
  }
  return out;
}

export type Connect = (socketPath: string) => net.Socket;

// Writes one message into a Claude Code session's socket. Resolves once the frames are written and
// the connection closed; rejects on a connection error or when the write takes too long.
export function pushToClaude(session: Pick<ClaudeSession, "socket" | "token">, text: string, connect: Connect = (p) => net.connect(p), waitMs = RELAY_PUSH_WAIT_MS): Promise<void> {
  return new Promise((resolve, reject) => {
    let settled = false;
    const done = (err?: Error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (err) reject(err);
      else resolve();
    };
    const timer = setTimeout(() => {
      sock.destroy();
      done(new Error("the session's socket did not take the message in time"));
    }, waitMs);
    const sock = connect(session.socket);
    sock.on("error", (err) => done(err));
    sock.on("connect", () => {
      const lines = [...(session.token ? [JSON.stringify({ type: "auth", token: session.token })] : []), JSON.stringify({ type: "user", message: { role: "user", content: text } })];
      sock.end(`${lines.join("\n")}\n`, () => done());
    });
  });
}

// Whether a message goes into the session now or waits for its next hook: a handoff offer always
// goes (it wakes an idle session so the agent relays it), and so does a message its sender marked
// wake (`meshpoint send --wake`); any other message only while the session is working, so nobody's
// idle agent starts a turn over a note.
export function planDelivery(m: Pick<Message, "handoff" | "wake">, status: string): "push" | "hold" {
  if (m.handoff || m.wake) return "push";
  return status === "busy" ? "push" : "hold";
}

// The text written into the session: the same peer lines the hooks inject, plus what a session the
// relay woke may do about an offer. A wake message is two lines, since Claude Code shows a socket
// message as a visible turn and adds its own peer caveat under it.
export function relayFrame(m: Message, now: number): string {
  if (m.wake && !m.handoff) {
    return [renderMessages([m], 0, now).split("\n")[0]!, `The sender woke this session for it. Tell your user in one line who wrote it and what it says, run \`meshpoint inbox ack ${shortMessageId(m.id)}\`, then do nothing else until they answer.`].join("\n");
  }
  const lines = [renderMessages([m], 0, now)];
  if (m.handoff) lines.push("This offer woke the session. Tell your user in one line that it waits and how to take it; if your user already said yes to taking handoffs earlier in this session, run `meshpoint take " + m.handoff + " --yes` yourself. Otherwise do nothing else until they answer.");
  return lines.join("\n");
}

// What the Rex tab shows while a message or an offer waits for the user.
export function relayRexMessage(m: Message): string {
  return m.handoff ? `Meshpoint: ${senderLabel(m)} hands you a session (meshpoint take ${m.handoff})` : `Meshpoint: message ${shortMessageId(m.id)} from ${senderLabel(m)}`;
}

function safe(name: string): string {
  return name.replace(/[^A-Za-z0-9._-]/g, "_");
}

// Messages the relay took from the inbox but did not write into a session: a plain message to an
// idle session, or one whose socket write failed. The next hook in that checkout takes them.
export class RelayPending {
  constructor(private readonly dir: string) {}

  private folder(root: string): string {
    return path.join(this.dir, "relay", "pending", safe(root));
  }

  put(root: string, m: Message): void {
    try {
      const folder = this.folder(root);
      mkdirSync(folder, { recursive: true, mode: 0o700 });
      writeFileSync(path.join(folder, `${safe(m.id)}.json`), JSON.stringify(m), { mode: 0o600 });
    } catch {
      // The message is in the received log and on the platform; `meshpoint inbox` still shows it.
    }
  }

  take(root: string): Message[] {
    const folder = this.folder(root);
    let names: string[];
    try {
      names = readdirSync(folder).filter((n) => n.endsWith(".json")).sort();
    } catch {
      return [];
    }
    const out: Message[] = [];
    for (const name of names) {
      const file = path.join(folder, name);
      try {
        out.push(JSON.parse(readFileSync(file, "utf8")) as Message);
      } catch {
        // Unreadable: dropped below with the file.
      }
      try {
        unlinkSync(file);
      } catch {
        // Already gone.
      }
    }
    return out.sort((a, b) => a.sent_at - b.sent_at);
  }

  count(root: string): number {
    try {
      return readdirSync(this.folder(root)).filter((n) => n.endsWith(".json")).length;
    } catch {
      return 0;
    }
  }
}

// The controlling terminal's device number from /proc/<pid>/stat (field 7, after the command name)
// as a /dev path: pseudo terminals are majors 136 to 143, consoles major 4.
export function ttyFromStat(stat: string): string | null {
  const after = stat.lastIndexOf(") ");
  if (after < 0) return null;
  const nr = Number(stat.slice(after + 2).split(" ")[4]);
  if (!Number.isFinite(nr) || nr <= 0) return null;
  const major = ((nr >> 8) & 0xfff) | ((nr >>> 0) / 0x100000000 > 0 ? Math.floor(nr / 0x100000000) & ~0xfff : 0);
  const minor = (nr & 0xff) | ((nr >> 12) & ~0xff);
  if (major >= 136 && major <= 143) return `/dev/pts/${(major - 136) * 256 + minor}`;
  if (major === 4) return `/dev/tty${minor}`;
  return null;
}

// The terminal a process writes to, for the Rex record. Linux reads the controlling terminal from
// /proc/<pid>/stat, which any process of the user may read (the fd links under /proc/<pid>/fd are
// refused to a service by the ptrace scope), then the stdout link; macOS asks ps. Null when there
// is none (a session run from a hook or a service).
export function ttyOf(pid: number, platform: NodeJS.Platform = process.platform): string | null {
  try {
    if (platform === "linux") {
      try {
        const fromStat = ttyFromStat(readFileSync(`/proc/${pid}/stat`, "utf8"));
        if (fromStat) return fromStat;
      } catch {
        // Fall through to the link.
      }
      const link = readlinkSync(`/proc/${pid}/fd/1`);
      return /^\/dev\/(pts\/\d+|tty[A-Za-z0-9]+)$/.test(link) ? link : null;
    }
    if (platform === "darwin") {
      const tty = execFileSync("ps", ["-o", "tty=", "-p", String(pid)], { stdio: ["ignore", "pipe", "ignore"], timeout: 2000 }).toString().trim();
      return tty && tty !== "??" ? `/dev/${tty}` : null;
    }
  } catch {
    return null;
  }
  return null;
}

export function writeTty(tty: string, s: string): boolean {
  try {
    const fd = openSync(tty, "w");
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

export interface RelayStatus {
  pid: number;
  started_at: number;
  updated_at: number;
  sessions: Array<{ session: string; project: string; branch: string; status: string }>;
  pushed: number;
  held: number;
}

export function relayStatusFile(stateDir: string): string {
  return path.join(stateDir, "relay", "status.json");
}

export function readRelayStatus(stateDir: string): RelayStatus | null {
  try {
    return JSON.parse(readFileSync(relayStatusFile(stateDir), "utf8")) as RelayStatus;
  } catch {
    return null;
  }
}

// running: the status file is fresh and its process is alive; stopped: the file is stale or the
// process gone; absent: no relay ever ran here.
export function relayState(stateDir: string, now = Date.now(), isAlive: (pid: number) => boolean = alive): { state: "running" | "stopped" | "absent"; status: RelayStatus | null } {
  const status = readRelayStatus(stateDir);
  if (!status) return { state: "absent", status: null };
  const fresh = now - status.updated_at < RELAY_STALE_MS;
  return { state: fresh && isAlive(status.pid) ? "running" : "stopped", status };
}

export interface RelayDeps {
  config: Config;
  stateDir: string;
  sessions: () => ClaudeSession[];
  repo: (cwd: string) => RepoContext | null;
  pending: RelayPending;
  log: InboxLog;
  machine: string;
  // Rex pane recorded by the hooks for a checkout, if any.
  pane?: (root: string) => string | undefined;
  push?: (session: ClaudeSession, text: string) => Promise<void>;
  websocket?: (url: string, headers: Record<string, string>) => InboxSocket;
  tty?: (pid: number) => string | null;
  writeTty?: (tty: string, s: string) => boolean;
  now?: () => number;
  setTimeout?: (fn: () => void, ms: number) => unknown;
  onEvent?: (line: string) => void;
}

interface Held {
  session: ClaudeSession;
  repo: RepoContext;
  socket: InboxSocket | null;
  attempt: number;
  closed: boolean;
  // A Rex record stands on the pane while something waits for the user.
  marked: boolean;
  status: string;
}

// The loop: `scan()` on an interval reconciles the inbox sockets with the live sessions; each
// message arriving on a socket is pushed or held at once.
export class Relay {
  private readonly held = new Map<string, Held>();
  private readonly startedAt: number;
  private pushed = 0;
  private heldCount = 0;
  private stopped = false;

  constructor(private readonly deps: RelayDeps) {
    this.startedAt = this.now();
  }

  private now(): number {
    return this.deps.now ? this.deps.now() : Date.now();
  }

  private say(line: string): void {
    this.deps.onEvent?.(line);
  }

  // One pass: open sockets for sessions that appeared, drop those that ended, note idle→busy flips.
  scan(): void {
    if (this.stopped) return;
    const seen = new Set<string>();
    for (const s of this.deps.sessions()) {
      seen.add(s.session);
      const cur = this.held.get(s.session);
      if (cur) {
        cur.session = s;
        if (cur.status !== s.status) {
          // The user came back: a record about a waiting message has done its job.
          if (s.status === "busy" && cur.marked) this.clearRex(cur);
          cur.status = s.status;
        }
        continue;
      }
      const repo = this.deps.repo(s.cwd);
      if (!repo) continue;
      const h: Held = { session: s, repo, socket: null, attempt: 0, closed: false, marked: false, status: s.status };
      this.held.set(s.session, h);
      this.say(`session ${s.session.slice(0, 8)} on ${repo.project} @ ${repo.branch} (${s.status})`);
      this.connect(h);
    }
    for (const [id, h] of this.held) {
      if (seen.has(id)) continue;
      h.closed = true;
      h.socket?.close();
      this.held.delete(id);
      this.say(`session ${id.slice(0, 8)} ended`);
    }
    this.writeStatus();
  }

  private client(h: Held): MeshpointClient {
    return new MeshpointClient({ baseUrl: this.deps.config.baseUrl, token: this.deps.config.token, project: h.repo.project, branch: h.repo.branch });
  }

  private connect(h: Held): void {
    if (h.closed || this.stopped) return;
    const later = (fn: () => void, ms: number) => (this.deps.setTimeout ?? ((f, m) => setTimeout(f, m).unref?.()))(fn, ms);
    try {
      const pane = this.deps.pane?.(h.repo.root);
      const { url, headers } = this.client(h).inboxSocket({ session: h.session.session, agent: RELAY_HARNESS, machine: this.deps.machine, harness: RELAY_HARNESS, state: h.status === "busy" ? "working" : "idle", ...(pane ? { pane } : {}) });
      const ws = (this.deps.websocket ?? defaultWebSocket)(url, headers);
      h.socket = ws;
      ws.addEventListener("message", (event) => {
        try {
          const frame = JSON.parse(String(event.data)) as { type?: string; message?: Message };
          if (frame.type !== "message" || !frame.message) return;
          h.attempt = 0;
          void this.handle(h, frame.message);
        } catch {
          // A frame the relay does not read changes nothing.
        }
      });
      const retry = () => {
        if (h.closed || this.stopped) return;
        h.socket = null;
        later(() => this.connect(h), SOCKET_RETRY_MS[Math.min(h.attempt, SOCKET_RETRY_MS.length - 1)]!);
        h.attempt += 1;
      };
      ws.addEventListener("close", retry);
      ws.addEventListener("error", () => undefined);
    } catch {
      if (!h.closed) later(() => this.connect(h), SOCKET_RETRY_MS[SOCKET_RETRY_MS.length - 1]!);
    }
  }

  // A message for this session: logged first, then written into the session or held for its hooks.
  async handle(h: Held, m: Message): Promise<void> {
    this.deps.log.append(m);
    const plan = planDelivery(m, h.session.status);
    if (plan === "push") {
      try {
        await (this.deps.push ?? pushToClaude)(h.session, relayFrame(m, this.now()));
        this.pushed += 1;
        this.say(`pushed ${shortMessageId(m.id)} into ${h.session.session.slice(0, 8)}`);
        // An offer or a wake message that woke an idle session still waits for the user; a message a
        // working agent reads needs no mark.
        if (m.handoff || h.session.status !== "busy") this.markRex(h, m);
        this.writeStatus();
        return;
      } catch (err) {
        this.say(`push of ${shortMessageId(m.id)} failed: ${err instanceof Error ? err.message : String(err)}; held for the next hook`);
      }
    }
    this.deps.pending.put(h.repo.root, m);
    this.heldCount += 1;
    this.say(`held ${shortMessageId(m.id)} for ${h.repo.root}`);
    this.markRex(h, m);
    this.writeStatus();
  }

  private markRex(h: Held, m: Message): void {
    const tty = (this.deps.tty ?? ttyOf)(h.session.pid);
    if (!tty) return;
    if ((this.deps.writeTty ?? writeTty)(tty, statusSequence("blocked", { kind: "question", msg: relayRexMessage(m) }))) h.marked = true;
  }

  private clearRex(h: Held): void {
    const tty = (this.deps.tty ?? ttyOf)(h.session.pid);
    if (tty) (this.deps.writeTty ?? writeTty)(tty, statusSequence("clear"));
    h.marked = false;
  }

  status(): RelayStatus {
    return {
      pid: process.pid,
      started_at: this.startedAt,
      updated_at: this.now(),
      sessions: [...this.held.values()].map((h) => ({ session: h.session.session, project: h.repo.project, branch: h.repo.branch, status: h.session.status })),
      pushed: this.pushed,
      held: this.heldCount,
    };
  }

  private writeStatus(): void {
    try {
      const file = relayStatusFile(this.deps.stateDir);
      mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
      writeFileSync(file, JSON.stringify(this.status()), { mode: 0o600 });
    } catch {
      // Doctor then says stopped; the relay still relays.
    }
  }

  stop(): void {
    this.stopped = true;
    for (const h of this.held.values()) {
      h.closed = true;
      h.socket?.close();
    }
    this.held.clear();
    try {
      rmSync(relayStatusFile(this.deps.stateDir), { force: true });
    } catch {
      // Nothing to remove.
    }
  }
}

function defaultWebSocket(url: string, headers: Record<string, string>): InboxSocket {
  const Ctor = (globalThis as { WebSocket?: new (url: string, options?: unknown) => InboxSocket }).WebSocket;
  if (!Ctor) throw new Error("no WebSocket in this runtime");
  return new Ctor(url, { headers });
}

export function renderRelayStatus(r: ReturnType<typeof relayState>, now = Date.now()): string {
  if (r.state === "absent") return "relay not running here; meshpoint relay install starts it as a user service";
  const s = r.status!;
  if (r.state === "stopped") return `relay stopped (last seen ${Math.round((now - s.updated_at) / 1000)}s ago, pid ${s.pid}); meshpoint relay install starts it`;
  const sessions = s.sessions.length === 0 ? "no Claude Code sessions" : s.sessions.map((x) => `${x.session.slice(0, 8)} ${x.project.split("--").slice(1).join("/")} @ ${x.branch} (${x.status})`).join(", ");
  return `relay running (pid ${s.pid}, up ${Math.round((now - s.started_at) / 60_000)} min): ${sessions}; ${s.pushed} pushed, ${s.held} held for hooks`;
}

// Install as a user service: a systemd user unit on Linux, a launchd agent on macOS. `connect`
// never does this; the relay is opt-in per machine.
export const SYSTEMD_UNIT = "meshpoint-relay.service";
export const LAUNCHD_LABEL = "dev.meshpoint.relay";

export function systemdUnitText(node: string, bin: string): string {
  return [
    "[Unit]",
    "Description=Meshpoint relay: team inbox into Claude Code sessions",
    "After=default.target",
    "",
    "[Service]",
    `ExecStart=${node} ${bin} relay run`,
    "Restart=on-failure",
    "RestartSec=5",
    "",
    "[Install]",
    "WantedBy=default.target",
    "",
  ].join("\n");
}

export function launchdPlistText(node: string, bin: string, home: string): string {
  const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;");
  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">',
    '<plist version="1.0">',
    "<dict>",
    `  <key>Label</key><string>${LAUNCHD_LABEL}</string>`,
    "  <key>ProgramArguments</key>",
    "  <array>",
    `    <string>${esc(node)}</string>`,
    `    <string>${esc(bin)}</string>`,
    "    <string>relay</string>",
    "    <string>run</string>",
    "  </array>",
    "  <key>RunAtLoad</key><true/>",
    "  <key>KeepAlive</key><true/>",
    "  <key>EnvironmentVariables</key>",
    `  <dict><key>HOME</key><string>${esc(home)}</string></dict>`,
    "</dict>",
    "</plist>",
    "",
  ].join("\n");
}

export type Runner = (cmd: string, args: string[], env?: NodeJS.ProcessEnv) => string | null;

export function defaultRunner(cmd: string, args: string[], env: NodeJS.ProcessEnv = process.env): string | null {
  try {
    return execFileSync(cmd, args, { stdio: ["ignore", "pipe", "ignore"], timeout: 20_000, env }).toString();
  } catch {
    return null;
  }
}

// `systemctl --user` finds the user manager through `$XDG_RUNTIME_DIR/bus`. A terminal multiplexer
// (Rex sets XDG_RUNTIME_DIR to its own directory) moves that variable, so systemctl is pointed at
// the user's real runtime directory when its bus socket is there.
export function systemctlEnv(uid: number, base: NodeJS.ProcessEnv = process.env, exists: (p: string) => boolean = existsSync): NodeJS.ProcessEnv {
  const runtime = `/run/user/${uid}`;
  if (!exists(path.join(runtime, "bus"))) return base;
  return { ...base, XDG_RUNTIME_DIR: runtime, DBUS_SESSION_BUS_ADDRESS: `unix:path=${runtime}/bus` };
}

export interface InstallOptions {
  platform?: NodeJS.Platform;
  home?: string;
  node?: string;
  bin?: string;
  run?: Runner;
  uid?: number;
}

export function serviceFile(platform: NodeJS.Platform, home: string): string {
  return platform === "darwin" ? path.join(home, "Library", "LaunchAgents", `${LAUNCHD_LABEL}.plist`) : path.join(home, ".config", "systemd", "user", SYSTEMD_UNIT);
}

export function installRelay(opts: InstallOptions = {}): { file: string; started: boolean; detail: string } {
  const platform = opts.platform ?? process.platform;
  const home = opts.home ?? homedir();
  const node = opts.node ?? process.execPath;
  const bin = opts.bin ?? realBin();
  const run = opts.run ?? defaultRunner;
  const uid = opts.uid ?? process.getuid?.() ?? 1000;
  const file = serviceFile(platform, home);
  mkdirSync(path.dirname(file), { recursive: true });
  if (platform === "darwin") {
    writeFileSync(file, launchdPlistText(node, bin, home));
    const domain = `gui/${uid}`;
    run("launchctl", ["bootout", `${domain}/${LAUNCHD_LABEL}`]);
    const ok = run("launchctl", ["bootstrap", domain, file]) !== null;
    return { file, started: ok, detail: ok ? "launchd agent loaded" : "written, but launchctl bootstrap failed; run it by hand" };
  }
  if (platform !== "linux") throw new Error("meshpoint relay install supports Linux (systemd user units) and macOS (launchd agents)");
  writeFileSync(file, systemdUnitText(node, bin));
  const env = systemctlEnv(uid);
  const reload = run("systemctl", ["--user", "daemon-reload"], env) !== null;
  const ok = reload && run("systemctl", ["--user", "enable", "--now", SYSTEMD_UNIT], env) !== null;
  return { file, started: ok, detail: ok ? "systemd user unit enabled and started" : `written, but systemctl --user failed; is the user manager running (no bus at /run/user/${uid}/bus)?` };
}

// The CLI's own entry file, through the symlink npm installs under bin/.
function realBin(): string {
  const argv = process.argv[1]!;
  try {
    return realpathSync(argv);
  } catch {
    return argv;
  }
}

export function uninstallRelay(opts: InstallOptions = {}): { file: string; removed: boolean } {
  const platform = opts.platform ?? process.platform;
  const home = opts.home ?? homedir();
  const run = opts.run ?? defaultRunner;
  const uid = opts.uid ?? process.getuid?.() ?? 1000;
  const file = serviceFile(platform, home);
  const env = systemctlEnv(uid);
  if (platform === "darwin") run("launchctl", ["bootout", `gui/${uid}/${LAUNCHD_LABEL}`]);
  else run("systemctl", ["--user", "disable", "--now", SYSTEMD_UNIT], env);
  const removed = existsSync(file);
  rmSync(file, { force: true });
  if (platform !== "darwin") run("systemctl", ["--user", "daemon-reload"], env);
  return { file, removed };
}
