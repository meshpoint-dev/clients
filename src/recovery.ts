import type { TranscriptEntry } from "./claude-code/transcript.js";
import { detectCorrections } from "./corrections.js";

// What a compaction summary drops and a session needs back: the mechanical, recurring details of
// the session so far, read from the transcript rather than summarized. Files the agent edited,
// commands it ran more than once or that run tests, and the corrections the user typed. Rendered
// after the items block at the compact event, so the agent resumes with its own rules intact.

export const RECOVERY_TITLE = "## This session before compaction (recovered by Meshpoint: read from the transcript, not summarized)";
const FILES_MAX = 15;
const COMMANDS_MAX = 8;
const CORRECTIONS_MAX = 5;
const COMMAND_CHARS = 100;
const TEST_COMMAND = /\b(?:vitest|jest|pytest|mocha|cargo test|go test|npm (?:run )?(?:test|check|lint|typecheck)|pnpm (?:run )?(?:test|check|lint)|yarn (?:run )?(?:test|check|lint)|bun test|make (?:test|check)|tsc\b|eslint|ruff|mypy|rspec|phpunit|dotnet test|mvn (?:test|verify)|gradle test)\b/;

export function renderRecovery(entries: readonly TranscriptEntry[], relative: (p: string) => string | null): string {
  const files: string[] = [];
  const counts = new Map<string, number>();
  for (const e of entries) {
    if (e.role !== "assistant") continue;
    for (const p of e.paths) {
      const rel = relative(p);
      if (rel === null) continue;
      const at = files.indexOf(rel);
      if (at >= 0) files.splice(at, 1);
      files.push(rel);
    }
    for (const c of e.commands ?? []) {
      const key = c.length > COMMAND_CHARS ? `${c.slice(0, COMMAND_CHARS - 1)}…` : c;
      counts.set(key, (counts.get(key) ?? 0) + 1);
    }
  }
  const commands = [...counts.entries()].filter(([c, n]) => n > 1 || TEST_COMMAND.test(c)).sort((a, b) => b[1] - a[1]).slice(0, COMMANDS_MAX);
  const corrections = detectCorrections(entries, 0).slice(-CORRECTIONS_MAX);
  if (files.length === 0 && commands.length === 0 && corrections.length === 0) return "";
  const lines = [RECOVERY_TITLE];
  if (files.length > 0) {
    const shown = files.slice(-FILES_MAX).reverse();
    lines.push(`Files edited (${files.length}, latest first): ${shown.join(", ")}${files.length > shown.length ? ", …" : ""}`);
  }
  if (commands.length > 0) lines.push(`Commands run${commands.some(([, n]) => n > 1) ? " (count)" : ""}: ${commands.map(([c, n]) => (n > 1 ? `\`${c}\` ×${n}` : `\`${c}\``)).join(" · ")}`);
  if (corrections.length > 0) {
    lines.push("Corrections the user typed, still binding:");
    for (const c of corrections) {
      const paths = c.paths.map(relative).filter((p): p is string => p !== null);
      lines.push(`- "${c.quote}"${paths.length > 0 ? ` (${paths.slice(0, 3).join(", ")})` : ""}`);
    }
  }
  return lines.join("\n");
}
