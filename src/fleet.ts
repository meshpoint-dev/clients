import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { installTapHooks, MANAGED_EVENTS, TAP_COMMAND, type ClaudeCodeSettings } from "./claude-code/settings.js";
import { SKILL_MD } from "./claude-code/skill.js";
import { projectSettingsPath, type RepoContext } from "./config.js";

// Fleet rollout: an administrator installs the hooks once for every machine (Claude Code managed
// settings) and each repository opts in by committing .meshpoint.json at its root. The tap flag
// below makes the hooks answer "nothing" everywhere else, so a fleet-wide hook stays project-scoped.
export const IF_PROJECT_FILE_FLAG = "--if-project-file";

// The hooks block for managed-settings.json: the same events, matchers and timeouts that
// `meshpoint connect claude-code` installs, with the opt-in flag on the command.
export function managedClaudeCodeSettings(): ClaudeCodeSettings {
  return installTapHooks({}, { command: `${TAP_COMMAND} ${IF_PROJECT_FILE_FLAG}`, events: MANAGED_EVENTS });
}

// The checkpoint skill, for the managed skills directory next to managed-settings.json.
export function fleetSkill(): string {
  return SKILL_MD;
}

// Kiro powers (Agent Plugins 1.1.0): plugin.json, hooks.json whose handlers run the tap with the
// opt-in flag, and the skill. Hooks arrive on stdin in the Claude Code shape; `meshpoint tap kiro`
// answers in the plugin shape. Kiro's PostToolUse carries no file text to check, so it is left out.
export const KIRO_POWER_EVENTS = ["SessionStart", "UserPromptSubmit", "PreToolUse", "Stop"] as const;

export function kiroPowerFiles(): Record<string, string> {
  const handler = { command: "meshpoint", args: ["tap", "kiro", IF_PROJECT_FILE_FLAG] };
  const hooks = Object.fromEntries(KIRO_POWER_EVENTS.map((e) => [e, [handler]]));
  return {
    "plugin.json": `${JSON.stringify({ $schema: "https://agent-plugins.org/schemas/1.1.0/plugin.schema.json", name: "meshpoint", version: "1.0.0", description: "Team memory for coding agents: items at session start, notices at the point of edit, checkpoints.", keywords: ["memory", "team", "meshpoint"] }, null, 2)}\n`,
    "hooks.json": `${JSON.stringify({ $schema: "https://agent-plugins.org/schemas/1.1.0/hooks.schema.json", hooks }, null, 2)}\n`,
    "skills/meshpoint/SKILL.md": SKILL_MD,
  };
}

export function writeKiroPower(dir: string): string[] {
  const written: string[] = [];
  for (const [rel, text] of Object.entries(kiroPowerFiles())) {
    const file = path.join(dir, rel);
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(file, text);
    written.push(file);
  }
  return written;
}

// Wraps a repository resolver so a checkout without .meshpoint.json at its root is not a project.
export function onlyMarkedRepos(resolve: (cwd: string) => RepoContext | null): (cwd: string) => RepoContext | null {
  return (cwd) => {
    const repo = resolve(cwd);
    return repo && existsSync(projectSettingsPath(repo.root)) ? repo : null;
  };
}
