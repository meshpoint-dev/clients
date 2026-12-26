import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import net from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import type { Message } from "@meshpoint/sdk";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { runClaudeCodeTap, type TapDeps } from "../src/claude-code/tap.js";
import { Checkpoints } from "../src/checkpoints.js";
import { relayCheck } from "../src/doctor.js";
import { InboxLog } from "../src/inbox.js";
import {
  installRelay,
  launchdPlistText,
  planDelivery,
  pushToClaude,
  readClaudeSessions,
  readRelayStatus,
  Relay,
  relayFrame,
  RelayPending,
  relayRexMessage,
  relayState,
  renderRelayStatus,
  serviceFile,
  systemctlEnv,
  ttyFromStat,
  systemdUnitText,
  uninstallRelay,
  type ClaudeSession,
} from "../src/relay.js";
import { statusSequence } from "../src/rex.js";
import { Spool } from "../src/spool.js";
import type { InboxSocket } from "../src/tap.js";

const NOW = 1_700_000_000_000;

function message(over: Partial<Message> = {}): Message {
  return {
    id: "3f9c1a2b-0000-4000-8000-000000000001",
    from: "u_bob",
    from_handle: "bob",
    from_agent: "claude-code",
    by_agent: false,
    to: "u_alice",
    to_handle: "alice",
    project: "github.com--acme--web",
    branch: "feat/token",
    text: "stop, I am on the token refresh",
    sent_at: NOW - 120_000,
    delivered_at: null,
    delivered_to: null,
    read_at: null,
    todo_id: null,
    ...over,
  };
}

function session(over: Partial<ClaudeSession> = {}): ClaudeSession {
  return { pid: 4242, session: "4eb99a68-491d-48ee-917c-69c42fe61e07", cwd: "/home/u/Code/web", status: "busy", socket: "/run/user/1000/cc-socks/4242.sock", token: "t0k", ...over };
}

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), "mp-relay-"));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

describe("Claude Code session registry", () => {
  it("reads live interactive sessions with their socket and token, skipping dead, socketless and non-interactive ones", () => {
    const reg = path.join(dir, "sessions");
    mkdirSync(reg);
    const entry = (pid: number, over: Record<string, unknown> = {}) => writeFileSync(path.join(reg, `${pid}.json`), JSON.stringify({ pid, sessionId: `s-${pid}`, cwd: "/home/u/Code/web", status: "idle", kind: "interactive", messagingSocketPath: `/run/cc/${pid}.sock`, ...over }));
    entry(1, { status: "busy" });
    writeFileSync(path.join(reg, "1.abcdef.key"), JSON.stringify({ peerToken: "secret-1", procStart: "1" }));
    entry(2);
    entry(3, { kind: "sdk" });
    entry(4);
    entry(5, { messagingSocketPath: undefined });
    writeFileSync(path.join(reg, "junk.json"), "{}");
    const got = readClaudeSessions(reg, (pid) => pid !== 4, (p) => p !== "/run/cc/2.sock" || true);
    expect(got.map((s) => [s.pid, s.session, s.status, s.token])).toEqual([
      [1, "s-1", "busy", "secret-1"],
      [2, "s-2", "idle", null],
    ]);
    expect(readClaudeSessions(path.join(dir, "missing"))).toEqual([]);
  });
});

describe("the socket write", () => {
  it("sends the auth line then the user frame, newline-delimited, and resolves when the session took them", async () => {
    const sockPath = path.join(dir, "cc.sock");
    const lines: string[] = [];
    const server = net.createServer((c) => {
      let buf = "";
      c.on("data", (d) => {
        buf += d.toString();
      });
      c.on("end", () => lines.push(...buf.split("\n").filter(Boolean)));
    });
    await new Promise<void>((r) => server.listen(sockPath, r));
    await pushToClaude({ socket: sockPath, token: "t0k" }, "hello");
    await new Promise((r) => setTimeout(r, 50));
    expect(lines.map((l) => JSON.parse(l))).toEqual([
      { type: "auth", token: "t0k" },
      { type: "user", message: { role: "user", content: "hello" } },
    ]);
    lines.length = 0;
    await pushToClaude({ socket: sockPath, token: null }, "no auth");
    await new Promise((r) => setTimeout(r, 50));
    expect(lines.map((l) => JSON.parse(l).type)).toEqual(["user"]);
    server.close();
  });

  it("rejects when nothing listens and when the write takes too long", async () => {
    await expect(pushToClaude({ socket: path.join(dir, "none.sock"), token: null }, "x")).rejects.toThrow();
    const sockPath = path.join(dir, "slow.sock");
    const server = net.createServer(() => undefined);
    await new Promise<void>((r) => server.listen(sockPath, r));
    const hang = () => {
      const s = new net.Socket();
      // Connects, but the write callback never fires because nothing is written.
      setTimeout(() => s.emit("connect"), 1);
      s.end = ((..._args: unknown[]) => s) as typeof s.end;
      return s;
    };
    await expect(pushToClaude({ socket: sockPath, token: null }, "x", hang, 30)).rejects.toThrow(/in time/);
    server.close();
  });
});

