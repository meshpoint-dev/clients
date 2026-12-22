// Reads what matters out of a Claude Code transcript (JSONL): user and assistant text, and the
// files the assistant touched through tools. Pure functions over the file contents.

import { declaredSymbols, isCommitCommand, summarizeTestOutput, SYMBOLS_MAX } from "../changes.js";

export interface TranscriptEntry {
  role: "user" | "assistant";
  text: string;
  paths: string[];
  // Shell commands the assistant ran in this record (Bash tool calls), first line each.
  commands?: string[];
  // Identifiers the record's edits declared (functions, classes, types, constants).
  symbols?: string[];
  // Shell commands with what they printed, once the tool result arrived.
  runs?: Run[];
  // Epoch ms from the record's timestamp; 0 when absent.
  at: number;
}

export interface Run {
  command: string;
  result: string;
}

const EDIT_TEXT_KEYS = ["old_string", "new_string", "content"] as const;

function editText(input: Record<string, unknown>): string {
  const parts: string[] = [];
  for (const key of EDIT_TEXT_KEYS) if (typeof input[key] === "string") parts.push(input[key] as string);
  if (Array.isArray(input.edits)) for (const e of input.edits) if (isRecord(e)) for (const key of EDIT_TEXT_KEYS) if (typeof e[key] === "string") parts.push(e[key] as string);
  return parts.join("\n");
}

function resultText(content: unknown): string {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) return content.map((b) => (isRecord(b) && typeof b.text === "string" ? b.text : "")).join("\n");
  return "";
}

const PATH_KEYS = ["file_path", "path", "notebook_path"] as const;


function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

export function parseTranscript(jsonl: string): TranscriptEntry[] {
  const entries: TranscriptEntry[] = [];
  // Bash tool calls by id, so a later tool result can be attached to the entry that ran it.
  const pending = new Map<string, { entry: number; command: string }>();
  for (const line of jsonl.split("\n")) {
    if (!line.trim()) continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      continue;
    }
    if (!isRecord(parsed) || (parsed.type !== "user" && parsed.type !== "assistant")) continue;
    const message = isRecord(parsed.message) ? parsed.message : undefined;
    const content = message?.content;
    const texts: string[] = [];
    const paths: string[] = [];
    const commands: string[] = [];
    const calls: Array<{ id: string; command: string }> = [];
    let edited = "";
    if (typeof content === "string") texts.push(content);
    else if (Array.isArray(content)) {
      for (const block of content) {
        if (!isRecord(block)) continue;
        if (block.type === "text" && typeof block.text === "string") texts.push(block.text);
        if (block.type === "tool_use" && isRecord(block.input)) {
          for (const key of PATH_KEYS) {
            const v = block.input[key];
            if (typeof v === "string" && v) paths.push(v);
          }
          if (typeof block.input.command === "string" && block.input.command.trim()) {
            const command = block.input.command.trim().split("\n")[0]!.trim();
            commands.push(command);
            if (typeof block.id === "string") calls.push({ id: block.id, command });
          }
          edited += `${editText(block.input)}\n`;
        }
        // The output of an earlier Bash call lands on the entry that ran it.
        if (block.type === "tool_result" && typeof block.tool_use_id === "string") {
          const call = pending.get(block.tool_use_id);
          if (call) {
            pending.delete(block.tool_use_id);
            const entry = entries[call.entry];
            if (entry) entry.runs = [...(entry.runs ?? []), { command: call.command, result: summarizeTestOutput(resultText(block.content)) }];
          }
        }
      }
    }
    const text = texts.join("\n").trim();
    if (!text && paths.length === 0 && commands.length === 0) continue;
    // Tool results arrive as "user" records with no prose; skip those so turns stay human.
    if (parsed.type === "user" && !text) continue;
    const at = typeof parsed.timestamp === "string" ? Date.parse(parsed.timestamp) || 0 : 0;
    const symbols = edited.trim() ? declaredSymbols(edited) : [];
    for (const c of calls) pending.set(c.id, { entry: entries.length, command: c.command });
    entries.push({ role: parsed.type, text, paths, ...(commands.length > 0 ? { commands } : {}), ...(symbols.length > 0 ? { symbols } : {}), at });
  }
  return entries;
}

// The assistant's whole reply to the latest prompt: every assistant record after the last user
// record, text joined, touched paths deduplicated in order.
// What else the latest reply did: the symbols its edits declared and whether it ran a commit.
export function lastTurnExtras(entries: readonly TranscriptEntry[]): { symbols: string[]; committed: boolean } {
  let start = entries.length;
  while (start > 0 && entries[start - 1]?.role === "assistant") start -= 1;
  const reply = entries.slice(start);
  const symbols = [...new Set(reply.flatMap((e) => e.symbols ?? []))].slice(0, SYMBOLS_MAX);
  const committed = reply.some((e) => (e.commands ?? []).some(isCommitCommand));
  return { symbols, committed };
}

export function lastAssistantTurn(entries: TranscriptEntry[]): { text: string; paths: string[] } | null {
  let start = entries.length;
  while (start > 0 && entries[start - 1]?.role === "assistant") start -= 1;
  const reply = entries.slice(start);
  if (reply.length === 0) return null;
  const texts = reply.map((e) => e.text).filter(Boolean);
  const paths = [...new Set(reply.flatMap((e) => e.paths))];
  if (texts.length === 0 && paths.length === 0) return null;
  return { text: texts.join("\n\n"), paths };
}

export function lastUserText(entries: TranscriptEntry[]): string | null {
  for (let i = entries.length - 1; i >= 0; i -= 1) {
    const e = entries[i];
    if (e?.role === "user" && e.text) return e.text;
  }
  return null;
}
