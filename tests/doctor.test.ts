import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it, vi } from "vitest";
import { saveConfig } from "../src/config.js";
import { agoText, hooksCheck, renderDoctor, runDoctor } from "../src/doctor.js";
import { Health } from "../src/health.js";
import { contextOf, replaySessionStart, sessionStartCommand, sessionStartPayload, type Runner } from "../src/replay.js";

const home = mkdtempSync(path.join(tmpdir(), "mp-doctor-"));
const env = { HOME: home, PATH: "" };
const repo = path.join(home, "repo");
const now = 1_800_000_000_000;
afterAll(() => rmSync(home, { recursive: true, force: true }));

mkdirSync(repo);
execFileSync("git", ["init", "-q", "-b", "master"], { cwd: repo });
execFileSync("git", ["remote", "add", "origin", "https://github.com/acme/web.git"], { cwd: repo });
execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@x", "commit", "-q", "--allow-empty", "-m", "init"], { cwd: repo });

function fakeFetch(opts: { me?: number; capture?: number | null; projectStatus?: number } = {}) {
  return vi.fn(async (input: string | URL | Request) => {
    const url = String(input);
    if (url.endsWith("/v1/me")) {
      if (opts.me === 401) return Response.json({ error: "unauthorized" }, { status: 401 });
      return Response.json({ user: { id: "u_1", email: "a@acme.test", name: null }, org: { id: "o_1", name: "acme", role: "owner" }, orgs: [] });
    }
    if (url.includes("/v1/project?project=github.com--acme--web")) {
      if (opts.projectStatus) return Response.json({ error: "no" }, { status: opts.projectStatus });
      return Response.json({ project: "github.com--acme--web", last_capture_at: opts.capture === undefined ? now - 120_000 : opts.capture, items: 6, branches: [], presence: [], captures_1h: 1 });
    }
    return new Response("nope", { status: 404 });
  }) as unknown as typeof fetch;
}