describe("delivery policy and frames", () => {
  it("pushes handoff offers and wake messages always, other messages only into a busy session", () => {
    expect(planDelivery(message(), "busy")).toBe("push");
    expect(planDelivery(message(), "idle")).toBe("hold");
    expect(planDelivery(message({ handoff: "h1" }), "idle")).toBe("push");
    expect(planDelivery(message({ wake: true }), "idle")).toBe("push");
    expect(planDelivery(message({ wake: true }), "shell")).toBe("push");
  });

  it("writes the hooks' peer lines, plus what a woken session may do about an offer", () => {
    expect(relayFrame(message(), NOW)).toContain('Meshpoint message 3f9c1a2b from @bob (sent 2m ago from acme/web @ feat/token): "stop, I am on the token refresh"');
    expect(relayFrame(message(), NOW)).not.toContain("woke");
    expect(relayFrame(message(), NOW)).not.toContain("woke this session");
    expect(relayFrame(message({ wake: true }), NOW).split("\n")).toEqual([
      'Meshpoint message 3f9c1a2b from @bob (sent 2m ago from acme/web @ feat/token): "stop, I am on the token refresh"',
      "The sender woke this session for it. Tell your user in one line who wrote it and what it says, run `meshpoint inbox ack 3f9c1a2b`, then do nothing else until they answer.",
    ]);
    const offer = relayFrame(message({ handoff: "h1", text: "take it: meshpoint take h1" }), NOW);
    expect(offer).toContain("Meshpoint handoff 3f9c1a2b from @bob");
    expect(offer).toContain("run `meshpoint take h1 --yes` yourself");
    expect(relayRexMessage(message({ handoff: "h1" }))).toBe("Meshpoint: @bob hands you a session (meshpoint take h1)");
    expect(relayRexMessage(message({ by_agent: true, from_agent: "codex" }))).toBe("Meshpoint: message 3f9c1a2b from @bob's codex");
  });
});

describe("ttyFromStat", () => {
  it("decodes the controlling terminal from the stat line, past a command name with spaces and parens", () => {
    expect(ttyFromStat("1012515 (node (x) y) S 1 1 1 34818 0 0")).toBe("/dev/pts/2");
    expect(ttyFromStat("7 (claude) S 1 7 7 34819 0")).toBe("/dev/pts/3");
    expect(ttyFromStat("7 (claude) S 1 7 7 35074 0")).toBe("/dev/pts/258");
    expect(ttyFromStat("7 (getty) S 1 7 7 1025 0")).toBe("/dev/tty1");
    expect(ttyFromStat("7 (relay) S 1 7 7 0 0")).toBeNull();
    expect(ttyFromStat("garbage")).toBeNull();
  });
});

describe("RelayPending", () => {
  it("keeps messages per checkout, hands them back oldest first once, and counts them", () => {
    const p = new RelayPending(dir);
    p.put("/home/u/Code/web", message({ id: "b", sent_at: NOW }));
    p.put("/home/u/Code/web", message({ id: "a", sent_at: NOW - 1000 }));
    p.put("/home/u/Code/other", message({ id: "c" }));
    expect(p.count("/home/u/Code/web")).toBe(2);
    expect(p.take("/home/u/Code/web").map((m) => m.id)).toEqual(["a", "b"]);
    expect(p.take("/home/u/Code/web")).toEqual([]);
    expect(p.count("/home/u/Code/other")).toBe(1);
    expect(p.take("/nowhere")).toEqual([]);
  });
});

