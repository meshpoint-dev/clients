import { describe, expect, it } from "vitest";
import type { Item } from "@meshpoint/sdk";
import { evaluateChecks, globToRegExp, matchesGlob, renderBlock, renderViolation } from "../src/checks.js";

function item(id: string, over: Partial<Item> = {}): Item {
  return { id, branch: "master", kind: "convention", title: id, body: "b", created_at: 1, confirmations: 0, retracted: 0, provenance: "", refs: [], paths: [], commit_sha: "", state: "ok", verified_at: 0, stale_count: 0, key: "", superseded_by: "", confirmed_at: 0, ...over };
}

describe("convention checks", () => {
  it("matches globs the way .gitignore readers expect", () => {
    expect(matchesGlob("*.sh", "scripts/run.sh")).toBe(true);
    expect(matchesGlob("*.sh", "run.sh")).toBe(true);
    expect(matchesGlob("*.sh", "scripts/run.shx")).toBe(false);
    expect(matchesGlob("src/*.ts", "src/a.ts")).toBe(true);
    expect(matchesGlob("src/*.ts", "src/deep/a.ts")).toBe(false);
    expect(matchesGlob("src/**/*.ts", "src/deep/er/a.ts")).toBe(true);
    expect(matchesGlob("src/**/*.ts", "src/a.ts")).toBe(true);
    expect(matchesGlob("**/*.{ts,tsx}", "web/x.tsx")).toBe(true);
    expect(matchesGlob("**/*.{ts,tsx}", "web/x.js")).toBe(false);
    // A trailing ** takes everything beneath, files included.
    expect(matchesGlob("scripts/**", "scripts/smoke.sh")).toBe(true);
    expect(matchesGlob("scripts/**", "scripts/a/b.sh")).toBe(true);
    expect(matchesGlob("scripts/**", "script/x.sh")).toBe(false);
    expect(matchesGlob("src/?.ts", "src/a.ts")).toBe(true);
    expect(matchesGlob("src/a.ts", "src/a+ts")).toBe(false);
    expect(globToRegExp("a.{b").test("a.{b")).toBe(true);
  });

  it("warns on live items whose pattern finds something in the new text, five at most, quiet on stale ones", () => {
    const items = [
      item("rg", { title: "Use rg", body: "grep is slower.", check: { glob: "*.sh", pattern: "\\bgrep\\b" } }),
      item("other", { check: { glob: "*.py", pattern: "grep" } }),
      item("stale", { check: { glob: "*.sh", pattern: "grep" } }),
      item("gone", { state: "superseded", check: { glob: "*.sh", pattern: "grep" } }),
      item("broken", { check: { glob: "*.sh", pattern: "(" } }),
      item("nocheck"),
    ];
    const out = evaluateChecks(items, { stale: "stale" }, "scripts/run.sh", "set -e\ngrep -r foo .\n", 1000);
    expect(out.map((v) => [v.item.id, v.match, v.block])).toEqual([["rg", "grep", false]]);
    expect(renderViolation(out[0]!)).toBe('- Convention check, Use rg: this change contains "grep". grep is slower.');
    // A blocking rule relayed from a teammate warns until a confirmation makes it the team's.
    const peer = evaluateChecks([item("peer", { source: "peer", check: { glob: "*.sh", pattern: "grep", block: true } }), item("ok", { source: "peer", confirmations: 1, check: { glob: "*.sh", pattern: "grep", block: true } })], {}, "run.sh", "grep x", 1000);
    expect(peer.map((v) => [v.item.id, v.block])).toEqual([["peer", false], ["ok", true]]);
    const blocking = evaluateChecks([item("rgb", { title: "Use rg", body: "grep is slower.", check: { glob: "*.sh", pattern: "grep", block: true } }), item("two", { title: "No -r", body: "Walk with fd.", check: { glob: "*.sh", pattern: "-r", block: true } })], {}, "run.sh", "grep -r x", 1000);
    expect(blocking.map((v) => v.block)).toEqual([true, true]);
    expect(renderBlock(blocking)).toBe('Meshpoint blocked this edit. Convention check, Use rg: this change contains "grep". grep is slower. Rewrite the change to follow the convention; an admin can retract item rgb if it is wrong. 1 more check also matches.');
    expect(renderBlock(blocking.slice(0, 1))).not.toContain("more check");
    expect(evaluateChecks(items, {}, "scripts/run.sh", "rg foo", 1000)).toEqual([]);
    const many = Array.from({ length: 7 }, (_, i) => item(`m${i}`, { check: { glob: "*", pattern: "x" } }));
    expect(evaluateChecks(many, {}, "a.txt", "x", 1000)).toHaveLength(5);
    const long = evaluateChecks([item("l", { check: { glob: "*", pattern: "a+" } })], {}, "a.txt", "a".repeat(200), 1000);
    expect(long[0]!.match).toHaveLength(60);
  });
});
