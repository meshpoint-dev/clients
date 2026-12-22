import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import type { Check } from "./doctor.js";
import type { Harness } from "./detect.js";

// Folder trust per harness, read from disk, for hooks installed in a repository's own files.
// Codex skips every project-scoped .codex/ layer until the project is trusted
// (learn.chatgpt.com/docs/config-file/config-reference, `projects`), and runs a hook only once its
// definition was reviewed (`hooks.state`, keyed by hooks.json path, event and index). Cursor runs
// project hooks only in a trusted workspace (VS Code workspace trust, `content.trust.model.key` in
// the global state store). Antigravity's Restricted Mode blocks workspace hooks.json; the CLI keeps
// its trusted folders in settings.json, the App's store is undocumented. Claude Code and OpenCode
// run hooks and plugins before trust, so they have no check here. (Facts gathered 2026-12-21.)

export interface TrustOptions {
  root: string;
  home: string;
  env: NodeJS.ProcessEnv;
  read?: (file: string) => string | null;
}

function readText(file: string): string | null {
  try {
    return readFileSync(file, "utf8");
  } catch {
    return null;
  }
}

// A folder is covered by an entry for itself or for an ancestor.
function covers(entry: string, root: string): boolean {
  const rel = path.relative(entry, root);
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

export function codexTrust(opts: TrustOptions): Check {
  const read = opts.read ?? readText;
  const file = path.join(opts.env.CODEX_HOME || path.join(opts.home, ".codex"), "config.toml");
  const text = read(file);
  if (text === null) return { id: "trust:codex", status: "info", detail: `${file} not found; Codex asks about trust on its first start in this folder` };
  const trusted: string[] = [];
  const re = /^\[projects\."((?:[^"\\]|\\.)*)"\]\s*\n(?:[^[]*?)^\s*trust_level\s*=\s*"trusted"/gms;
  for (const m of text.matchAll(re)) trusted.push(m[1]!.replace(/\\(.)/g, "$1"));
  // Codex keys trust by the project root itself, so an entry for a parent folder does not count.
  const entry = trusted.find((t) => path.resolve(t) === path.resolve(opts.root));
  if (!entry) return { id: "trust:codex", status: "fail", detail: `Codex does not trust ${opts.root} itself, so .codex/hooks.json never loads; run codex --trust in the repo` };
  const hooksFile = path.join(opts.root, ".codex", "hooks.json");
  const reviewed = text.includes(`[hooks.state."${hooksFile}:`);
  return reviewed
    ? { id: "trust:codex", status: "ok", detail: `trusted (projects entry ${entry}), hook definitions reviewed` }
    : { id: "trust:codex", status: "fail", detail: `trusted (projects entry ${entry}) but the hook definitions in .codex/hooks.json await review; run /hooks in Codex once` };
}

// The VS Code global state store is SQLite; the trust record is one JSON value inside it, so a text
// scan for this folder's entry is enough to tell trusted from not.
export function cursorStatePath(home: string, env: NodeJS.ProcessEnv): string {
  if (process.platform === "darwin") return path.join(home, "Library", "Application Support", "Cursor", "User", "globalStorage", "state.vscdb");
  if (process.platform === "win32") return path.join(env.APPDATA || path.join(home, "AppData", "Roaming"), "Cursor", "User", "globalStorage", "state.vscdb");
  return path.join(env.XDG_CONFIG_HOME || path.join(home, ".config"), "Cursor", "User", "globalStorage", "state.vscdb");
}

export function cursorTrust(opts: TrustOptions): Check {
  const file = cursorStatePath(opts.home, opts.env);
  if (!existsSync(file)) return { id: "trust:cursor", status: "info", detail: `${file} not found; Cursor asks about workspace trust when the folder opens` };
  let bytes: string;
  try {
    bytes = readFileSync(file, "latin1");
  } catch {
    return { id: "trust:cursor", status: "info", detail: `could not read ${file}` };
  }
  const re = /\{"uri":\{[^{}]*"path":"((?:[^"\\]|\\.)*)"[^{}]*\},"trusted":(true|false)\}/g;
  let found: boolean | null = null;
  for (const m of bytes.matchAll(re)) {
    const entry = JSON.parse(`"${m[1]}"`) as string;
    if (covers(entry, opts.root)) found = m[2] === "true" || (found ?? false);
  }
  if (found === true) return { id: "trust:cursor", status: "ok", detail: "workspace trusted" };
  return { id: "trust:cursor", status: "fail", detail: `Cursor does not trust ${opts.root} as a workspace, so .cursor/hooks.json never runs; open the folder and choose Trust (Manage Workspace Trust)` };
}

export function antigravityTrust(opts: TrustOptions): Check {
  const read = opts.read ?? readText;
  const file = path.join(opts.home, ".gemini", "antigravity-cli", "settings.json");
  const text = read(file);
  if (text === null) return { id: "trust:antigravity", status: "info", detail: "the Antigravity App keeps workspace trust in its own store; if hooks do not run, trust the folder under Settings > Projects" };
  let list: unknown;
  try {
    list = (JSON.parse(text) as { trustedWorkspaces?: unknown }).trustedWorkspaces;
  } catch {
    return { id: "trust:antigravity", status: "info", detail: `could not parse ${file}` };
  }
  const trusted = Array.isArray(list) ? list.filter((v): v is string => typeof v === "string") : [];
  if (trusted.some((t) => covers(t, opts.root))) return { id: "trust:antigravity", status: "ok", detail: "workspace trusted (CLI)" };
  return { id: "trust:antigravity", status: "fail", detail: `the Antigravity CLI does not trust ${opts.root}, so .agents/hooks.json never loads; accept the workspace trust prompt on its next start, or add the folder to trustedWorkspaces in ${file}` };
}

const CHECKS: Partial<Record<Harness, (opts: TrustOptions) => Check>> = { codex: codexTrust, cursor: cursorTrust, antigravity: antigravityTrust };

// One check per harness whose hooks live in the repository and that gates them on trust.
export function trustChecks(harnesses: readonly Harness[], opts: TrustOptions): Check[] {
  return harnesses.flatMap((h) => {
    const check = CHECKS[h];
    return check ? [check(opts)] : [];
  });
}