class FakeSocket implements InboxSocket {
  listeners: Record<string, Array<(e: any) => void>> = {};
  closed = false;
  addEventListener(type: string, listener: (e: any) => void): void {
    (this.listeners[type] ??= []).push(listener);
  }
  send(): void {}
  close(): void {
    this.closed = true;
  }
  deliver(m: Message): void {
    for (const l of this.listeners.message ?? []) l({ data: JSON.stringify({ type: "message", message: m }) });
  }
}

describe("Relay", () => {
  function relay(sessions: () => ClaudeSession[], over: Partial<ConstructorParameters<typeof Relay>[0]> = {}) {
    const sockets: Array<{ url: string; socket: FakeSocket }> = [];
    const pushes: Array<{ session: string; text: string }> = [];
    const ttyWrites: string[] = [];
    const events: string[] = [];
    const pending = new RelayPending(dir);
    const r = new Relay({
      config: { baseUrl: "https://api.test", token: "tok" },
      stateDir: dir,
      sessions,
      repo: (cwd) => (cwd.endsWith("web") ? { project: "github.com--acme--web", branch: "feat/token", root: cwd } : null),
      pending,
      log: new InboxLog(dir),
      machine: "m5",
      pane: () => "block:9",
      push: async (s, text) => {
        pushes.push({ session: s.session, text });
      },
      websocket: (url) => {
        const socket = new FakeSocket();
        sockets.push({ url, socket });
        return socket;
      },
      tty: () => "/dev/pts/7",
      writeTty: (_tty, s) => (ttyWrites.push(s), true),
      now: () => NOW,
      setTimeout: () => undefined,
      onEvent: (l) => events.push(l),
      ...over,
    });
    return { r, sockets, pushes, ttyWrites, events, pending };
  }

  it("opens one inbox socket per live session as that session, pushes into a working one and logs the message", async () => {
    const { r, sockets, pushes, ttyWrites } = relay(() => [session()]);
    r.scan();
    expect(sockets).toHaveLength(1);
    const url = new URL(sockets[0]!.url);
    expect(url.pathname).toBe("/v1/inbox/socket");
    expect(Object.fromEntries(url.searchParams)).toEqual({ project: "github.com--acme--web", branch: "feat/token", session: "4eb99a68-491d-48ee-917c-69c42fe61e07", agent: "claude-code", machine: "m5", harness: "claude-code", state: "working", pane: "block:9" });
    sockets[0]!.socket.deliver(message());
    await new Promise((r) => setTimeout(r, 0));
    expect(pushes).toEqual([{ session: "4eb99a68-491d-48ee-917c-69c42fe61e07", text: relayFrame(message(), NOW) }]);
    expect(ttyWrites).toEqual([]);
    expect(readFileSync(path.join(dir, "inbox", "received.jsonl"), "utf8").trim().split("\n")).toHaveLength(1);
    const status = readRelayStatus(dir)!;
    expect(status.pushed).toBe(1);
    expect(status.sessions).toEqual([{ session: "4eb99a68-491d-48ee-917c-69c42fe61e07", project: "github.com--acme--web", branch: "feat/token", status: "busy" }]);
  });

  it("holds a plain message for an idle session's hooks and marks the Rex pane until the session is busy again", async () => {
    let status = "idle";
    const { r, sockets, pushes, ttyWrites, pending } = relay(() => [session({ status })]);
    r.scan();
    sockets[0]!.socket.deliver(message());
    await new Promise((r) => setTimeout(r, 0));
    expect(pushes).toEqual([]);
    expect(pending.count("/home/u/Code/web")).toBe(1);
    expect(ttyWrites).toEqual([statusSequence("blocked", { kind: "question", msg: "Meshpoint: message 3f9c1a2b from @bob" })]);
    status = "busy";
    r.scan();
    expect(ttyWrites).toHaveLength(2);
    expect(ttyWrites[1]).toBe(statusSequence("clear"));
    expect(readRelayStatus(dir)!.held).toBe(1);
  });

  it("wakes an idle session with a handoff offer, keeps the Rex mark, and falls back to the hooks when the push fails", async () => {
    const { r, sockets, pushes, ttyWrites, pending } = relay(() => [session({ status: "idle" })]);
    r.scan();
    sockets[0]!.socket.deliver(message({ id: "a666a280-0000-4000-8000-000000000002", handoff: "h1" }));
    await new Promise((r) => setTimeout(r, 0));
    expect(pushes).toHaveLength(1);
    expect(pushes[0]!.text).toContain("meshpoint take h1 --yes");
    expect(ttyWrites).toEqual([statusSequence("blocked", { kind: "question", msg: "Meshpoint: @bob hands you a session (meshpoint take h1)" })]);
    expect(pending.count("/home/u/Code/web")).toBe(0);

    const failing = relay(() => [session()], {
      push: async () => {
        throw new Error("ECONNREFUSED");
      },
    });
    failing.r.scan();
    failing.sockets[0]!.socket.deliver(message());
    await new Promise((r) => setTimeout(r, 0));
    expect(failing.pending.count("/home/u/Code/web")).toBe(1);
    expect(failing.events.some((e) => e.includes("failed") && e.includes("held"))).toBe(true);
  });

  it("pushes a wake message into an idle session and marks its Rex pane", async () => {
    const { r, sockets, pushes, ttyWrites, pending } = relay(() => [session({ status: "idle" })]);
    r.scan();
    sockets[0]!.socket.deliver(message({ wake: true, text: "stop now" }));
    await new Promise((r) => setTimeout(r, 0));
    expect(pushes).toHaveLength(1);
    expect(pushes[0]!.text).toContain('"stop now"');
    expect(pushes[0]!.text).toContain("woke this session");
    expect(ttyWrites).toEqual([statusSequence("blocked", { kind: "question", msg: "Meshpoint: message 3f9c1a2b from @bob" })]);
    expect(pending.count("/home/u/Code/web")).toBe(0);
  });

  it("closes the socket of a session that ended, skips checkouts without an origin, and removes its status on stop", () => {
    let live = [session(), session({ pid: 1, session: "other", cwd: "/tmp/scratch" })];
    const { r, sockets } = relay(() => live);
    r.scan();
    expect(sockets).toHaveLength(1);
    live = [];
    r.scan();
    expect(sockets[0]!.socket.closed).toBe(true);
    expect(readRelayStatus(dir)!.sessions).toEqual([]);
    r.stop();
    expect(readRelayStatus(dir)).toBeNull();
  });
});

