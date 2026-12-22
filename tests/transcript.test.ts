import { describe, expect, it } from "vitest";
import { lastAssistantTurn, lastTurnExtras, lastUserText, parseTranscript } from "../src/claude-code/transcript.js";

const line = (o: unknown) => JSON.stringify(o);
const jsonl = [
  line({ type: "user", message: { content: "fix the bug" } }),
  line({ type: "assistant", message: { content: [{ type: "text", text: "Looking." }, { type: "tool_use", input: { file_path: "/repo/src/a.ts" } }] } }),
  line({ type: "user", message: { content: [{ type: "tool_result", content: "ok" }] } }),
  line({ type: "assistant", message: { content: [{ type: "tool_use", input: { file_path: "/repo/src/b.ts" } }] } }),
  line({ type: "assistant", message: { content: [{ type: "text", text: "Fixed in b.ts." }] } }),
  "not json",
  line({ type: "summary", summary: "ignored" }),
].join("\n");

describe("transcript", () => {
  it("keeps user prose, assistant text and touched paths; drops tool results and noise", () => {
    const entries = parseTranscript(jsonl);
    expect(entries.map((e) => e.role)).toEqual(["user", "assistant", "assistant", "assistant"]);
    expect(entries[1]).toEqual({ role: "assistant", text: "Looking.", paths: ["/repo/src/a.ts"], at: 0 });
  });

  it("joins the assistant reply since the last user prompt with deduplicated paths", () => {
    const turn = lastAssistantTurn(parseTranscript(jsonl));
    expect(turn).toEqual({ text: "Looking.\n\nFixed in b.ts.", paths: ["/repo/src/a.ts", "/repo/src/b.ts"] });
    expect(lastUserText(parseTranscript(jsonl))).toBe("fix the bug");
    expect(lastAssistantTurn([])).toBeNull();
  });
});

describe("symbols and runs", () => {
  it("reads declared symbols out of edit inputs and attaches a Bash result to the entry that ran it", () => {
    const jsonl = [
      JSON.stringify({ type: "assistant", timestamp: "2026-12-22T14:00:00.000Z", message: { content: [{ type: "tool_use", id: "e1", name: "Edit", input: { file_path: "/r/src/a.ts", old_string: "const RETRY_BUDGET = 3;", new_string: "export function retryBudget() { return 3; }" } }] } }),
      JSON.stringify({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: "e1", content: "The file has been updated." }] } }),
      JSON.stringify({ type: "assistant", timestamp: "2026-12-22T14:01:00.000Z", message: { content: [{ type: "tool_use", id: "b1", name: "Bash", input: { command: "npm test" } }, { type: "tool_use", id: "b2", name: "Bash", input: { command: "git commit -m 'x'" } }] } }),
      JSON.stringify({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: "b1", content: [{ type: "text", text: " Tests  246 passed (246)" }] }] } }),
      JSON.stringify({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: "b2", content: "[master abc1234] x" }] } }),
      JSON.stringify({ type: "assistant", message: { content: [{ type: "text", text: "Done." }] } }),
    ].join("\n");
    const entries = parseTranscript(jsonl);
    expect(entries).toHaveLength(3);
    expect(entries[0]).toMatchObject({ paths: ["/r/src/a.ts"], symbols: ["RETRY_BUDGET", "retryBudget"] });
    expect(entries[0]).not.toHaveProperty("runs");
    expect(entries[1]).toMatchObject({ commands: ["npm test", "git commit -m 'x'"], runs: [{ command: "npm test", result: "246 passed" }, { command: "git commit -m 'x'", result: "[master abc1234] x" }] });
    expect(lastTurnExtras(entries)).toEqual({ symbols: ["RETRY_BUDGET", "retryBudget"], committed: true });
    expect(lastTurnExtras(parseTranscript(jsonl.split("\n").slice(0, 2).join("\n")))).toEqual({ symbols: ["RETRY_BUDGET", "retryBudget"], committed: false });
  });
});

describe("commands", () => {
  it("keeps the first line of each Bash command the assistant ran", () => {
    const jsonl = [
      JSON.stringify({ type: "assistant", message: { content: [{ type: "tool_use", name: "Bash", input: { command: "npm test\n# second line" } }, { type: "tool_use", input: { file_path: "/r/a.ts" } }] } }),
      JSON.stringify({ type: "assistant", message: { content: [{ type: "tool_use", name: "Bash", input: { command: "  git status  " } }] } }),
    ].join("\n");
    const entries = parseTranscript(jsonl);
    expect(entries).toHaveLength(2);
    expect(entries[0]).toMatchObject({ role: "assistant", paths: ["/r/a.ts"], commands: ["npm test"] });
    expect(entries[1]).toMatchObject({ commands: ["git status"], paths: [] });
  });
});
