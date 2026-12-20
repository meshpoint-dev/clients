import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { Item } from "@meshpoint/sdk";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { gitRunner, renamedTo, sightings, verifyDetailed, verifyItems } from "../src/verify.js";

let root: string;
// Commits are dated explicitly: the first one predates every item, the second follows them.
let commitDate = "2025-12-31T00:00:00Z";
const git = (...args: string[]) => execFileSync("git", args, { cwd: root, stdio: ["ignore", "pipe", "ignore"], env: { ...process.env, GIT_AUTHOR_DATE: commitDate, GIT_COMMITTER_DATE: commitDate } }).toString().trim();

function item(id: string, over: Partial<Item>): Item {
  return { id, branch: "master", kind: "fact", title: id, body: "b", created_at: Date.parse("2026-01-01T00:00:00Z"), confirmations: 0, retracted: 0, provenance: "", refs: [], paths: [], commit_sha: "", state: "ok", verified_at: 0, stale_count: 0, key: "", superseded_by: "", confirmed_at: 0, ...over };
}

const FLUSH = "export const DEFAULT_FLUSH_MAX_TURNS = 200;\nexport function flushNow() {}\n";

beforeEach(() => {
  root = mkdtempSync(path.join(tmpdir(), "mp-verify-"));
  commitDate = "2025-12-31T00:00:00Z";
  git("init", "-q", "-b", "master");
  git("config", "user.email", "t@example.com");
  git("config", "user.name", "t");
  mkdirSync(path.join(root, "src"));
  writeFileSync(path.join(root, "src/a.ts"), "a\nb\nc\n");
  writeFileSync(path.join(root, "src/b.ts"), "b");
  writeFileSync(path.join(root, "src/client.ts"), FLUSH);
  git("add", ".");
  git("commit", "-q", "-m", "first");
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

describe("verifyItems", () => {
  it("judges by what the item quotes: a quote gone is stale, its line changed is suspect, other changes in the file are nothing", () => {
    const first = git("rev-parse", "HEAD");
    commitDate = "2026-01-02T00:00:00Z";
    // The default changes (line 1), a helper is added at the end, and src/b.ts changes.
    writeFileSync(path.join(root, "src/client.ts"), "export const DEFAULT_FLUSH_MAX_TURNS = 500;\nexport function flushNow() {}\nexport function later() {}\n");
    writeFileSync(path.join(root, "src/b.ts"), "b2");
    git("add", ".");
    git("commit", "-q", "-m", "second");
    const items = [
      // Quotes the constant whose line changed.
      item("value", { refs: ["src/client.ts"], commit_sha: first, anchors: [{ path: "src/client.ts", text: "DEFAULT_FLUSH_MAX_TURNS" }] }),
      // Quotes a function on an untouched line: the file changed, the item did not.
      item("untouched", { refs: ["src/client.ts"], commit_sha: first, anchors: [{ path: "src/client.ts", text: "flushNow" }] }),
      // Quotes something no longer there.
      item("gonequote", { refs: ["src/client.ts"], commit_sha: first, anchors: [{ path: "src/client.ts", text: "flushLater" }] }),
      // No quote to check and the file changed: verified, since nothing says the change concerns it.
      item("fileonly", { refs: ["src/b.ts"], commit_sha: first }),
      // A line range, written as src/a.ts:L1-L3; lines untouched since.
      item("range", { refs: ["src/a.ts"], commit_sha: first, anchors: [{ path: "src/a.ts", lines: [1, 3] }] }),
      item("gone", { refs: ["src/zzz.ts"] }),
      item("future", { refs: ["src/a.ts"], commit_sha: "f".repeat(40) }),
      item("norefs", {}),
      item("retracted", { refs: ["src/zzz.ts"], retracted: 1 }),
      // Refs into another project are not checked here; an item with only those is left alone.
      item("foreign", { refs: ["github.com--acme--api:src/zzz.ts"] }),
    ];
    const details = verifyDetailed(items, root, { git: gitRunner(root) });
    expect(Object.fromEntries(details)).toEqual({
      value: { verdict: "suspect", note: "the line holding `DEFAULT_FLUSH_MAX_TURNS` in src/client.ts changed since", line: "export const DEFAULT_FLUSH_MAX_TURNS = 500;" },
      untouched: { verdict: "verified" },
      gonequote: { verdict: "stale", note: "quoted `flushLater` no longer in src/client.ts" },
      fileonly: { verdict: "verified" },
      range: { verdict: "verified" },
      gone: { verdict: "stale", note: "src/zzz.ts is gone" },
      future: { verdict: "skipped" },
    });
    expect(Object.fromEntries(verifyItems(items, root, { git: gitRunner(root) }))).toMatchObject({ value: "suspect", gonequote: "stale", gone: "stale", future: "skipped" });
    expect(sightings(details)).toEqual([
      { id: "value", result: "suspect", note: "the line holding `DEFAULT_FLUSH_MAX_TURNS` in src/client.ts changed since" },
      { id: "untouched", result: "verified" },
      { id: "gonequote", result: "stale", note: "quoted `flushLater` no longer in src/client.ts" },
      { id: "fileonly", result: "verified" },
      { id: "range", result: "verified" },
      { id: "gone", result: "stale", note: "src/zzz.ts is gone" },
    ]);
  });

  it("derives anchors for items written before anchors existed, from the file as of the item's commit", () => {
    const first = git("rev-parse", "HEAD");
    commitDate = "2026-01-02T00:00:00Z";
    writeFileSync(path.join(root, "src/client.ts"), "export const DEFAULT_FLUSH_MAX_TURNS = 500;\nexport function flushNow() {}\n");
    git("add", ".");
    git("commit", "-q", "-m", "second");
    const items = [
      item("legacy", { refs: ["src/client.ts"], commit_sha: first, body: "The buffer flushes at `DEFAULT_FLUSH_MAX_TURNS` turns." }),
      // The quote was never in the file at the item's commit, so it pins nothing.
      item("nothing", { refs: ["src/client.ts"], commit_sha: first, body: "See `someOtherThing` for details." }),
      // Written at the second commit: the line has not changed since.
      item("fresh", { refs: ["src/client.ts"], commit_sha: git("rev-parse", "HEAD"), body: "`DEFAULT_FLUSH_MAX_TURNS` is 500." }),
    ];
    expect(Object.fromEntries(verifyDetailed(items, root, { git: gitRunner(root) }))).toEqual({
      legacy: { verdict: "suspect", note: "the line holding `DEFAULT_FLUSH_MAX_TURNS` in src/client.ts changed since", line: "export const DEFAULT_FLUSH_MAX_TURNS = 500;" },
      nothing: { verdict: "verified" },
      fresh: { verdict: "verified" },
    });
  });

  it("follows a rename: the item is suspect with the new path when its quote is still there, stale when not", () => {
    const first = git("rev-parse", "HEAD");
    commitDate = "2026-01-02T00:00:00Z";
    git("mv", "src/client.ts", "src/session.ts");
    git("commit", "-q", "-m", "move");
    expect(renamedTo(gitRunner(root), "src/client.ts")).toBe("src/session.ts");
    expect(renamedTo(gitRunner(root), "src/never.ts")).toBeNull();
    const items = [
      item("moved", { refs: ["src/client.ts"], commit_sha: first, anchors: [{ path: "src/client.ts", text: "flushNow" }] }),
      item("movedgone", { refs: ["src/client.ts"], commit_sha: first, anchors: [{ path: "src/client.ts", text: "flushLater" }] }),
      item("movedplain", { refs: ["src/client.ts"], commit_sha: first }),
    ];
    expect(Object.fromEntries(verifyDetailed(items, root, { git: gitRunner(root) }))).toEqual({
      moved: { verdict: "suspect", note: "src/client.ts moved to src/session.ts" },
      movedgone: { verdict: "stale", note: "quoted `flushLater` no longer in src/session.ts" },
      movedplain: { verdict: "suspect", note: "src/client.ts moved to src/session.ts" },
    });
  });

  it("marks a line range the item points at when a commit after the item touched it, and an uncommitted edit to a quoted line", () => {
    const first = git("rev-parse", "HEAD");
    commitDate = "2026-01-02T00:00:00Z";
    writeFileSync(path.join(root, "src/a.ts"), "a\nB\nc\n");
    git("add", ".");
    git("commit", "-q", "-m", "second");
    writeFileSync(path.join(root, "src/client.ts"), "export const DEFAULT_FLUSH_MAX_TURNS = 201;\nexport function flushNow() {}\n");
    const items = [
      item("range", { refs: ["src/a.ts"], commit_sha: first, anchors: [{ path: "src/a.ts", lines: [2, 2] }] }),
      item("rangeout", { refs: ["src/a.ts"], commit_sha: first, anchors: [{ path: "src/a.ts", lines: [3, 3] }] }),
      item("dirty", { refs: ["src/client.ts"], commit_sha: first, anchors: [{ path: "src/client.ts", text: "DEFAULT_FLUSH_MAX_TURNS" }] }),
    ];
    expect(Object.fromEntries(verifyDetailed(items, root, { git: gitRunner(root) }))).toEqual({
      range: { verdict: "suspect", note: "lines 2-2 of src/a.ts changed since" },
      rangeout: { verdict: "verified" },
      dirty: { verdict: "suspect", note: "the line holding `DEFAULT_FLUSH_MAX_TURNS` in src/client.ts changed since", line: "export const DEFAULT_FLUSH_MAX_TURNS = 201;" },
    });
  });

  it("stops at the time budget and treats a missing git as no history", () => {
    let t = 0;
    const items = [item("a", { refs: ["src/a.ts"] }), item("b", { refs: ["src/b.ts"] })];
    const verdicts = verifyItems(items, root, { git: gitRunner(root), now: () => (t += 2000), budgetMs: 3000 });
    expect([...verdicts.keys()]).toEqual(["a"]);
    expect(Object.fromEntries(verifyItems(items, root, { git: () => null }))).toEqual({ a: "verified", b: "verified" });
  });
});
