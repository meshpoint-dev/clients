// Merge forecast at the edit: whether a teammate's committed change to the file being edited would
// conflict with this checkout's own work. Computed locally with `git merge-tree` (git 2.38+) against
// the commit the change notice names, with the working tree snapshotted on a temporary index so
// uncommitted edits count. A commit not yet local is fetched detached and throttled; the hook never
// waits for the network, so the forecast shows on the next edit of the file.
import { execFileSync, spawn } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import type { Change } from "@meshpoint/sdk";

export const FORECAST_FETCH_MS = 10 * 60_000;
// A fetch younger than this may still be running: the commit's absence says nothing yet.
export const FORECAST_FETCH_SETTLE_MS = 60_000;
export const FORECAST_MAX_BRANCHES = 3;
const CACHE_MAX = 50;
const SNAPSHOT_IDENTITY = { GIT_AUTHOR_NAME: "meshpoint", GIT_AUTHOR_EMAIL: "meshpoint@localhost", GIT_COMMITTER_NAME: "meshpoint", GIT_COMMITTER_EMAIL: "meshpoint@localhost" };

export type Forecast =
  // The teammate's commit merges into this checkout without touching the file in conflict.
  | { state: "clean" }
  // Conflict markers would land in the file at these line ranges of the merged result.
  | { state: "conflict"; hunks: string[] }
  // The commit is not local and the fetch did not bring it: not pushed yet.
  | { state: "unpushed" }
  // A fetch was just started; nothing to say until it lands.
  | { state: "pending" }
  // Already part of this checkout's history.
  | { state: "merged" };

export interface GitResult {
  status: number;
  stdout: string;
}

export type GitRunner = (args: string[], env?: NodeJS.ProcessEnv) => GitResult | null;

export function gitResultRunner(root: string): GitRunner {
  return (args, env) => {
    try {
      const stdout = execFileSync("git", args, { cwd: root, stdio: ["ignore", "pipe", "ignore"], timeout: 2000, maxBuffer: 16 * 1024 * 1024, env: { ...process.env, ...env } }).toString();
      return { status: 0, stdout };
    } catch (err) {
      const e = err as { status?: number | null; stdout?: Buffer | string };
      if (typeof e.status !== "number") return null;
      return { status: e.status, stdout: e.stdout ? e.stdout.toString() : "" };
    }
  };
}

// `git fetch` for one branch, detached so the hook returns at once.
export function spawnFetch(root: string, branch: string): void {
  try {
    const child = spawn("git", ["fetch", "--quiet", "--no-tags", "origin", branch], { cwd: root, detached: true, stdio: "ignore" });
    child.on("error", () => undefined);
    child.unref();
  } catch {
    // No git on the path: the forecast stays absent.
  }
}

// Line ranges of the conflict markers in a merged file, as "12-30".
export function conflictHunks(merged: string): string[] {
  const hunks: string[] = [];
  let start: number | null = null;
  merged.split("\n").forEach((line, i) => {
    if (line.startsWith("<<<<<<<")) start = i + 1;
    else if (line.startsWith(">>>>>>>") && start !== null) {
      hunks.push(`${start}-${i + 1}`);
      start = null;
    }
  });
  return hunks;
}

// The change line's tail, after the existing notes.
export function forecastNote(f: Forecast | undefined): string {
  if (!f) return "";
  switch (f.state) {
    case "conflict":
      return `; merge-tree says conflict with your branch at lines ${f.hunks.join(", ")} of the merged file`;
    case "clean":
      return "; merges cleanly with your branch";
    case "unpushed":
      return "; not pushed yet; no forecast";
    default:
      return "";
  }
}

export interface ForecastDeps {
  git?: GitRunner;
  fetch?: (root: string, branch: string) => void;
  now?: () => number;
}

interface FetchRecord {
  at: number;
}

export class MergeForecast {
  private readonly git: GitRunner;
  private readonly fetch: (root: string, branch: string) => void;
  private readonly now: () => number;

  constructor(
    private readonly root: string,
    private readonly stateDir: string,
    deps: ForecastDeps = {},
  ) {
    this.git = deps.git ?? gitResultRunner(root);
    this.fetch = deps.fetch ?? spawnFetch;
    this.now = deps.now ?? Date.now;
  }

  // One forecast per committed change of another branch, keyed by the commit, newest change per
  // branch, at most FORECAST_MAX_BRANCHES branches. Changes without a commit have nothing to compare.
  forFile(rel: string, changes: readonly Change[], ownBranch: string): Map<string, Forecast> {
    const out = new Map<string, Forecast>();
    const seen = new Set<string>();
    const sorted = [...changes].filter((c) => c.commit && c.branch !== ownBranch).sort((a, b) => b.at - a.at);
    let ours: string | null | undefined;
    for (const c of sorted) {
      if (seen.has(c.branch)) continue;
      if (seen.size >= FORECAST_MAX_BRANCHES) break;
      seen.add(c.branch);
      const sha = c.commit!.sha;
      if (!this.isLocal(sha)) {
        out.set(sha, this.fetchState(c.branch));
        continue;
      }
      if (ours === undefined) ours = this.snapshot(rel);
      if (!ours) break;
      out.set(sha, this.compare(ours, sha, rel));
    }
    return out;
  }

