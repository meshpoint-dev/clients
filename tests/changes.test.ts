import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { changeLine, declaredSymbols, isCommitCommand, lastTestRun, liveTestEvidence, summarizeTestOutput, testEvidence } from "../src/changes.js";
import { Handoffs } from "../src/handoff.js";
import type { TranscriptEntry } from "../src/claude-code/transcript.js";

const NOW = Date.UTC(2026, 11, 22, 14, 2);

describe("declared symbols", () => {
  it("names what an edit defines, in several languages, without uses or keywords", () => {
    const ts = "export async function parseToken(t: string) {}\nconst RETRY_BUDGET = 3;\nexport default class Store {}\ninterface Claim {}\ntype Kind = 'a';\nparseToken(x); const yy = f();";
    expect(declaredSymbols(ts)).toEqual(["parseToken", "RETRY_BUDGET", "Store", "Claim", "Kind", "yy"]);
    expect(declaredSymbols("def retry_budget(self):\n    pass\nclass Config:\n")).toEqual(["retry_budget", "Config"]);
    expect(declaredSymbols("pub fn parse(s: &str) {}\npub(crate) struct Token;\nfn helper() {}\nlet xs = 1;")).toEqual(["parse", "Token", "helper", "xs"]);
    expect(declaredSymbols("if (a) { return b; }")).toEqual([]);
    expect(declaredSymbols(Array.from({ length: 30 }, (_, i) => `const v${i} = ${i};`).join("\n"))).toHaveLength(12);
  });

  it("knows a commit command", () => {
    expect(isCommitCommand("git commit -q -m 'x'")).toBe(true);
    expect(isCommitCommand("git add -p && git commit")).toBe(true);
    expect(isCommitCommand("git log --oneline | head")).toBe(false);
    expect(isCommitCommand("npm test")).toBe(false);
  });
});

describe("test output", () => {
  it("reads pass and fail counts out of the common runners, else the last line", () => {
    expect(summarizeTestOutput("\n Test Files  12 passed (12)\n      Tests  246 passed (246)\n")).toBe("246 passed");
    expect(summarizeTestOutput("Tests: 3 failed, 240 passed, 243 total")).toBe("3 failed, 240 passed");
    expect(summarizeTestOutput("============ 18 passed, 2 warnings in 1.2s ============")).toBe("18 passed");
    expect(summarizeTestOutput("test result: ok. 41 passed; 0 failed; 0 ignored")).toBe("41 passed");
    expect(summarizeTestOutput("test result: FAILED. 40 passed; 1 failed; 0 ignored")).toBe("1 failed, 40 passed");
    expect(summarizeTestOutput("ok  \tgithub.com/x/y\t0.4s")).toBe("ok");
    expect(summarizeTestOutput("FAIL\tgithub.com/x/y\t0.4s")).toBe("FAIL");
    expect(summarizeTestOutput("src/a.ts(3,1): error TS2304: Cannot find name 'x'.\n")).toBe("src/a.ts(3,1): error TS2304: Cannot find name 'x'.");
    expect(summarizeTestOutput("\u001b[32m✓\u001b[39m all good\n")).toBe("✓ all good");
  });
});

const e = (over: Partial<TranscriptEntry>): TranscriptEntry => ({ role: "assistant", text: "", paths: [], at: NOW, ...over });

describe("evidence", () => {
  it("takes the last test run with a result and says when edits followed it", () => {
    const entries = [
      e({ runs: [{ command: "npm test", result: "3 failed, 240 passed" }], at: NOW - 600_000 }),
      e({ paths: ["/r/src/a.ts"], symbols: ["fix"] }),
      e({ runs: [{ command: "git status", result: "clean" }] }),
      e({ runs: [{ command: "npm test", result: "246 passed" }], at: NOW }),
      e({ text: "Done." }),
    ];
    expect(lastTestRun(entries)).toEqual({ command: "npm test", result: "246 passed", at: NOW, editedSince: false });
    expect(testEvidence(entries, NOW)).toMatch(/^npm test -> 246 passed \(\d\d:\d\d\)$/);
    const edited = [...entries, e({ paths: ["/r/src/b.ts"] })];
    expect(lastTestRun(edited)?.editedSince).toBe(true);
    expect(testEvidence(edited, NOW)).toMatch(/, files edited since\)$/);
    expect(testEvidence([e({ runs: [{ command: "ls", result: "a" }] })])).toBeNull();
    expect(testEvidence([])).toBeNull();
  });

  it("reads the live session's transcript for this checkout, when the hooks recorded one", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "mp-ev-"));
    try {
      const t = path.join(dir, "t.jsonl");
      writeFileSync(
        t,
        [
          JSON.stringify({ type: "assistant", timestamp: "2026-12-22T14:02:00.000Z", message: { content: [{ type: "tool_use", id: "c1", name: "Bash", input: { command: "npm test" } }] } }),
          JSON.stringify({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: "c1", content: " Tests  246 passed (246)" }] } }),
        ].join("\n"),
      );
      const state = path.join(dir, "state");
      mkdirSync(state);
      expect(liveTestEvidence("/repo", state, () => "", NOW)).toBeNull();
      new Handoffs(state).seen("/repo", { session: "s1", harness: "claude-code", transcript: t }, NOW);
      expect(liveTestEvidence("/repo", state, (f) => (f === t ? require("node:fs").readFileSync(f, "utf8") : null), NOW)).toMatch(/^npm test -> 246 passed \(\d\d:\d\d\)$/);
      new Handoffs(state).seen("/repo", { session: "s2", harness: "pi" }, NOW);
      expect(liveTestEvidence("/repo", state, () => null, NOW)).toBeNull();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("change line", () => {
  it("names who changed which symbols, when, where, with the status and the commit", () => {
    const base = { agent: "codex", user: "bob", branch: "feature/y", path: "src/retry.ts", symbols: ["parseToken", "RETRY_BUDGET"], at: NOW - 12 * 60_000 };
    expect(changeLine({ ...base, status: "retry budget moved to config", commit: { sha: "a".repeat(40), subject: "move retry budget to config" } }, NOW)).toBe(
      '- bob\'s codex changed `parseToken`, `RETRY_BUDGET` in this file 12m ago on feature/y (status: "retry budget moved to config"; committed: "move retry budget to config"); read the current shape before relying on what you remember of it.',
    );
    expect(changeLine({ ...base, symbols: [], at: NOW - 3 * 3_600_000 }, NOW)).toBe("- bob's codex changed this file 3h ago on feature/y (not committed); read the current shape before relying on what you remember of it.");
  });
});
