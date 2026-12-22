// `meshpoint doctor`: is this machine ready for the mesh, and is this repo on it? Each check is
// ok, fail or info; the command exits 1 only on a fail. Agents run this after connecting.
import { accessSync, constants, existsSync, mkdirSync, readdirSync } from "node:fs";
import { homedir } from "node:os";
import { configPath, loadConfig, PROJECT_SETTINGS_FILE, repoContext, resolveVerbosity, spoolDir, stateDir, type Config, type Environment } from "./config.js";
import { Health, type EventHealth } from "./health.js";
import { api, ApiError, freshConfig } from "./control.js";
import { detectHarnesses, type Harness, type HarnessStatus } from "./detect.js";
import { trustChecks } from "./trust.js";
import { relayState, renderRelayStatus, serviceFile } from "./relay.js";
import { replaySessionStart, type Runner } from "./replay.js";

export type CheckStatus = "ok" | "fail" | "info";

export interface Check {
  id: string;
  status: CheckStatus;
  detail: string;
}

export interface DoctorReport {
  ok: boolean;
  checks: Check[];
}

export interface DoctorOptions {
  env?: Environment;
  home?: string;
  cwd?: string;
  fetch?: typeof fetch;
  now?: number;
  // --hooks: replay one SessionStart through each connected harness's installed hook.
  hooks?: boolean;
  run?: Runner;
}

interface Me {
  user: { id: string; email: string; name: string | null };
  org: { id: string; name: string; role: string } | null;
}

interface ProjectSummary {
  last_capture_at: number | null;
  items: number;
}

export function agoText(at: number, now: number): string {
  const s = Math.max(0, Math.round((now - at) / 1000));
  if (s < 60) return `${s}s ago`;
  const m = Math.round(s / 60);
  if (m < 60) return `${m} min ago`;
  const h = Math.round(m / 60);
  if (h < 48) return `${h} h ago`;
  return `${Math.round(h / 24)} d ago`;
}

async function account(config: Config, fetchImpl: typeof fetch | undefined, env: Environment, home: string): Promise<{ me: Me; config: Config }> {
  const call = (c: Config) => api<Me>(c.baseUrl, "GET", "/v1/me", { token: c.token, fetch: fetchImpl });
  try {
    return { me: await call(config), config };
  } catch (err) {
    if (!(err instanceof ApiError) || err.status !== 401 || !config.refresh) throw err;
    const next = await freshConfig(config, { force: true, ...(fetchImpl ? { fetch: fetchImpl } : {}), env, home });
    return { me: await call(next), config: next };
  }
}