describe("hooks take what the relay held", () => {
  it("renders held messages on a throttled tool call and ahead of fetched ones at the prompt", async () => {
    const pending = new RelayPending(dir);
    pending.put("/repo", message({ id: "a666a280-0000-4000-8000-000000000002", text: "held by the relay" }));
    const fetchImpl = vi.fn(async (input: string | URL | Request) => {
      const url = String(input);
      if (url.includes("/v1/inbox")) return Response.json({ messages: [message()], more: 0 });
      return Response.json({ accepted: 1 }, { status: 202 });
    });
    const checkpoints = new Checkpoints(dir);
    checkpoints.markInboxCheck("s1", NOW - 1000);
    const deps: TapDeps = {
      config: { baseUrl: "https://api.test", token: "tok" },
      repo: () => ({ project: "github.com--acme--web", branch: "master", root: "/repo" }),
      readTranscript: () => "",
      spool: new Spool(dir),
      checkpoints,
      now: () => NOW,
      fetch: fetchImpl as unknown as typeof fetch,
      relayPending: pending,
    };
    const tool = JSON.parse(await runClaudeCodeTap({ hook_event_name: "PostToolUse", session_id: "s1", cwd: "/repo", tool_name: "Bash", tool_input: {} }, deps));
    expect(tool.hookSpecificOutput.additionalContext).toContain("held by the relay");
    expect(tool.hookSpecificOutput.additionalContext).not.toContain("token refresh");
    expect(fetchImpl.mock.calls.some((c) => String(c[0]).includes("/v1/inbox"))).toBe(false);
    pending.put("/repo", message({ id: "a666a280-0000-4000-8000-000000000003", text: "held again" }));
    const prompt = JSON.parse(await runClaudeCodeTap({ hook_event_name: "UserPromptSubmit", session_id: "s1", cwd: "/repo", prompt: "go" }, deps));
    const text: string = prompt.hookSpecificOutput.additionalContext;
    expect(text.indexOf("held again")).toBeLessThan(text.indexOf("token refresh"));
  });
});

