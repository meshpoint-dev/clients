import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import type { Item } from "@meshpoint/sdk";
import { defaultBranch, listFiles, readText, renderCheck, runCheck, scanText } from "../src/check.js";

function item(id: string, over: Partial<Item> = {}): Item {
  return { id, branch: "master", kind: "convention", title: id, body: "b", created_at: 1, confirmations: 0, retracted: 0, provenance: "", refs: [], paths: [], commit_sha: "", state: "ok", verified_at: 0, stale_count: 0, key: "", superseded_by: "", confirmed_at: 0, ...over };
}
const now = 1_800_000_000_000;
const noGrep = item("aaaa1111-grep", { title: "Use rg, not grep", check: { glob: "**/*.sh", pattern: "\\bgrep\\b" } });
const noLog = item("bbbb2222-log", { title: "No console.log", check: { glob: "src/**/*.ts", pattern: "console\\.log\\(", block: true } });
const gone = item("cccc3333-old", { state: "superseded", check: { glob: "**/*", pattern: "." } });
const expired = item("dddd4444-todo", { kind: "todo", created_at: now - 40 * 86_400_000, check: { glob: "**/*", pattern: "." } });

const root = mkdtempSync(path.join(tmpdir(), "mp-check-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));
const git = (...args: string[]) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@x", ...args], { cwd: root, stdio: ["ignore", "pipe", "ignore"] }).toString().trim();
git("init", "-q", "-b", "master");
mkdirSync(path.join(root, "src", "deep"), { recursive: true });
mkdirSync(path.join(root, "scripts"));
writeFileSync(path.join(root, "scripts", "run.sh"), "set -e\ngrep -r foo .\necho done\ngrep bar x\n");
writeFileSync(path.join(root, "src", "deep", "a.ts"), "export const x = 1;\nconsole.log(x);\n");
writeFileSync(path.join(root, "src", "b.ts"), "export const y = 2;\n");
writeFileSync(path.join(root, "src", "blob.bin"), Buffer.from([0x89, 0x50, 0x00, 0x47]));
writeFileSync(path.join(root, "README.md"), "# t\n");
git("add", ".");
git("commit", "-q", "-m", "init");

describe("meshpoint check", () => {
  it("reports every match with its line, skipping superseded and expired checks", () => {
    const f = scanText([noGrep, noLog, gone, expired], "scripts/run.sh", "set -e\ngrep -r foo .\necho done\ngrep bar x\n", now);
    expect(f.map((x) => [x.line, x.match, x.block])).toEqual([
      [2, "grep", false],
      [4, "grep", false],
    ]);
    expect(scanText([noGrep, noLog], "src/deep/a.ts", "export const x = 1;\nconsole.log(x);\n", now).map((x) => [x.line, x.item.id, x.block])).toEqual([[2, "bbbb2222-log", true]]);
    expect(scanText([noGrep], "src/deep/a.ts", "grep", now)).toEqual([]);
  });

  it("lists tracked files, changed files and paths beneath a directory", () => {
    expect(listFiles(root).sort()).toEqual(["README.md", "scripts/run.sh", "src/b.ts", "src/blob.bin", "src/deep/a.ts"]);
    expect(listFiles(root, { only: ["src/deep", "./README.md"] }).sort()).toEqual(["README.md", "src/deep/a.ts"]);
    writeFileSync(path.join(root, "src", "b.ts"), "export const y = 3;\nconsole.log(y);\n");
    git("commit", "-q", "-am", "edit");
    expect(listFiles(root, { changed: "HEAD~1" })).toEqual(["src/b.ts"]);
    expect(() => listFiles(root, { changed: "nope-ref" })).toThrow(/is the ref fetched/);
    expect(defaultBranch(root)).toBe("master");
  });

  it("skips binary files and reports per file", () => {
    expect(readText(path.join(root, "src", "blob.bin"))).toBeNull();
    const r = runCheck([noGrep, noLog, gone, expired], "master", root, listFiles(root), now);
    expect(r).toMatchObject({ branch: "master", checks: 2, files: 3 });
    expect(r.findings.map((f) => `${f.path}:${f.line}`)).toEqual(["scripts/run.sh:2", "scripts/run.sh:4", "src/b.ts:2", "src/deep/a.ts:2"]);
    expect(renderCheck(r).split("\n")).toEqual([
      'scripts/run.sh:2: Use rg, not grep [aaaa1111]: "grep"',
      'scripts/run.sh:4: Use rg, not grep [aaaa1111]: "grep"',
      'src/b.ts:2: No console.log [bbbb2222]: "console.log(" (blocks edits)',
      'src/deep/a.ts:2: No console.log [bbbb2222]: "console.log(" (blocks edits)',
      "4 findings in 3 files, 2 checks on master",
    ]);
    expect(renderCheck(runCheck([noGrep], "master", root, ["README.md"], now))).toBe("ok: 0 files against 1 check on master");
    expect(renderCheck(runCheck([gone], "master", root, ["README.md"], now))).toBe("no convention checks on master");
  });
});