describe("doctor", () => {
  it("fails without a login or a harness and says what to run", async () => {
    const report = await runDoctor({ env, home, cwd: home, fetch: fakeFetch(), now });
    expect(report.ok).toBe(false);
    const byId = Object.fromEntries(report.checks.map((c) => [c.id, c]));
    expect(byId.config).toMatchObject({ status: "fail" });
    expect(byId.config?.detail).toMatch(/run meshpoint login/);
    expect(byId.repo).toMatchObject({ status: "fail" });
    expect(byId.harness).toMatchObject({ status: "fail" });
    expect(byId.spool).toMatchObject({ status: "ok" });
    expect(renderDoctor(report)).toMatch(/^✗ config/m);
    expect(renderDoctor(report)).toContain("not ready");
  });

  it("passes with a login, a repo, a connected harness and a recent capture", async () => {
    saveConfig({ baseUrl: "https://api.test", token: "tok" }, env, home);
    mkdirSync(path.join(home, ".claude"), { recursive: true });
    writeFileSync(path.join(home, ".claude", "settings.json"), JSON.stringify({ hooks: { Stop: [{ hooks: [{ type: "command", command: "meshpoint tap claude-code" }] }] } }));
    mkdirSync(path.join(home, ".cursor"), { recursive: true });
    const report = await runDoctor({ env, home, cwd: repo, fetch: fakeFetch(), now });
    const byId = Object.fromEntries(report.checks.map((c) => [c.id, c]));
    expect(byId.token).toMatchObject({ status: "ok", detail: "a@acme.test, org acme (owner)" });
    expect(byId.repo).toMatchObject({ status: "ok", detail: "github.com--acme--web on master" });
    expect(byId["harness:claude-code"]).toMatchObject({ status: "ok", detail: "connected in user scope" });
    expect(byId["harness:cursor"]).toMatchObject({ status: "fail", detail: "found but not connected; run meshpoint connect cursor" });
    expect(byId.capture).toMatchObject({ status: "ok", detail: "last capture 2 min ago, 6 items" });
    expect(report.ok).toBe(false);

    rmSync(path.join(home, ".cursor"), { recursive: true });
    const clean = await runDoctor({ env, home, cwd: repo, fetch: fakeFetch(), now });
    expect(clean.ok).toBe(true);
    expect(renderDoctor(clean)).toMatch(/\nready$/);
  });

  it("checks folder trust for hooks installed in the repository", async () => {
    saveConfig({ baseUrl: "https://api.test", token: "tok" }, env, home);
    mkdirSync(path.join(repo, ".codex"), { recursive: true });
    writeFileSync(path.join(repo, ".codex", "hooks.json"), JSON.stringify({ hooks: { Stop: [{ hooks: [{ type: "command", command: "meshpoint tap codex" }] }] } }));
    mkdirSync(path.join(home, ".codex"), { recursive: true });
    writeFileSync(path.join(home, ".codex", "config.toml"), `[projects."${path.join(home, "elsewhere")}"]\ntrust_level = "trusted"\n`);
    const report = await runDoctor({ env, home, cwd: repo, fetch: fakeFetch(), now });
    const byId = Object.fromEntries(report.checks.map((c) => [c.id, c]));
    expect(byId["harness:codex"]).toMatchObject({ status: "ok", detail: `connected in this repo (${path.join(repo, ".codex", "hooks.json")})` });
    expect(byId["trust:codex"]).toMatchObject({ status: "fail", detail: expect.stringContaining("codex --trust") });
    expect(byId["trust:claude-code"]).toBeUndefined();
    rmSync(path.join(repo, ".codex"), { recursive: true });
    rmSync(path.join(home, ".codex"), { recursive: true });
  });

  it("reports the hook runs recorded here for the project", async () => {
    const health = new Health(path.join(home, ".local", "state", "meshpoint"));
    health.record("github.com--acme--web", "start", true, 300, now - 60_000);
    health.record("github.com--acme--web", "reply", true, 100, now - 30_000);
    health.record("github.com--acme--web", "reply", false, 1100, now - 1_000);
    const report = await runDoctor({ env, home, cwd: repo, fetch: fakeFetch(), now });
    const hooks = report.checks.find((c) => c.id === "hooks");
    expect(hooks).toEqual({ id: "hooks", status: "info", detail: "3 runs in the last 24 h (start 1, reply 2), 1 failed open, 500 ms per run" });
    expect(hooksCheck([])).toMatchObject({ status: "info", detail: "no hook runs recorded here in the last 24 h" });
    expect(hooksCheck([{ event: "edit", fired: 4, failed: 0, ms: 400 }])).toMatchObject({ status: "ok", detail: "4 runs in the last 24 h (edit 4), all reached the platform, 100 ms per run" });
  });

  it("treats a project without captures as information, not failure", async () => {
    const never = await runDoctor({ env, home, cwd: repo, fetch: fakeFetch({ capture: null }), now });
    expect(never.checks.find((c) => c.id === "capture")).toMatchObject({ status: "info", detail: expect.stringMatching(/no capture yet/) });
    expect(never.checks.filter((c) => c.status === "fail")).toEqual([]);
    const missing = await runDoctor({ env, home, cwd: repo, fetch: fakeFetch({ projectStatus: 404 }), now });
    expect(missing.checks.find((c) => c.id === "capture")).toMatchObject({ status: "info" });
    expect(renderDoctor(missing)).toMatch(/^· capture/m);
  });

  it("reports a rejected token", async () => {
    const report = await runDoctor({ env, home, cwd: repo, fetch: fakeFetch({ me: 401 }), now });
    expect(report.checks.find((c) => c.id === "token")).toMatchObject({ status: "fail", detail: expect.stringMatching(/run meshpoint login/) });
    expect(report.checks.find((c) => c.id === "capture")).toBeUndefined();
  });

  it("formats ages", () => {
    expect(agoText(now - 5000, now)).toBe("5s ago");
    expect(agoText(now - 3 * 3_600_000, now)).toBe("3 h ago");
    expect(agoText(now - 5 * 86_400_000, now)).toBe("5 d ago");
  });
});