describe("service install and doctor", () => {
  it("writes a systemd user unit on Linux and a launchd agent on macOS, through the given runner", () => {
    const home = path.join(dir, "home");
    const run = vi.fn((_cmd: string, _args: string[]) => "");
    const out = installRelay({ platform: "linux", home, node: "/usr/bin/node", bin: "/lib/meshpoint/bin.js", run });
    expect(out.started).toBe(true);
    expect(out.file).toBe(serviceFile("linux", home));
    expect(readFileSync(out.file, "utf8")).toBe(systemdUnitText("/usr/bin/node", "/lib/meshpoint/bin.js"));
    expect(readFileSync(out.file, "utf8")).toContain("ExecStart=/usr/bin/node /lib/meshpoint/bin.js relay run");
    expect(run.mock.calls.map((c) => c[1].join(" "))).toEqual(["--user daemon-reload", "--user enable --now meshpoint-relay.service"]);
    expect(uninstallRelay({ platform: "linux", home, run })).toEqual({ file: out.file, removed: true });
    expect(existsSync(out.file)).toBe(false);

    const mac = installRelay({ platform: "darwin", home, node: "/opt/node", bin: "/lib/bin.js", run, uid: 501 });
    expect(mac.file).toBe(path.join(home, "Library", "LaunchAgents", "dev.meshpoint.relay.plist"));
    expect(readFileSync(mac.file, "utf8")).toBe(launchdPlistText("/opt/node", "/lib/bin.js", home));
    expect(run.mock.calls.at(-1)![1]).toEqual(["bootstrap", "gui/501", mac.file]);
    expect(() => installRelay({ platform: "win32", home, run })).toThrow(/Linux/);
  });

  it("points systemctl at the user's real runtime directory when a multiplexer moved XDG_RUNTIME_DIR", () => {
    const base = { XDG_RUNTIME_DIR: "/run/rex", HOME: "/home/u" };
    expect(systemctlEnv(1000, base, (p) => p === "/run/user/1000/bus")).toEqual({ XDG_RUNTIME_DIR: "/run/user/1000", DBUS_SESSION_BUS_ADDRESS: "unix:path=/run/user/1000/bus", HOME: "/home/u" });
    expect(systemctlEnv(1000, base, () => false)).toBe(base);
    const run = vi.fn((_cmd: string, _args: string[], _env?: NodeJS.ProcessEnv) => "");
    installRelay({ platform: "linux", home: path.join(dir, "h2"), node: "/n", bin: "/b", run, uid: 1000 });
    expect(run.mock.calls[0]![2]).toBeDefined();
  });

  it("reports absent, running and stopped from the status file", () => {
    expect(relayState(dir, NOW).state).toBe("absent");
    expect(relayCheck(dir, path.join(dir, "unit"), NOW)).toMatchObject({ id: "relay", status: "info" });
    mkdirSync(path.join(dir, "relay"), { recursive: true });
    const status = { pid: 77, started_at: NOW - 600_000, updated_at: NOW - 5_000, sessions: [{ session: "4eb99a68-491d", project: "github.com--acme--web", branch: "feat/token", status: "busy" }], pushed: 3, held: 1 };
    writeFileSync(path.join(dir, "relay", "status.json"), JSON.stringify(status));
    expect(renderRelayStatus(relayState(dir, NOW, () => true), NOW)).toBe("relay running (pid 77, up 10 min): 4eb99a68 acme/web @ feat/token (busy); 3 pushed, 1 held for hooks");
    expect(relayCheck(dir, path.join(dir, "unit"), NOW, () => true).status).toBe("ok");
    expect(relayState(dir, NOW, () => false).state).toBe("stopped");
    expect(relayCheck(dir, path.join(dir, "unit"), NOW, () => false).status).toBe("info");
    writeFileSync(path.join(dir, "unit"), "");
    expect(relayCheck(dir, path.join(dir, "unit"), NOW, () => false)).toMatchObject({ status: "fail" });
    writeFileSync(path.join(dir, "relay", "status.json"), JSON.stringify({ ...status, updated_at: NOW - 120_000 }));
    expect(relayState(dir, NOW, () => true).state).toBe("stopped");
  });
});
