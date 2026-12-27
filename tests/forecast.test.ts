import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { Change } from "@meshpoint/sdk";
import { conflictHunks, FORECAST_FETCH_MS, FORECAST_FETCH_SETTLE_MS, forecastNote, MergeForecast } from "../src/forecast.js";
import { changeLine } from "../src/changes.js";
import { renderEditNotice } from "../src/context.js";

const NOW = 1_766_000_000_000;

function git(root: string, ...args: string[]): string {
  return execFileSync("git", args, { cwd: root, stdio: ["ignore", "pipe", "ignore"], env: { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@example.test", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@example.test" } })
    .toString()
    .trim();
}

const LINES = Array.from({ length: 20 }, (_, i) => `line ${i + 1}`);

// A repo on master with src/a.ts, a feat branch that rewrites line 10 and commits, master checked
// out again. Returns the feat commit.
function repo(root: string): string {
  git(root, "init", "-q", "-b", "master");
  writeFileSync(path.join(root, "src.ts"), LINES.join("\n") + "\n");
  writeFileSync(path.join(root, "other.ts"), "export const other = 1;\n");
  git(root, "add", "src.ts", "other.ts");
  git(root, "commit", "-q", "-m", "base");
  git(root, "checkout", "-q", "-b", "feat");
  writeFileSync(path.join(root, "src.ts"), LINES.map((l, i) => (i === 9 ? "line 10 by bob" : l)).join("\n") + "\n");
  git(root, "commit", "-q", "-am", "bob edits line 10");
  const sha = git(root, "rev-parse", "HEAD");
  git(root, "checkout", "-q", "master");
  return sha;
}

function uncommitted(sha: string): Change {
  const { commit: _commit, ...rest } = change(sha);
  return rest;
}

function change(sha: string, over: Partial<Change> = {}): Change {
  return { agent: "codex", user: "bob", branch: "feat", path: "src.ts", symbols: [], at: NOW - 60_000, commit: { sha, subject: "bob edits line 10" }, ...over };
}

