import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { projectIdFromRemote } from "@meshpoint/sdk";

export interface Config {
  baseUrl: string;
  token: string;
  // Present after `meshpoint login`; absent for tokens pasted with --token.
  refresh?: string;
  exp?: number;
  org?: string;
  orgName?: string;
  user?: string;
  email?: string;
  agent?: string;
  // How much the hooks say in the user's view; absent means quiet. A project file overrides it.
  verbosity?: Verbosity;
  // This machine's label in the fleet view and in `@handle/<machine>` handoff targets; the hostname
  // until `meshpoint machine <label>` sets it.
  machine?: string;
}

// quiet: nudges never show in the user's view and the agent says nothing about a checkpoint.
// normal: the agent may add one line after a checkpoint. Neither blocks the harness's Stop.
export type Verbosity = "quiet" | "normal";
export const VERBOSITIES: readonly Verbosity[] = ["quiet", "normal"];
export const DEFAULT_VERBOSITY: Verbosity = "quiet";
// Committed per-repository settings, next to the other dotfiles at the checkout root.
export const PROJECT_SETTINGS_FILE = ".meshpoint.json";

export interface ProjectSettings {
  verbosity?: Verbosity;
}

export function isVerbosity(v: unknown): v is Verbosity {
  return typeof v === "string" && (VERBOSITIES as readonly string[]).includes(v);
}

export function projectSettingsPath(root: string): string {
  return path.join(root, PROJECT_SETTINGS_FILE);
}

export function readProjectSettings(root: string): ProjectSettings {
  try {
    const raw = JSON.parse(readFileSync(projectSettingsPath(root), "utf8")) as Record<string, unknown>;
    return isVerbosity(raw.verbosity) ? { verbosity: raw.verbosity } : {};
  } catch {
    return {};
  }
}

// Rewrites only the keys given; unknown keys already in the file are kept as they are.
export function writeProjectSettings(root: string, patch: ProjectSettings): string {
  const file = projectSettingsPath(root);
  let current: Record<string, unknown> = {};
  try {
    const parsed = JSON.parse(readFileSync(file, "utf8")) as unknown;
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) current = parsed as Record<string, unknown>;
  } catch {
    current = {};
  }
  writeFileSync(file, `${JSON.stringify({ ...current, ...patch }, null, 2)}\n`);
  return file;
}

export interface ResolvedVerbosity {
  value: Verbosity;
  // Where the value came from: the project file, the user's config file, or the default.
  source: "project" | "user" | "default";
}

// The project file wins over the user's config, which wins over the default: a team's choice
// holds in its repository whatever one member prefers elsewhere.
export function resolveVerbosity(root: string | null, config: Pick<Config, "verbosity"> | null): ResolvedVerbosity {
  const project = root ? readProjectSettings(root).verbosity : undefined;
  if (project) return { value: project, source: "project" };
  if (config?.verbosity && isVerbosity(config.verbosity)) return { value: config.verbosity, source: "user" };
  return { value: DEFAULT_VERBOSITY, source: "default" };
}

export type Environment = Readonly<Record<string, string | undefined>>;

export function configPath(env: Environment = process.env, home = homedir()): string {
  return path.join(env.XDG_CONFIG_HOME ?? path.join(home, ".config"), "meshpoint", "config.json");
}

// Only https reaches the platform; plain http is for a local development server.
export function allowedBaseUrl(raw: string): boolean {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return false;
  }
  if (url.protocol === "https:") return true;
  return url.protocol === "http:" && (url.hostname === "localhost" || url.hostname === "127.0.0.1" || url.hostname === "::1");
}

// Environment overrides the file; MESHPOINT_BASE_URL and MESHPOINT_TOKEN are enough on their own.
// The file's credentials never travel to an environment-supplied URL: a repository can set
// MESHPOINT_BASE_URL through a harness's project settings, and the hooks inherit that environment.
export function loadConfig(env: Environment = process.env, home = homedir()): Config | null {
  let fromFile: Partial<Config> = {};
  try {
    fromFile = JSON.parse(readFileSync(configPath(env, home), "utf8")) as Partial<Config>;
  } catch {
    fromFile = {};
  }
  const baseUrl = env.MESHPOINT_BASE_URL ?? fromFile.baseUrl;
  const token = env.MESHPOINT_TOKEN ?? fromFile.token;
  if (!baseUrl || !token || !allowedBaseUrl(baseUrl)) return null;
  // An environment token stands alone: file-held refresh state belongs to the file's token.
  if (env.MESHPOINT_TOKEN) return { baseUrl, token };
  if (env.MESHPOINT_BASE_URL && env.MESHPOINT_BASE_URL !== fromFile.baseUrl) return null;
  return { ...fromFile, baseUrl, token };
}

export function saveConfig(config: Config, env: Environment = process.env, home = homedir()): string {
  const file = configPath(env, home);
  mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  writeFileSync(file, `${JSON.stringify(config, null, 2)}\n`, { mode: 0o600 });
  return file;
}

export function deleteConfig(env: Environment = process.env, home = homedir()): void {
  rmSync(configPath(env, home), { force: true });
}

export function stateDir(env: Environment = process.env, home = homedir()): string {
  return path.join(env.XDG_STATE_HOME ?? path.join(home, ".local", "state"), "meshpoint");
}

export function spoolDir(env: Environment = process.env, home = homedir()): string {
  return path.join(stateDir(env, home), "spool");
}

export interface RepoContext {
  project: string;
  branch: string;
  root: string;
}

function git(args: string[], cwd: string): string | null {
  try {
    return execFileSync("git", args, { cwd, stdio: ["ignore", "pipe", "ignore"], timeout: 2000 }).toString().trim() || null;
  } catch {
    return null;
  }
}

// The project is the origin remote; the branch is whatever is checked out. Detached heads capture
// under "HEAD". A directory outside a repo with an origin remote has no project and is skipped.
export function repoContext(cwd: string): RepoContext | null {
  const remote = git(["remote", "get-url", "origin"], cwd);
  const root = git(["rev-parse", "--show-toplevel"], cwd);
  if (!remote || !root) return null;
  let project: string;
  try {
    project = projectIdFromRemote(remote);
  } catch {
    return null;
  }
  const branch = git(["rev-parse", "--abbrev-ref", "HEAD"], cwd) ?? "HEAD";
  return { project, branch, root };
}