  private isLocal(sha: string): boolean {
    return this.git(["cat-file", "-e", `${sha}^{commit}`])?.status === 0;
  }

  // Start or wait on a fetch of the branch; say "unpushed" once a fetch had time to land.
  private fetchState(branch: string): Forecast {
    const file = path.join(this.dir(), `fetch-${safe(branch)}.json`);
    const record = readJson<FetchRecord>(file);
    const now = this.now();
    if (!record || now - record.at > FORECAST_FETCH_MS) {
      mkdirSync(this.dir(), { recursive: true });
      writeFileSync(file, JSON.stringify({ at: now }));
      this.fetch(this.root, branch);
      return { state: "pending" };
    }
    return now - record.at < FORECAST_FETCH_SETTLE_MS ? { state: "pending" } : { state: "unpushed" };
  }

  // A commit of HEAD plus the working tree's tracked changes, built on a temporary index so the
  // user's own index is untouched. Null when the checkout has no HEAD or git refuses.
  private snapshot(rel: string): string | null {
    mkdirSync(this.dir(), { recursive: true });
    const index = path.join(this.dir(), `index-${process.pid}`);
    const env = { GIT_INDEX_FILE: index };
    try {
      if (this.git(["read-tree", "HEAD"], env)?.status !== 0) return null;
      const changed = (this.git(["diff", "--name-only", "HEAD"])?.stdout ?? "")
        .split("\n")
        .map((s) => s.trim())
        .filter(Boolean);
      const files = [...new Set([...changed, rel])].filter((f) => existsSync(path.join(this.root, f)));
      const removed = changed.filter((f) => !existsSync(path.join(this.root, f)));
      // Tracked files may still match an ignore rule (a global one, say); --force takes them anyway.
      if (files.length > 0 && this.git(["add", "--force", "--", ...files], env)?.status !== 0) return null;
      if (removed.length > 0 && this.git(["rm", "--cached", "--quiet", "--", ...removed], env)?.status !== 0) return null;
      const tree = this.git(["write-tree"], env)?.stdout.trim();
      if (!tree) return null;
      // A dangling commit for the comparison only; its own identity, so a machine without one configured still forecasts.
      const commit = this.git(["commit-tree", tree, "-p", "HEAD", "-m", "meshpoint merge forecast"], SNAPSHOT_IDENTITY)?.stdout.trim();
      return commit || null;
    } finally {
      rmSync(index, { force: true });
    }
  }

  private compare(ours: string, theirs: string, rel: string): Forecast {
    if (this.git(["merge-base", "--is-ancestor", theirs, ours])?.status === 0) return { state: "merged" };
    const tree = this.git(["rev-parse", `${ours}^{tree}`])?.stdout.trim() ?? ours;
    const cached = this.cache().get(`${tree} ${theirs} ${rel}`);
    if (cached) return cached;
    const result = this.git(["merge-tree", "--write-tree", "--name-only", "--no-messages", ours, theirs]);
    if (!result || (result.status !== 0 && result.status !== 1)) return { state: "pending" };
    const [merged, ...conflicted] = result.stdout.split("\n").map((s) => s.trim());
    let forecast: Forecast = { state: "clean" };
    if (result.status === 1 && conflicted.includes(rel) && merged) {
      const file = this.git(["show", `${merged}:${rel}`])?.stdout ?? "";
      const hunks = conflictHunks(file);
      forecast = { state: "conflict", hunks: hunks.length > 0 ? hunks : ["unknown"] };
    }
    this.remember(`${tree} ${theirs} ${rel}`, forecast);
    return forecast;
  }

  private cacheFile(): string {
    return path.join(this.dir(), "cache.json");
  }

  private cache(): Map<string, Forecast> {
    return new Map(Object.entries(readJson<Record<string, Forecast>>(this.cacheFile()) ?? {}));
  }

  private remember(key: string, f: Forecast): void {
    const entries = [...this.cache().entries(), [key, f] as const].slice(-CACHE_MAX);
    mkdirSync(this.dir(), { recursive: true });
    writeFileSync(this.cacheFile(), JSON.stringify(Object.fromEntries(entries)));
  }

  private dir(): string {
    return path.join(this.stateDir, "forecast", safe(this.root));
  }
}

function readJson<T>(file: string): T | null {
  try {
    return JSON.parse(readFileSync(file, "utf8")) as T;
  } catch {
    return null;
  }
}

function safe(name: string): string {
  return name.replace(/[^A-Za-z0-9._-]/g, "_");
}