describe("merge forecast", () => {
  let dir: string;
  let root: string;
  let state: string;
  beforeEach(() => {
    dir = mkdtempSync(path.join(tmpdir(), "mp-forecast-"));
    root = path.join(dir, "repo");
    state = path.join(dir, "state");
    execFileSync("mkdir", ["-p", root]);
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it("forecasts a conflict from the working tree, names the hunk, and leaves the user's index alone", () => {
    const sha = repo(root);
    // No git identity on this machine, as on a CI runner: the snapshot commit carries its own.
    git(root, "config", "user.name", "");
    git(root, "config", "user.email", "");
    // An uncommitted edit of the same line, plus a staged edit elsewhere the snapshot must not disturb.
    writeFileSync(path.join(root, "src.ts"), LINES.map((l, i) => (i === 9 ? "line 10 by alice" : l)).join("\n") + "\n");
    writeFileSync(path.join(root, "other.ts"), "export const other = 2;\n");
    git(root, "add", "other.ts");
    // A tracked file that an ignore rule matches (a global ignore in practice) still enters the snapshot.
    writeFileSync(path.join(root, ".git", "info", "exclude"), "other.ts\n");
    const f = new MergeForecast(root, state, { now: () => NOW });
    const out = f.forFile("src.ts", [change(sha)], "master");
    expect(out.get(sha)).toEqual({ state: "conflict", hunks: ["10-14"] });
    expect(git(root, "diff", "--cached", "--name-only")).toBe("other.ts");
    expect(git(root, "status", "--porcelain")).toContain(" M src.ts");
    // The cache answers the repeat without another merge.
    const keys = Object.keys(JSON.parse(readFileSync(path.join(state, "forecast", root.replace(/[^A-Za-z0-9._-]/g, "_"), "cache.json"), "utf8")));
    expect(keys).toHaveLength(1);
    expect(keys[0]).toMatch(new RegExp(`^[0-9a-f]{40} ${sha} src\\.ts$`));
    expect(f.forFile("src.ts", [change(sha)], "master").get(sha)).toEqual({ state: "conflict", hunks: ["10-14"] });
  });

  it("says clean when the edits do not overlap and merged when the commit is already in", () => {
    const sha = repo(root);
    writeFileSync(path.join(root, "src.ts"), LINES.map((l, i) => (i === 0 ? "line 1 by alice" : l)).join("\n") + "\n");
    const f = new MergeForecast(root, state, { now: () => NOW });
    expect(f.forFile("src.ts", [change(sha)], "master").get(sha)).toEqual({ state: "clean" });
    git(root, "checkout", "-q", "--", "src.ts");
    git(root, "merge", "-q", "feat");
    expect(f.forFile("src.ts", [change(sha)], "master").get(sha)).toEqual({ state: "merged" });
  });

  it("fetches a missing commit once per ten minutes, detached, and calls it unpushed after the fetch settles", () => {
    repo(root);
    const sha = "b".repeat(40);
    const fetched: string[] = [];
    let clock = NOW;
    const f = new MergeForecast(root, state, { now: () => clock, fetch: (_root, branch) => fetched.push(branch) });
    expect(f.forFile("src.ts", [change(sha)], "master").get(sha)).toEqual({ state: "pending" });
    expect(fetched).toEqual(["feat"]);
    clock += FORECAST_FETCH_SETTLE_MS - 1;
    expect(f.forFile("src.ts", [change(sha)], "master").get(sha)).toEqual({ state: "pending" });
    clock += 2;
    expect(f.forFile("src.ts", [change(sha)], "master").get(sha)).toEqual({ state: "unpushed" });
    expect(fetched).toEqual(["feat"]);
    clock += FORECAST_FETCH_MS;
    expect(f.forFile("src.ts", [change(sha)], "master").get(sha)).toEqual({ state: "pending" });
    expect(fetched).toEqual(["feat", "feat"]);
  });

  it("skips the own branch and uncommitted changes, keeps the newest change per branch, caps at three branches", () => {
    const sha = repo(root);
    const f = new MergeForecast(root, state, { now: () => NOW, fetch: () => undefined });
    const changes = [
      change(sha, { branch: "master" }),
      uncommitted(sha),
      change(sha, { at: NOW - 30_000 }),
      change("c".repeat(40), { branch: "feat", at: NOW - 600_000 }),
      change("d".repeat(40), { branch: "b2" }),
      change("e".repeat(40), { branch: "b3" }),
      change("f".repeat(40), { branch: "b4" }),
    ];
    const out = f.forFile("src.ts", changes, "master");
    expect([...out.keys()]).toEqual([sha, "d".repeat(40), "e".repeat(40)]);
    expect(out.get(sha)).toEqual({ state: "clean" });
  });

  it("finds hunks between conflict markers", () => {
    expect(conflictHunks("a\n<<<<<<< ours\nb\n=======\nc\n>>>>>>> theirs\nd\n<<<<<<< ours\n=======\nx\n>>>>>>> theirs\n")).toEqual(["2-6", "8-11"]);
    expect(conflictHunks("no markers")).toEqual([]);
  });

  it("writes the forecast into the change line and the edit notice", () => {
    const base = { agent: "codex", user: "bob", branch: "feat", path: "src.ts", symbols: ["parse"], at: NOW - 60_000, commit: { sha: "a".repeat(40), subject: "bob edits" } };
    expect(changeLine(base, NOW, { state: "conflict", hunks: ["10-14"] })).toBe(
      '- bob\'s codex changed `parse` in this file 1m ago on feat (committed: "bob edits"; merge-tree says conflict with your branch at lines 10-14 of the merged file); read the current shape before relying on what you remember of it.',
    );
    expect(changeLine(base, NOW, { state: "clean" })).toContain("; merges cleanly with your branch)");
    expect(changeLine(base, NOW, { state: "unpushed" })).toContain('(committed: "bob edits"; not pushed yet; no forecast)');
    expect(changeLine(base, NOW, { state: "pending" })).toBe(changeLine(base, NOW));
    expect(forecastNote({ state: "merged" })).toBe("");
    const notice = renderEditNotice("src.ts", [], [], NOW, [], new Map(), null, [base], new Map([["a".repeat(40), { state: "conflict", hunks: ["10-14"] }]]));
    expect(notice).toContain("merge-tree says conflict with your branch at lines 10-14");
  });
});