describe("doctor --hooks", () => {
  const hooksDir = path.join(home, "hooks");
  mkdirSync(hooksDir, { recursive: true });
  const claude = path.join(hooksDir, "settings.json");
  writeFileSync(claude, JSON.stringify({ hooks: { SessionStart: [{ matcher: "startup", hooks: [{ type: "command", command: "echo nope" }, { type: "command", command: "meshpoint tap claude-code" }] }], Stop: [] } }));
  const cursor = path.join(hooksDir, "cursor.json");
  writeFileSync(cursor, JSON.stringify({ version: 1, hooks: { sessionStart: [{ command: "meshpoint tap cursor", timeout: 30 }] } }));
  const anti = path.join(hooksDir, "anti.json");
  writeFileSync(anti, JSON.stringify({ meshpoint: { enabled: true, SessionStart: [{ type: "command", command: "meshpoint tap antigravity SessionStart" }] } }));
  const bare = path.join(hooksDir, "bare.json");
  writeFileSync(bare, JSON.stringify({ hooks: { Stop: [{ hooks: [{ type: "command", command: "meshpoint tap claude-code" }] }] } }));

  it("finds the session-start command in each harness's hooks file", () => {
    expect(sessionStartCommand("claude-code", claude)).toBe("meshpoint tap claude-code");
    expect(sessionStartCommand("cursor", cursor)).toBe("meshpoint tap cursor");
    expect(sessionStartCommand("antigravity", anti)).toBe("meshpoint tap antigravity SessionStart");
    expect(sessionStartCommand("claude-code", bare)).toBeNull();
    expect(sessionStartCommand("codex", path.join(hooksDir, "missing.json"))).toBeNull();
  });

  it("builds the payload the harness sends and checks the answer against its protocol", () => {
    expect(JSON.parse(sessionStartPayload("codex", "/r", "s1"))).toEqual({ hook_event_name: "SessionStart", session_id: "s1", cwd: "/r", source: "startup" });
    expect(JSON.parse(sessionStartPayload("cursor", "/r", "s1"))).toMatchObject({ hook_event_name: "sessionStart", workspace_roots: ["/r"] });
    expect(JSON.parse(sessionStartPayload("antigravity", "/r", "s1"))).toEqual({ conversationId: "s1", workspacePaths: ["/r"] });
    expect(contextOf("claude-code", {})).toBe("");
    expect(contextOf("claude-code", { hookSpecificOutput: { hookEventName: "SessionStart", additionalContext: "ctx" } })).toBe("ctx");
    expect(contextOf("claude-code", { additional_context: "ctx" })).toBeNull();
    expect(contextOf("cursor", { additional_context: "ctx" })).toBe("ctx");
    expect(contextOf("antigravity", { injectSteps: [{ systemMessage: { systemMessage: "ctx" } }] })).toBe("ctx");
    expect(contextOf("antigravity", [])).toBeNull();
  });

  it("reports exit, JSON and shape of the replayed answer", async () => {
    const seen: Array<{ command: string; stdin: string; cwd: string }> = [];
    const runner =
      (code: number | null, stdout: string, stderr = ""): Runner =>
      async (command, stdin, cwd) => {
        seen.push({ command, stdin, cwd });
        return { code, stdout, stderr, ms: 42 };
      };
    const ok = await replaySessionStart({ harness: "claude-code", hookPath: claude }, repo, runner(0, JSON.stringify({ hookSpecificOutput: { hookEventName: "SessionStart", additionalContext: "Team knowledge\nBudget: 4 items, ~900 tokens.\n- x" } })), now);
    expect(ok).toEqual({ id: "replay:claude-code", status: "ok", detail: `meshpoint tap claude-code from ${claude}: exit 0 in 42 ms, context of 48 chars, 4 items` });
    expect(seen[0]).toMatchObject({ command: "meshpoint tap claude-code", cwd: repo });
    expect(JSON.parse(seen[0]!.stdin)).toMatchObject({ hook_event_name: "SessionStart", session_id: `doctor-${now}`, cwd: repo });
    expect(await replaySessionStart({ harness: "cursor", hookPath: cursor }, repo, runner(0, "{}"), now)).toMatchObject({ status: "ok", detail: expect.stringContaining("empty answer {}") });
    expect(await replaySessionStart({ harness: "cursor", hookPath: cursor }, repo, runner(127, "", "sh: meshpoint: not found"), now)).toMatchObject({ status: "fail", detail: expect.stringContaining("command not found") });
    expect(await replaySessionStart({ harness: "cursor", hookPath: cursor }, repo, runner(1, "", "boom\nmore"), now)).toMatchObject({ status: "fail", detail: expect.stringMatching(/exit 1, stderr: boom$/) });
    expect(await replaySessionStart({ harness: "cursor", hookPath: cursor }, repo, runner(0, "not json"), now)).toMatchObject({ status: "fail", detail: expect.stringContaining("not JSON") });
    expect(await replaySessionStart({ harness: "cursor", hookPath: cursor }, repo, runner(0, '{"hookSpecificOutput":{}}'), now)).toMatchObject({ status: "fail", detail: expect.stringContaining("wrong shape for cursor") });
    expect(await replaySessionStart({ harness: "claude-code", hookPath: bare }, repo, runner(0, "{}"), now)).toMatchObject({ status: "info", detail: `no meshpoint SessionStart hook in ${bare}` });
    expect(await replaySessionStart({ harness: "opencode", hookPath: "/x/plugin.js" }, repo, runner(0, "{}"), now)).toMatchObject({ status: "info", detail: expect.stringContaining("no hook command to replay") });
  });

  it("replays through every connected harness when asked", async () => {
    saveConfig({ baseUrl: "https://api.test", token: "tok" }, env, home);
    mkdirSync(path.join(home, ".claude"), { recursive: true });
    writeFileSync(path.join(home, ".claude", "settings.json"), JSON.stringify({ hooks: { SessionStart: [{ hooks: [{ type: "command", command: "meshpoint tap claude-code" }] }] } }));
    const run: Runner = async () => ({ code: 0, stdout: "{}", stderr: "", ms: 5 });
    const report = await runDoctor({ env, home, cwd: repo, fetch: fakeFetch(), now, hooks: true, run });
    const replay = report.checks.filter((c) => c.id.startsWith("replay:"));
    expect(replay).toEqual([{ id: "replay:claude-code", status: "ok", detail: `meshpoint tap claude-code from ${path.join(home, ".claude", "settings.json")}: exit 0 in 5 ms, empty answer {} (no items to recall for this branch)` }]);
    const plain = await runDoctor({ env, home, cwd: repo, fetch: fakeFetch(), now, run });
    expect(plain.checks.some((c) => c.id.startsWith("replay"))).toBe(false);
  });
});
