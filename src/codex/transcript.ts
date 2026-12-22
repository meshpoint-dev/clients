// Reads user and assistant text, and the files touched through apply_patch, out of a Codex CLI
// rollout (JSONL). Same TranscriptEntry shape as the Claude Code reader so the tap is shared.

import type { TranscriptEntry } from "../claude-code/transcript.js";
import { declaredSymbols, summarizeTestOutput } from "../changes.js";

const SHELL_TOOLS = new Set(["shell", "shell_command", "exec_command", "container.exec", "local_shell"]);

function shellCommand(args: unknown): string | null {
  if (typeof args !== "string") return null;
  let input: unknown;
  try {
    input = JSON.parse(args);
  } catch {
    return null;
  }
  if (!isRecord(input)) return null;
  const c = input.command ?? input.cmd;
  if (typeof c === "string") return c.trim().split("\n")[0]!.trim() || null;
  if (Array.isArray(c)) {
    const parts = c.filter((x): x is string => typeof x === "string");
    // ["bash", "-lc", "npm test"]: the script is the command.
    const script = parts.length >= 3 && /^-l?c$/.test(parts[1]!) ? parts.slice(2).join(" ") : parts.join(" ");
    return script.trim().split("\n")[0]!.trim() || null;
  }
  return null;
}

function outputText(v: unknown): string {
  if (typeof v !== "string") return "";
  try {
    const parsed: unknown = JSON.parse(v);
    if (isRecord(parsed) && typeof parsed.output === "string") return parsed.output;
  } catch {
    // Plain text output.
  }
  return v;
}

function patchBody(args: unknown): string {
  if (typeof args !== "string") return "";
  try {
    const input: unknown = JSON.parse(args);
    const patch = isRecord(input) ? (input.patch ?? input.input) : undefined;
    return typeof patch === "string" ? patch : "";
  } catch {
    return "";
  }
}

const INJECTED_USER_PREFIXES = ["# AGENTS.md instructions", "<environment_context>", "<permissions instructions>", "<user_instructions>"];
const PATCH_PATH_RE = /^\*\*\* (?:Add|Update|Delete) File: (.+)$/gm;

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

// File paths named in an apply_patch body ("*** Update File: src/x.ts").
export function patchFilePaths(patch: string): string[] {
  return [...patch.matchAll(PATCH_PATH_RE)].map((m) => (m[1] as string).trim()).filter(Boolean);
}

function patchPaths(args: unknown): string[] {
  if (typeof args !== "string") return [];
  let input: unknown;
  try {
    input = JSON.parse(args);
  } catch {
    return [];
  }
  const patch = isRecord(input) ? (input.patch ?? input.input) : undefined;
  if (typeof patch !== "string") return [];
  return patchFilePaths(patch);
}

export function parseCodexTranscript(jsonl: string): TranscriptEntry[] {
  const entries: TranscriptEntry[] = [];
  const pending = new Map<string, { entry: number; command: string }>();
  for (const line of jsonl.split("\n")) {
    if (!line.trim()) continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      continue;
    }
    if (!isRecord(parsed) || parsed.type !== "response_item" || !isRecord(parsed.payload)) continue;
    const payload = parsed.payload;
    const at = typeof parsed.timestamp === "string" ? Date.parse(parsed.timestamp) || 0 : 0;
    if (payload.type === "function_call" && payload.name === "apply_patch") {
      const paths = patchPaths(payload.arguments);
      const changed = patchBody(payload.arguments)
        .split("\n")
        .filter((l) => /^[+-](?![+-])/.test(l))
        .join("\n");
      const symbols = changed ? declaredSymbols(changed) : [];
      if (paths.length) entries.push({ role: "assistant", text: "", paths, ...(symbols.length > 0 ? { symbols } : {}), at });
      continue;
    }
    if (payload.type === "function_call" && typeof payload.name === "string" && SHELL_TOOLS.has(payload.name)) {
      const command = shellCommand(payload.arguments);
      if (!command) continue;
      if (typeof payload.call_id === "string") pending.set(payload.call_id, { entry: entries.length, command });
      entries.push({ role: "assistant", text: "", paths: [], commands: [command], at });
      continue;
    }
    if (payload.type === "function_call_output" && typeof payload.call_id === "string") {
      const call = pending.get(payload.call_id);
      if (call) {
        pending.delete(payload.call_id);
        const entry = entries[call.entry];
        if (entry) entry.runs = [...(entry.runs ?? []), { command: call.command, result: summarizeTestOutput(outputText(payload.output)) }];
      }
      continue;
    }
    if (payload.type !== "message" || (payload.role !== "user" && payload.role !== "assistant") || !Array.isArray(payload.content)) continue;
    const text = payload.content
      .filter((b): b is { type: string; text: string } => isRecord(b) && (b.type === "input_text" || b.type === "output_text") && typeof b.text === "string")
      .map((b) => b.text)
      .join("\n")
      .trim();
    if (!text) continue;
    if (payload.role === "user" && INJECTED_USER_PREFIXES.some((p) => text.startsWith(p))) continue;
    entries.push({ role: payload.role, text, paths: [], at });
  }
  return entries;
}
