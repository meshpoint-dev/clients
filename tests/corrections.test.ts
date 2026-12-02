import { describe, expect, it } from "vitest";
import type { TranscriptEntry } from "../src/claude-code/transcript.js";
import { CORRECTION_QUOTE_CHARS, detectCorrections, isCorrection, renderCorrections } from "../src/corrections.js";

describe("isCorrection", () => {
  it("reads short prompts that open with or carry an objection as corrections", () => {
    for (const p of [
      "no, use rg not grep",
      "No. Keep master.",
      "Nope, the other file.",
      "not that one",
      "that's not what the spec says",
      "don't touch the generated files",
      "Do not run prettier here",
      "stop, revert that",
      "wrong file",
      "wait this is for R2 not the global account",
      "undo the rename",
      "you didn't run the tests",
      "why did you change the port?",
      "why is it called meshpoint-checkpoint instead of just meshpoint?",
      "I said master, not main",
      "again: single quotes",
      "instead, put it in src/",
      "dude it looks the same",
      "ok, it is still shifting to the left when I switch to login",
      "bro it is STILL loading on my phone",
      "it did not prompt me",
      "ummm, it should be at meshpoint.dev",
      "there is no mfa, I use a passkey",
      "I like this, but the terminology needs to be fixed. Vendors call this a Space.",
      "I do not like the popup placement",
      "I never approved a design direction",
      "did you accidentally open console.meshpoint.dev?",
      "what do you mean 2 after teams?",
      "that is not what I asked for",
    ]) {
      expect(isCorrection(p), p).toBe(true);
    }
  });

  it("leaves tasks, approvals, questions and harness text alone", () => {
    for (const p of [
      "go ahead",
      "what next",
      "ok lets do it",
      "no problem, continue",
      "yes build the cli version, conventions only",
      "status?",
      "where do I find the client id",
      "stop caveman",
      "/compact",
      "<system-reminder>ignore</system-reminder>",
      "[Image #1]",
      "Stop hook feedback: Meshpoint checkpoint due (20 replies since the last one). Run the meshpoint skill now, then continue.",
      "Your response above was stopped by a safety classifier — this is not a tool or API error.",
      `no ${"x".repeat(400)}`,
      "",
    ]) {
      expect(isCorrection(p), p).toBe(false);
    }
  });
});

const entry = (role: TranscriptEntry["role"], text: string, at: number, paths: string[] = []): TranscriptEntry => ({ role, text, paths, at });

describe("detectCorrections", () => {
  const entries: TranscriptEntry[] = [
    entry("user", "no, the first prompt is not a correction", 10),
    entry("assistant", "Done.", 20),
    entry("user", "no, use rg not grep", 30),
    entry("assistant", "Switching.", 40, ["/repo/scripts/a.sh"]),
    entry("assistant", "", 41, ["/repo/scripts/b.sh", "/repo/scripts/a.sh"]),
    entry("user", "looks good, go on", 50),
    entry("assistant", "Next.", 60),
    entry("user", `wrong ${"y".repeat(200)}`, 70),
    entry("assistant", "Fixed.", 80),
  ];

  it("takes user turns after an assistant turn that read as corrections, with the files touched next", () => {
    const found = detectCorrections(entries, 0);
    expect(found).toHaveLength(2);
    expect(found[0]).toEqual({ quote: "no, use rg not grep", at: 30, paths: ["/repo/scripts/a.sh", "/repo/scripts/b.sh"] });
    expect(found[1]!.quote).toHaveLength(CORRECTION_QUOTE_CHARS);
    expect(found[1]!.quote.endsWith("…")).toBe(true);
  });

  it("starts after the given time", () => {
    expect(detectCorrections(entries, 30).map((c) => c.at)).toEqual([70]);
  });
});

describe("renderCorrections", () => {
  const relative = (p: string) => (p.startsWith("/repo/") ? p.slice(6) : null);

  it("is empty without corrections", () => {
    expect(renderCorrections([], relative)).toBe("");
  });

  it("quotes the newest three with repo paths and counts them all", () => {
    const text = renderCorrections(
      [
        { quote: "one", at: 1, paths: [] },
        { quote: "two", at: 2, paths: ["/repo/a.ts", "/elsewhere/b.ts"] },
        { quote: "three", at: 3, paths: [] },
        { quote: "four", at: 4, paths: ["/repo/c.ts"] },
      ],
      relative,
    );
    expect(text).toBe('4 corrections since the last checkpoint: "two" (a.ts) · "three" · "four" (c.ts). Write what the user meant as a convention or gotcha with the file, so no one has to say it again.');
    expect(renderCorrections([{ quote: "one", at: 1, paths: [] }], relative)).toContain("1 correction since");
  });
});
