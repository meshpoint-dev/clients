// `meshpoint doctor --hooks`: one synthetic SessionStart through each installed hook, run exactly
// the way the harness runs it (the command string from its hooks file, through sh, the payload on
// stdin), with the answer checked against that harness's protocol. A harness that rejects a hook
// answer does so silently; this makes the answer visible.
import { spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import type { Harness } from "./detect.js";
import type { Check } from "./doctor.js";

export interface ReplayRun {
  code: number | null;
  stdout: string;
  stderr: string;
  ms: number;
}

export type Runner = (command: string, stdin: string, cwd: string) => Promise<ReplayRun>;

const REPLAY_TIMEOUT_MS = 30_000;

export const runInShell: Runner = (command, stdin, cwd) =>
  new Promise((resolve) => {
    const started = Date.now();
    const child = spawn("sh", ["-c", command], { cwd, stdio: ["pipe", "pipe", "pipe"], env: process.env });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (c: Buffer) => (stdout += c.toString()));
    child.stderr.on("data", (c: Buffer) => (stderr += c.toString()));
    const timer = setTimeout(() => child.kill("SIGKILL"), REPLAY_TIMEOUT_MS);
    child.on("close", (code) => {
      clearTimeout(timer);
      resolve({ code, stdout, stderr, ms: Date.now() - started });
    });
    child.stdin.end(stdin);
  });

type Rec = Record<string, unknown>;
const isRec = (v: unknown): v is Rec => typeof v === "object" && v !== null && !Array.isArray(v);
const isTap = (v: unknown): v is string => typeof v === "string" && (v.startsWith("meshpoint tap ") || v.startsWith("meshpoint-tap "));

// The session-start command the harness would run, read from its hooks file. Null when the file
// holds no meshpoint hook for that event.
export function sessionStartCommand(harness: Harness, hookPath: string): string | null {
  let file: unknown;
  try {
    file = JSON.parse(readFileSync(hookPath, "utf8"));
  } catch {
    return null;
  }
  if (!isRec(file)) return null;
  switch (harness) {
    case "claude-code":
    case "codex": {
      const hooks = isRec(file.hooks) ? file.hooks.SessionStart : undefined;
      for (const group of Array.isArray(hooks) ? hooks : []) {
        for (const h of isRec(group) && Array.isArray(group.hooks) ? group.hooks : []) if (isRec(h) && isTap(h.command)) return h.command;
      }
      return null;
    }
    case "cursor": {
      const hooks = isRec(file.hooks) ? file.hooks.sessionStart : undefined;
      for (const h of Array.isArray(hooks) ? hooks : []) if (isRec(h) && isTap(h.command)) return h.command;
      return null;
    }
    case "antigravity": {
      const group = file.meshpoint;
      const hooks = isRec(group) ? group.SessionStart : undefined;
      for (const h of Array.isArray(hooks) ? hooks : []) if (isRec(h) && isTap(h.command)) return h.command;
      return null;
    }
    default:
      return null;
  }
}

// What the harness sends at session start, with the fields the tap reads.
export function sessionStartPayload(harness: Harness, root: string, session: string): string {
  switch (harness) {
    case "cursor":
      return JSON.stringify({ hook_event_name: "sessionStart", conversation_id: session, session_id: session, workspace_roots: [root], transcript_path: null });
    case "antigravity":
      return JSON.stringify({ conversationId: session, workspacePaths: [root] });
    default:
      return JSON.stringify({ hook_event_name: "SessionStart", session_id: session, cwd: root, source: "startup" });
  }
}

// The answer's shape against the harness's protocol: the context text when the answer carries
// one, "" for a valid empty answer, null when the shape is wrong.
export function contextOf(harness: Harness, answer: unknown): string | null {
  if (!isRec(answer)) return null;
  if (Object.keys(answer).length === 0) return "";
  switch (harness) {
    case "claude-code":
    case "codex": {
      const out = answer.hookSpecificOutput;
      return isRec(out) && out.hookEventName === "SessionStart" && typeof out.additionalContext === "string" ? out.additionalContext : null;
    }
    case "cursor":
      return typeof answer.additional_context === "string" ? answer.additional_context : null;
    case "antigravity": {
      const step = Array.isArray(answer.injectSteps) ? answer.injectSteps[0] : undefined;
      const msg = isRec(step) && isRec(step.systemMessage) ? step.systemMessage.systemMessage : undefined;
      return typeof msg === "string" ? msg : null;
    }
    default:
      return null;
  }
}

export interface ReplayTarget {
  harness: Harness;
  hookPath: string;
}

export async function replaySessionStart(target: ReplayTarget, root: string, run: Runner = runInShell, now = Date.now()): Promise<Check> {
  const id = `replay:${target.harness}`;
  const command = sessionStartCommand(target.harness, target.hookPath);
  if (command === null) {
    const plugin = target.harness === "pi" || target.harness === "opencode" || target.harness === "openclaw";
    return { id, status: "info", detail: plugin ? `${target.harness} runs the CLI from its plugin; no hook command to replay` : `no meshpoint SessionStart hook in ${target.hookPath}` };
  }
  const out = await run(command, sessionStartPayload(target.harness, root, `doctor-${now}`), root);
  const where = `${command} from ${target.hookPath}`;
  if (out.code === 127) return { id, status: "fail", detail: `${where}: command not found; the harness runs it through sh, so meshpoint must be on that PATH` };
  if (out.code !== 0) return { id, status: "fail", detail: `${where}: exit ${out.code ?? "killed"}${out.stderr.trim() ? `, stderr: ${out.stderr.trim().split("\n")[0]}` : ""}` };
  let answer: unknown;
  try {
    answer = JSON.parse(out.stdout);
  } catch {
    return { id, status: "fail", detail: `${where}: answer is not JSON: ${out.stdout.trim().slice(0, 80) || "(empty)"}` };
  }
  const context = contextOf(target.harness, answer);
  if (context === null) return { id, status: "fail", detail: `${where}: answer has the wrong shape for ${target.harness}: ${out.stdout.trim().slice(0, 80)}` };
  const shape = context === "" ? "empty answer {} (no items to recall for this branch)" : `context of ${context.length.toLocaleString("en-US")} chars${/^Budget: (\d+) item/m.test(context) ? `, ${/^Budget: (\d+) item/m.exec(context)![1]} items` : ""}`;
  return { id, status: "ok", detail: `${where}: exit 0 in ${out.ms} ms, ${shape}` };
}
