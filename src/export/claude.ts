import { existsSync, readdirSync } from "node:fs";
import path from "node:path";
import type { Item } from "@meshpoint/sdk";
import { PRECEDENCE_LINE } from "../context.js";
import { alwaysRules, body, CONVENTIONS_TITLE, liveOfKind, NO_CONVENTIONS, oneLine, OWNED_NOTICE, type RuleFile, scopedItems, scopeGlobs, writeRuleFiles, type WriteOutcome } from "./rules.js";

// Claude Code rules: `.claude/rules/*.md`. A file without `paths` loads at launch with the weight
// of CLAUDE.md; a file with `paths` loads when Claude reads, writes or edits a matching file. So
// the conventions go in one always-on file and every item that names files gets a file of its own,
// scoped to exactly those paths: the gotcha on src/stripe.ts reaches the agent when src/stripe.ts
// is open, and never otherwise. Claude Code's own auto memory is advisory since 2.1.348; rules bind.

export const CLAUDE_RULES_DIR = ".claude/rules";
export const CLAUDE_ALWAYS_FILE = `${CLAUDE_RULES_DIR}/meshpoint.md`;
const SCOPED_PREFIX = "meshpoint-";

export function scopedRuleFile(i: Item): string {
  return `${CLAUDE_RULES_DIR}/${SCOPED_PREFIX}${i.id}.md`;
}

function yamlString(s: string): string {
  return JSON.stringify(s);
}

export function renderScopedRule(i: Item): RuleFile {
  const paths = scopeGlobs(i);
  const text = [
    "---",
    "paths:",
    ...paths.map((p) => `  - ${yamlString(p)}`),
    "---",
    "",
    `# ${oneLine(i.title)}`,
    OWNED_NOTICE,
    "",
    `${i.body.trim()} <!-- mp:${i.id} -->`,
    "",
    PRECEDENCE_LINE,
    "",
  ].join("\n");
  return { file: scopedRuleFile(i), text };
}

export function renderClaudeRules(items: readonly Item[], now = Date.now()): RuleFile[] {
  const always: RuleFile = { file: CLAUDE_ALWAYS_FILE, text: body(CONVENTIONS_TITLE, alwaysRules(items, now), NO_CONVENTIONS) };
  return [always, ...scopedItems(items, now).map(renderScopedRule)];
}

// Every file Meshpoint wrote here before: the always-on file and any `meshpoint-<id>.md`.
export function ownedClaudeRules(root: string): string[] {
  const dir = path.join(root, CLAUDE_RULES_DIR);
  if (!existsSync(dir)) return [CLAUDE_ALWAYS_FILE];
  const scoped = readdirSync(dir)
    .filter((f) => f.startsWith(SCOPED_PREFIX) && f.endsWith(".md"))
    .map((f) => `${CLAUDE_RULES_DIR}/${f}`);
  return [CLAUDE_ALWAYS_FILE, ...scoped];
}

export interface ClaudeRulesOutcome extends WriteOutcome {
  conventions: number;
  scoped: number;
}

export function exportClaudeRules(items: readonly Item[], root: string, opts: { check?: boolean; now?: number } = {}): ClaudeRulesOutcome {
  const now = opts.now ?? Date.now();
  const files = renderClaudeRules(items, now);
  const out = writeRuleFiles(root, files, ownedClaudeRules(root), opts.check ?? false);
  return { ...out, conventions: liveOfKind(items, "convention", now).length, scoped: files.length - 1 };
}
