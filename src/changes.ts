// Completed-change notices and test evidence, both read from the harness transcript.
//
// A change notice tells an agent about to edit a file that a teammate's session changed it within
// the last day and has moved on: which declared symbols, when, on which branch, what that branch's
// status says and the commit it landed in. The tap sends the symbols and the commit with each
// captured turn; the platform keeps the log; the edit hook renders one line.
//
// Test evidence is the last test command the session ran and what it printed, attached to a status
// item so "done" carries its proof.

import path from "node:path";
import type { Change, TurnCommit } from "@meshpoint/sdk";
import { forecastNote, type Forecast } from "./forecast.js";
import type { Run, TranscriptEntry } from "./claude-code/transcript.js";
import { parseTranscript as parseClaudeCodeTranscript } from "./claude-code/transcript.js";
import { parseCodexTranscript } from "./codex/transcript.js";
import { Handoffs } from "./handoff.js";

export const TEST_COMMAND = /\b(?:vitest|jest|pytest|mocha|cargo test|go test|npm (?:run )?(?:test|check|lint|typecheck)|pnpm (?:run )?(?:test|check|lint)|yarn (?:run )?(?:test|check|lint)|bun test|make (?:test|check)|tsc\b|eslint|ruff|mypy|rspec|phpunit|dotnet test|mvn (?:test|verify)|gradle test)\b/;
const COMMIT_COMMAND = /\bgit\b[^|;&]*\bcommit\b/;
// Declarations in the languages the taps meet: TypeScript and JavaScript, Python, Rust, Go, Java
// and the C family. Names only; call sites and uses stay out so the list says what was defined.
const DECLARATION = /(?:^|[^\w$.])(?:export\s+(?:default\s+)?)?(?:async\s+)?(?:function\*?|class|interface|type|enum|struct|trait|impl|def|fn|const|let|var|static|final|abstract class|pub(?:\([^)]*\))?\s+(?:fn|struct|enum|trait|type|const|static))\s+([A-Za-z_$][\w$]*)/g;
export const SYMBOLS_MAX = 12;
const RESULT_MAX = 120;

export function declaredSymbols(text: string, max = SYMBOLS_MAX): string[] {
  const out: string[] = [];
  for (const m of text.matchAll(DECLARATION)) {
    const name = m[1]!;
    if (name.length < 2 || /^(?:if|for|while|return|new|in|of|function|class|type|const|let|var|async|await|export|default|from|import)$/.test(name)) continue;
    if (!out.includes(name)) out.push(name);
    if (out.length >= max) break;
  }
  return out;
}

export function isCommitCommand(command: string): boolean {
  return COMMIT_COMMAND.test(command);
}

// One short line out of a test runner's output: the pass and fail counts when it prints them, else
// its last line that says something.
export function summarizeTestOutput(output: string): string {
  const text = output.replace(/\u001b\[[0-9;]*m/g, "");
  // The last count wins: vitest prints files before tests, and a summary comes after the cases.
  const lastMatch = (re: RegExp) => [...text.matchAll(re)].at(-1) ?? null;
  const counts: string[] = [];
  const failed = lastMatch(/(\d+)\s+(?:failed|failing|failures?)\b/gi);
  const passed = lastMatch(/(\d+)\s+(?:passed|passing|ok)\b/gi);
  const errors = lastMatch(/(\d+)\s+errors?\b/gi);
  if (failed && Number(failed[1]) > 0) counts.push(`${failed[1]} failed`);
  if (passed) counts.push(`${passed[1]} passed`);
  if (errors && Number(errors[1]) > 0 && !failed) counts.push(`${errors[1]} errors`);
  if (counts.length > 0) return counts.join(", ");
  const cargo = /test result: (ok|FAILED)\. (\d+) passed; (\d+) failed/.exec(text);
  if (cargo) return `${cargo[3] !== "0" ? `${cargo[3]} failed, ` : ""}${cargo[2]} passed`;
  if (/^ok\b/m.test(text) && !/^FAIL\b/m.test(text)) return "ok";
  if (/^FAIL\b/m.test(text)) return "FAIL";
  const lines = text.split("\n").map((l) => l.trim()).filter(Boolean);
  const last = lines.at(-1) ?? "";
  return last.length > RESULT_MAX ? `${last.slice(0, RESULT_MAX - 1)}…` : last;
}

export interface TestRun extends Run {
  at: number;
  // Files were edited after this run, so the result may not describe the code as it stands.
  editedSince: boolean;
}

// The last test command the session ran that has a result, and whether edits followed it.
export function lastTestRun(entries: readonly TranscriptEntry[]): TestRun | null {
  let editedSince = false;
  for (let i = entries.length - 1; i >= 0; i -= 1) {
    const e = entries[i]!;
    if (e.role !== "assistant") continue;
    const runs = (e.runs ?? []).filter((r) => TEST_COMMAND.test(r.command) && r.result);
    if (runs.length > 0) return { ...runs.at(-1)!, at: e.at, editedSince };
    if (e.paths.length > 0) editedSince = true;
  }
  return null;
}

// `npm test -> 246 passed (14:02)`, the evidence string a status item carries.
export function testEvidence(entries: readonly TranscriptEntry[], now = Date.now()): string | null {
  const run = lastTestRun(entries);
  if (!run) return null;
  const when = run.at > 0 ? new Date(run.at) : new Date(now);
  const hh = String(when.getHours()).padStart(2, "0");
  const mm = String(when.getMinutes()).padStart(2, "0");
  return `${run.command} -> ${run.result} (${hh}:${mm}${run.editedSince ? ", files edited since" : ""})`;
}

const PARSERS: Record<string, (jsonl: string) => TranscriptEntry[]> = { "claude-code": parseClaudeCodeTranscript, codex: parseCodexTranscript };

// Evidence from the live session's transcript in this checkout, when the hooks recorded one and
// its harness keeps a transcript the CLI can read.
export function liveTestEvidence(root: string, stateDir: string, read: (file: string) => string | null, now = Date.now()): string | null {
  const live = new Handoffs(stateDir).session(root, now);
  if (!live?.transcript) return null;
  const parse = PARSERS[live.harness];
  if (!parse) return null;
  const jsonl = read(path.resolve(live.transcript));
  if (!jsonl) return null;
  return testEvidence(parse(jsonl), now);
}

export function commitOf(sha: string | null, subject: string | null): TurnCommit | undefined {
  return sha && subject ? { sha: sha.trim(), subject: subject.trim().split("\n")[0]!.slice(0, 120) } : undefined;
}

function age(ms: number): string {
  const m = Math.floor(ms / 60_000);
  if (m < 1) return "just now";
  if (m < 60) return `${m}m ago`;
  const h = Math.floor(m / 60);
  return h < 24 ? `${h}h ago` : `${Math.floor(h / 24)}d ago`;
}

// The line at the edit. Symbols say what moved; the status says why; the commit says it landed;
// the forecast says whether it merges with this checkout's own work.
export function changeLine(c: Change, now: number, forecast?: Forecast): string {
  const who = `${c.user}'s ${c.agent}`;
  const what = c.symbols.length > 0 ? `changed ${c.symbols.map((s: string) => `\`${s}\``).join(", ")} in this file` : "changed this file";
  const notes = [c.status ? `status: "${c.status}"` : "", c.commit ? `committed: "${c.commit.subject}"` : "not committed"].filter(Boolean);
  return `- ${who} ${what} ${age(now - c.at)} on ${c.branch} (${notes.join("; ")}${forecastNote(forecast)}); read the current shape before relying on what you remember of it.`;
}