export async function runDoctor(opts: DoctorOptions = {}): Promise<DoctorReport> {
  const env = opts.env ?? process.env;
  const home = opts.home ?? homedir();
  const cwd = opts.cwd ?? process.cwd();
  const now = opts.now ?? Date.now();
  const checks: Check[] = [];

  let config = loadConfig(env, home);
  if (config) checks.push({ id: "config", status: "ok", detail: `${configPath(env, home)} (${config.baseUrl})` });
  else checks.push({ id: "config", status: "fail", detail: `no login at ${configPath(env, home)}; run meshpoint login` });

  if (config) {
    try {
      const got = await account(config, opts.fetch, env, home);
      config = got.config;
      checks.push({ id: "token", status: "ok", detail: `${got.me.user.email}, org ${got.me.org?.name ?? "none"}${got.me.org ? ` (${got.me.org.role})` : ""}` });
    } catch (err) {
      checks.push({ id: "token", status: "fail", detail: `token rejected: ${err instanceof Error ? err.message : String(err)}; run meshpoint login` });
      config = null;
    }
  }

  const repo = repoContext(cwd);
  if (repo) checks.push({ id: "repo", status: "ok", detail: `${repo.project} on ${repo.branch}` });
  else checks.push({ id: "repo", status: "fail", detail: `${cwd} is not inside a git repo with an origin remote` });
  const verbosity = resolveVerbosity(repo?.root ?? null, config);
  checks.push({ id: "verbosity", status: "ok", detail: `${verbosity.value} (${verbosity.source === "project" ? PROJECT_SETTINGS_FILE : verbosity.source === "user" ? configPath(env, home) : "default"}); nudges ride on the next prompt, never a blocked Stop` });

  const userScope = detectHarnesses({ env, home });
  const projectScope = repo ? detectHarnesses({ env, home, projectDir: repo.root }) : [];
  const present = userScope.filter((h) => h.detected);
  if (present.length === 0) checks.push({ id: "harness", status: "fail", detail: "no coding harness found on this machine" });
  const connected: HarnessStatus[] = [];
  const inRepo: Harness[] = [];
  for (const h of present) {
    const inProject = projectScope.find((p) => p.harness === h.harness);
    const where = h.connected ? "user scope" : inProject?.connected ? `this repo (${inProject.hookPath})` : null;
    checks.push(where ? { id: `harness:${h.harness}`, status: "ok", detail: `connected in ${where}` } : { id: `harness:${h.harness}`, status: "fail", detail: `found but not connected; run ${h.command}` });
    if (where) connected.push(h.connected ? h : (inProject as HarnessStatus));
    if (!h.connected && inProject?.connected) inRepo.push(h.harness);
  }
  // Hooks installed in the repository run only once the harness trusts the folder.
  if (repo) checks.push(...trustChecks(inRepo, { root: repo.root, home, env }));
  if (opts.hooks && repo && config) {
    for (const h of connected) checks.push(await replaySessionStart(h, repo.root, opts.run, now));
  } else if (opts.hooks) {
    checks.push({ id: "replay", status: "info", detail: "hook replay needs a login and a repo" });
  }

  if (config && repo) {
    try {
      const summary = await api<ProjectSummary>(config.baseUrl, "GET", `/v1/project?project=${encodeURIComponent(repo.project)}`, { token: config.token, fetch: opts.fetch });
      if (summary.last_capture_at) checks.push({ id: "capture", status: "ok", detail: `last capture ${agoText(summary.last_capture_at, now)}, ${summary.items} items` });
      else checks.push({ id: "capture", status: "info", detail: "no capture yet for this project; start a session in a connected harness" });
    } catch (err) {
      if (err instanceof ApiError && err.status === 404) checks.push({ id: "capture", status: "info", detail: "project not on the platform yet; the first session creates it" });
      else checks.push({ id: "capture", status: "fail", detail: `could not read the project: ${err instanceof Error ? err.message : String(err)}` });
    }
  }

  if (repo) {
    const runs = new Health(stateDir(env, home)).recent(repo.project, now);
    checks.push(hooksCheck(runs));
  }

  checks.push(relayCheck(stateDir(env, home), serviceFile(process.platform, home), now));

  const spool = spoolDir(env, home);
  try {
    mkdirSync(spool, { recursive: true, mode: 0o700 });
    accessSync(spool, constants.W_OK);
    const pending = readdirSync(spool).filter((f) => f.endsWith(".jsonl")).length;
    checks.push({ id: "spool", status: "ok", detail: `${spool} writable, ${pending} pending file${pending === 1 ? "" : "s"}` });
  } catch (err) {
    checks.push({ id: "spool", status: "fail", detail: `${spool} not writable: ${err instanceof Error ? err.message : String(err)}` });
  }

  return { ok: checks.every((c) => c.status !== "fail"), checks };
}

// The relay is optional: absent is information, installed as a service but not running is a failure.
export function relayCheck(state: string, service: string, now: number, isAlive?: (pid: number) => boolean): Check {
  const r = relayState(state, now, isAlive);
  const installed = existsSync(service);
  if (r.state === "running") return { id: "relay", status: "ok", detail: renderRelayStatus(r, now) };
  if (installed) return { id: "relay", status: "fail", detail: `${renderRelayStatus(r, now)}; the service file ${service} is in place, so check the service's log` };
  return { id: "relay", status: "info", detail: renderRelayStatus(r, now) };
}

// "41 runs in the last 24 h, all reached the platform, 180 ms per run": every hook of this
// machine on this project, whichever harness ran it. Runs that failed open are information, not a
// failure: the harness kept working.
export function hooksCheck(runs: EventHealth[]): Check {
  const fired = runs.reduce((n, r) => n + r.fired, 0);
  if (fired === 0) return { id: "hooks", status: "info", detail: "no hook runs recorded here in the last 24 h" };
  const failed = runs.reduce((n, r) => n + r.failed, 0);
  const ms = Math.round(runs.reduce((n, r) => n + r.ms, 0) / fired);
  const events = runs.map((r) => `${r.event} ${r.fired}`).join(", ");
  const reach = failed === 0 ? "all reached the platform" : `${failed} failed open`;
  return { id: "hooks", status: failed === 0 ? "ok" : "info", detail: `${fired} run${fired === 1 ? "" : "s"} in the last 24 h (${events}), ${reach}, ${ms} ms per run` };
}

export function renderDoctor(report: DoctorReport): string {
  const mark: Record<CheckStatus, string> = { ok: "✓", fail: "✗", info: "·" };
  const lines = report.checks.map((c) => `${mark[c.status]} ${c.id.padEnd(20)} ${c.detail}`);
  lines.push(report.ok ? "ready" : "not ready: fix the ✗ lines above");
  return lines.join("\n");
}
