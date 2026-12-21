import { runClaudeCodeTap, type HookPayload, type TapDeps } from "../claude-code/tap.js";

// Kiro powers run hooks in the Agent Plugins shape: the same event names and input fields as
// Claude Code (hook_event_name, session_id, cwd, prompt, tool_name, tool_input), one JSON object
// back with snake_case keys. No transcript path arrives, so the Stop hook counts the reply and
// flushes but cannot capture its text; prompts are captured from UserPromptSubmit.
export type KiroHookPayload = HookPayload;

interface ClaudeCodeAnswer {
  hookSpecificOutput?: { additionalContext?: string; permissionDecision?: string; permissionDecisionReason?: string };
}

export async function runKiroTap(payload: KiroHookPayload, deps: TapDeps): Promise<string> {
  const raw = await runClaudeCodeTap(payload, { ...deps, harness: deps.harness ?? "kiro" });
  const answer = JSON.parse(raw) as ClaudeCodeAnswer;
  const out: Record<string, unknown> = {};
  const specific = answer.hookSpecificOutput;
  if (specific?.permissionDecision === "deny") {
    out.decision = "deny";
    out.reason = specific.permissionDecisionReason ?? "";
  }
  if (specific?.additionalContext) out.additional_context = specific.additionalContext;
  return JSON.stringify(out);
}
