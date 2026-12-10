import { isCorrection } from "@meshpoint/sdk";
import type { TranscriptEntry } from "./claude-code/transcript.js";

// A correction is a user turn that tells the agent it got the last reply wrong. The detector lives
// in the SDK (isCorrection) so the platform marks the same prompts on session timelines; this module
// finds them in a transcript with the files the reply then touched and renders the nudge sentence.

export { isCorrection } from "@meshpoint/sdk";

export interface Correction {
  // The prompt, cut to CORRECTION_QUOTE_CHARS.
  quote: string;
  at: number;
  // Files the assistant touched in the reply that followed, repo paths as the transcript had them.
  paths: string[];
}

export const CORRECTION_QUOTE_CHARS = 120;
export const CORRECTIONS_MAX = 3;

// Corrections typed since `since`: a user turn that follows an assistant turn and reads as a
// correction, with the files the assistant then touched. Newest last.
export function detectCorrections(entries: readonly TranscriptEntry[], since: number): Correction[] {
  const out: Correction[] = [];
  for (let i = 1; i < entries.length; i += 1) {
    const e = entries[i]!;
    if (e.role !== "user" || e.at <= since || entries[i - 1]!.role !== "assistant" || !isCorrection(e.text)) continue;
    const paths: string[] = [];
    for (let j = i + 1; j < entries.length && entries[j]!.role === "assistant"; j += 1) {
      for (const p of entries[j]!.paths) if (!paths.includes(p)) paths.push(p);
    }
    out.push({ quote: cut(e.text.trim()), at: e.at, paths });
  }
  return out;
}

function cut(text: string): string {
  const one = text.replace(/\s+/g, " ");
  return one.length > CORRECTION_QUOTE_CHARS ? `${one.slice(0, CORRECTION_QUOTE_CHARS - 1)}…` : one;
}

// The nudge's correction sentence, or "" when there were none.
export function renderCorrections(corrections: readonly Correction[], relative: (p: string) => string | null): string {
  if (corrections.length === 0) return "";
  const shown = corrections.slice(-CORRECTIONS_MAX);
  const quotes = shown.map((c) => {
    const rel = [...new Set(c.paths.map(relative).filter((p): p is string => p !== null))];
    return `"${c.quote}"${rel.length > 0 ? ` (${rel.slice(0, 3).join(", ")})` : ""}`;
  });
  const n = corrections.length;
  return `${n} correction${n === 1 ? "" : "s"} since the last checkpoint: ${quotes.join(" · ")}. Write what the user meant as a convention or gotcha with the file, so no one has to say it again.`;
}
