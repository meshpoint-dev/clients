#!/usr/bin/env node
import { randomUUID } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { connectAntigravity } from "./antigravity/connect.js";
import { runAntigravityTap, type AntigravityHookPayload } from "./antigravity/tap.js";
import { connectClaudeCode } from "./claude-code/connect.js";
import { runClaudeCodeTap, type HookPayload } from "./claude-code/tap.js";
import { connectCodex } from "./codex/connect.js";
import { parseCodexTranscript } from "./codex/transcript.js";
import { connectCursor } from "./cursor/connect.js";
import { runCursorTap, type CursorHookPayload } from "./cursor/tap.js";
import { connectOpenclaw } from "./openclaw/connect.js";
import { connectOpencode } from "./opencode/connect.js";
import { ReplyLog, runOpenclawTap, type OpenclawEvent } from "./openclaw/tap.js";
import { connectPi } from "./pi/connect.js";
import { defaultBranch, gateBlockingChecks, listFiles, renderCheck, renderGate, runCheck } from "./check.js";
import { Checkpoints } from "./checkpoints.js";
import { fleetSkill, IF_PROJECT_FILE_FLAG, managedClaudeCodeSettings, onlyMarkedRepos, writeKiroPower } from "./fleet.js";
import { runKiroTap } from "./kiro/tap.js";
import { configPath, deleteConfig, isVerbosity, loadConfig, PROJECT_SETTINGS_FILE, repoContext, resolveVerbosity, saveConfig, spoolDir, stateDir, VERBOSITIES, writeProjectSettings, type Config } from "./config.js";
import { SessionCache } from "./context.js";
import { localChecks, Tap } from "./tap.js";
import { Touched } from "./touched.js";
import { Health } from "./health.js";
import { MeshpointError } from "@meshpoint/sdk";
import { api, ApiError, canOpenBrowser, deviceLogin, freshConfig, login } from "./control.js";
import { detectHarnesses, renderDetected } from "./detect.js";
import { renderDoctor, runDoctor } from "./doctor.js";
import { claimItems, releaseItems, renderClaimReceipt, renderWho, whoPath, blameItem, branchItems, confirmItems, type ItemScope, meContext, orgContext, parseItemArgs, parseItems, putItems, renderBlame, renderReceipt, renderWhy, retractItems, upstreamContext, whyPath } from "./items.js";
import { ackInbox, InboxLog, listInbox, listMembers, renderInbox, renderMembers, renderSendResult, sendMessage } from "./inbox.js";
import { executeHandoff, findTranscript, Handoffs, renderHandoff, renderNow, renderTaken, takeHandoff, type ArmMark } from "./handoff.js";
import { spawnHandoffProcess } from "./handoff-process.js";
import { liveTestEvidence } from "./changes.js";
import { installRelay, readClaudeSessions, claudeSessionsDir, Relay, RelayPending, RELAY_SCAN_MS, relayState, renderRelayStatus, uninstallRelay } from "./relay.js";
import { MergeForecast } from "./forecast.js";
import { clearRex, notifyRex, rexPane } from "./rex.js";
import { hostname } from "node:os";
import { createInterface } from "node:readline";
import { MeshpointClient } from "@meshpoint/sdk";
import { importOffer } from "./import/offer.js";
import { applyProposalFile, DEFAULT_SINCE_DAYS, importSessions } from "./import/run.js";
import { AGENTS_FILE, exportConventions, exportOrgBlock, hasBlock, writeContext } from "./agents-md.js";
import { exportClaudeRules } from "./export/claude.js";
import { exportClaudeMemory } from "./export/claude-memory.js";
import { exportKiroMemories } from "./export/kiro.js";
import { exportMe } from "./export/me.js";
import { exportReview, REVIEW_FILE } from "./export/review.js";
import { exportRules, RULE_TARGETS, TARGET_DIRS, type RuleTarget } from "./export/rules.js";
import { connectMcp } from "./mcp/connect.js";
import { McpServer } from "./mcp/server.js";
import { MCP_INSTRUCTIONS, MCP_SERVER_NAME, meshpointTools } from "./mcp/tools.js";
import { detectRunner, type RunnerName } from "./import/runner.js";
import { Spool } from "./spool.js";

const IMPORT_USAGE = `  import sessions [--since <days>] [--all-repos] [--with-turns] [--apply | --propose] [--yes] [--fresh]
                 [--runner claude|codex] [--model <m>] [--min-turns <n>] [--from <items.json>] [--help]
                                           read this machine's harness transcripts (Claude Code, Codex, pi,
                                           opencode, Antigravity, Cursor) for the current repo and the last
                                           90 days, distill them into items with your own agent CLI, and
                                           write a proposal + report under ~/.local/state/meshpoint/import/.
                                           Every item carries a verbatim transcript quote as evidence;
                                           items without one are dropped. Per-session results are cached
                                           there too, so a rerun only distills new or changed sessions
                                           (--fresh ignores the cache). Items from a branch that is gone or
                                           already merged land on the default branch.
                                           Nothing is uploaded without --apply; older than 90 days or
                                           --all-repos asks first (--yes skips). --with-turns also uploads
                                           the last 30 days of turns as sessions. Review the saved
                                           items.json, delete or edit entries, then upload exactly that
                                           file with --apply --from <items.json>; or --propose sends the
                                           proposal to the console, where it is reviewed and applied.
`;

const USAGE = `meshpoint <command>

  login [--base-url <url>] [--agent <name>] [--org <id>] [--device | --browser]
                                           log in; stores tokens in ${configPath()}
                                           (default base url: https://api.meshpoint.dev). Opens a browser
                                           when one can run, else prints a code to approve in the console;
                                           --device or --browser forces one flow
  login --base-url <url> --token <token>   store a pasted agent token instead
  logout                                   end the session and delete the stored tokens
  whoami                                   account, org and role for the stored token
  status                                   show config and the project for the current directory
  fleet claude-code                        print the hooks block for Claude Code managed settings:
                                           the connect entries with ${IF_PROJECT_FILE_FLAG}, so the fleet-wide
                                           hooks run only in repositories that commit ${PROJECT_SETTINGS_FILE}
  fleet skill                              print the checkpoint skill for the managed skills directory
  fleet kiro --dir <power dir>             write a Kiro power (plugin.json, hooks.json, the skill) whose
                                           hooks run meshpoint tap kiro ${IF_PROJECT_FILE_FLAG}
  config get verbosity                     the effective hook verbosity and where it comes from
  config set verbosity <quiet|normal>      write ${PROJECT_SETTINGS_FILE} at the repository root (commit it;
                                           it wins over the user config); --user writes the login
                                           config instead. quiet (default): the agent says nothing
                                           about a checkpoint; normal: one line. No level blocks a Stop
  --version                                print the installed version
  doctor [--json] [--hooks]                check login, repo, connected harnesses, last capture, spool;
                                           exits 1 when something is wrong. --hooks also sends one
                                           synthetic SessionStart through each installed hook, the way
                                           the harness runs it, and checks the answer's shape
  org                                      org, members and key ids
  org invite <email> [--role <role>]       invite by email (admins and owners; member, admin or owner;
                                           default member, admin and owner by owners only)
  org invites                              pending invites (admins and owners)
  org remove <user-id>                     remove a member and revoke their sessions (admins and owners)
  org role <user-id> <role>                set a member's role to member, admin or owner (owners only)
  org sessions                             logged-in agents (own; all for admins and owners)
  org revoke <session-id>                  revoke a session
  org rotate-key [--revoke-sessions]       rotate the org signing key (admins and owners)
  org projects                             projects recorded for the org
  connect [--json]                         list the harnesses on this machine and whether each is connected
  connect <harness> [--project <dir>] [--remove]
                                           install (or remove) the hooks and checkpoint skill for one harness
                                           in your user config, so every repo is covered; --project <dir>
                                           writes into that repo instead. Harnesses and their files:
    claude-code                            ~/.claude/settings.json + ~/.claude/skills/meshpoint
                                           (--project: <dir>/.claude/)
    codex                                  ~/.codex/{hooks.json,rules/meshpoint.rules} + ~/.agents/skills/meshpoint
                                           (--project: <dir>/.codex, <dir>/.agents)
    cursor                                 ~/.cursor/{hooks.json,skills/meshpoint} (--project: <dir>/.cursor)
    antigravity                            ~/.gemini/config/{hooks.json,skills/meshpoint}
                                           (--project: <dir>/.agents)
    pi [--pi-dir <dir>]                    <dir>/extensions/meshpoint.js + <dir>/skills/meshpoint
                                           (default dir: $PI_CODING_AGENT_DIR or ~/.pi/agent)
    opencode [--config-dir <dir>]          <dir>/plugins/meshpoint.js + <dir>/skills/meshpoint
                                           (default dir: ~/.config/opencode)
    openclaw                               hook pack installed through 'openclaw plugins install'
    mcp                                    prints where MCP clients take the server; --project <dir>
                                           writes <dir>/.mcp.json (Claude Code project scope, VS Code
                                           with Copilot)
  mcp [--cwd <dir>]                        stdio MCP server for clients without a hook: tools for recall,
                                           file context and item writes; the repository is the working
                                           directory
  items put [--org | --me | --package <name[@range]>] [--json]
            --item <kind> <title> <body> [--key <slot>] [--supersedes <id>[,<id>]]
            [--check <glob> <pattern> [--block]] [--applies <glob>] [--anchor <path>:<text>] [--item ...]
            [--block-anyway]
  items put --file <path> | items put < items.json
                                           prints a receipt: each item with its id, what was superseded,
                                           what is held for review (--json for the raw answer)
                                           write items for the current repo and branch; the file or
                                           stdin form takes a JSON array of {kind, title, body, key?,
                                           supersedes?, check?}; a check makes the edit hook warn when
                                           a change to a file matching glob contains the pattern;
                                           --block (admins) makes it deny the edit in Claude Code,
                                           after a dry run over the checkout: a rule the code already
                                           breaks in more than 10 files or 25 places is written as a
                                           warning instead, unless --block-anyway is given;
                                           backticked identifiers in the text pin the item to the
                                           files it names (stale when the text is gone, ? when its
                                           line changed); --anchor pins a quote the text lacks
                                           --source human|test|peer after an --item says where it came
                                           from (default agent, your own observation): a person said it,
                                           you ran something (--evidence '<command> -> <result>' required),
                                           or a teammate's word you did not verify (held for review)
  items retract [--org | --package <name>] <id>...
                                           retract items on the current branch; an id may be a prefix
                                           --org on put and retract: the organization scope, items that
                                           reach every repository's session start (admins and owners)
                                           --me on put: your personal memory, items about how you work
                                           that reach your own session start in every repository and
                                           harness and nobody else's; retract takes their ids as usual
                                           --package on put and retract: upstream memory for one npm
                                           package; a range (hono@'>=4 <5') limits the items to the
                                           versions it names; they reach every checkout whose lockfile
                                           resolves the package inside it (admins and owners)
  items confirm <id>...                    confirm items on the current branch (counts toward their rank)
  why <path> [--json]                      the branch's items about one file: those that name it, then
                                           those written while it was being edited
  send [--agent] [--wake] @<handle> <text> message a teammate's running agent, in whatever harness and
                                           machine they use (Team and Pro); it lands within a tool call
                                           on a working session on this project, else at their next
                                           session start. --agent marks a message sent by your agent;
                                           --wake has their relay push it into an idle Claude Code
                                           session at once instead of waiting for its next prompt
  inbox [--sent] [--all] [--json]          messages you received on this project with their receipts,
                                           or those you sent (--all: every member's, admins and owners)
  inbox ack <id>...                        mark received messages read (ids or their first 8 characters)
  members                                  the organization's members with their handles
  handoff [@<handle>[/<machine>] | @me/<machine>]
          [--title <text>] [--with-untracked] [--now]
                                           hand this checkout's live session to a teammate or to another
                                           of your machines (Team and Pro): its transcript, the commits
                                           not on origin and the uncommitted changes travel encrypted;
                                           untracked files only with --with-untracked, secret-shaped
                                           files never. Moves when the current turn ends (--now: at
                                           once); this session then refuses prompts until continue or
                                           keep. Without a handle: where this checkout's handoff stands
  take <id> [--yes] [--dir <path>] [--as <harness>] [--repo <path>] [--no-rex]
                                           take a handoff into a new worktree next to this clone, on its
                                           branch, resume it natively (same harness) or from a context
                                           packet, and open it in a Rex tab when Rex is here
  keep [<id>]                              take an untaken offer back, or cancel one that is armed
  continue [<id>]                          go on here in a fork after handing the session off
  now [--json]                             the fleet: who is running what, where, in which state; offers
                                           waiting to be taken; claims held
  machine [<label>]                        this machine's label in the fleet (default: the hostname)
  relay [status|run|install|uninstall]     the relay: a user service that holds an inbox socket for each
                                           live Claude Code session here and writes a message into the
                                           session's own socket (read between tool calls; a handoff offer
                                           wakes an idle session). install writes a systemd user unit or
                                           launchd agent and starts it; without it hooks deliver as before
  claim [--session <id>] <id>...           hold todo or status items for this session: a teammate about
                                           to edit a file they name hears who is on it and why; a claim
                                           lapses after two idle hours or when the item is retracted or
                                           superseded. --claim on items put holds the items just written
  release <id>...                          end claims you hold (admins and owners may release anyone's)
  who [<path>] [--json]                    the project's live claims, or those covering a file or folder
  blame <id> [--json]                      one item's provenance: who wrote it, from which agent, when, at
                                           which commit; refs, state, confirmations, check. Id may be a prefix
  check [--branch <name>] [--changed <ref>] [--json] [<path>...]
                                           run the branch's convention checks over the tracked files
                                           (or those changed since <ref>, or under the paths given);
                                           one line per match, exit 1 when anything matches. On a
                                           detached HEAD the remote's default branch supplies the checks
  context write [--file <path>]            write the session-start context (team knowledge, verification
                                           marks, teammates) as a marked block in AGENTS.md for a checkout
                                           without hooks: CI jobs and cloud agents. Not for committing
  export agents [--file <path>] [--check]  write the branch's conventions as a marked block in AGENTS.md
                [--org [--generate]]       --org writes the organization's team-wide block instead (any
                                           path; --generate asks the platform for a fresh one first)
                                           (or --file, repo-relative) for agents that read that file
                                           without a hook; the block is the only part touched, rerun to
                                           refresh. --check exits 1 when the block is out of date
  export claude | cursor | copilot | antigravity | kiro | junie [--check]
                                           write the branch's conventions and file gotchas as that
                                           harness's own rule files (.claude/rules/meshpoint*.md,
                                           .cursor/rules/meshpoint*.mdc, .github/instructions/,
                                           .agents/rules/, .kiro/steering/, .junie/rules/), owned by
                                           Meshpoint, to commit. For Claude Code every item that
                                           names files gets its own rule file with paths: front
                                           matter, loaded when a matching file is read or edited
  export review [--check]                  write the conventions and file gotchas as review
                                           instructions in a marked block in REVIEW.md, read by
                                           Claude Code /code-review and Code Review
  export me [--check]                      write your personal items into the harness files on this
                                           machine that load in every repository: ~/.claude/rules/
                                           meshpoint-me.md and a marked block in ~/.codex/AGENTS.md
                                           (each only where the harness directory exists); for
                                           sessions without the hook, cloud agents excepted
  export claude-memory [--check]           write the branch's durable items as notes in Claude Code's
                                           auto-memory directory for this repository (machine-local;
                                           Codex /import reads the same directory)
  export kiro-memory [--file <path>] [--check]
                                           write a Kiro memory import file (.jsonl) for /memories import
  export all [--check]                     refresh AGENTS.md, every rule target whose directory the
                                           repository already has, and REVIEW.md when it exists
${IMPORT_USAGE}  tap claude-code | codex | cursor | antigravity [<event>] | openclaw
                                           hook entry point; reads one hook payload on stdin
`;


const TAP_HARNESSES = new Set(["claude-code", "codex", "cursor", "antigravity", "openclaw", "kiro"]);

function readOrNull(file: string): string | null {
  try {
    return readFileSync(file, "utf8");
  } catch {
    return null;
  }
}

function machineLabel(config: Config): string {
  return config.machine ?? hostname();
}

function handoffDeps(config: Config, handoffs: Handoffs) {
  return { config, machine: machineLabel(config), handoffs, workDir: path.join(stateDir(), "handoffs", "work", randomUUID()) };
}

// Fleet and handoff reads need a client; outside a checkout the project is a placeholder.
function fleetClient(config: Config, repo: { project: string; branch: string } | null): MeshpointClient {
  return new MeshpointClient({ baseUrl: config.baseUrl, token: config.token, project: repo?.project ?? "_", branch: repo?.branch ?? "_" });
}

function flag(args: string[], name: string): string | undefined {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : undefined;
}

function installedVersion(): string {
  return (JSON.parse(readFileSync(fileURLToPath(new URL("../package.json", import.meta.url)), "utf8")) as { version: string }).version;
}

const DEFAULT_BASE_URL = "https://api.meshpoint.dev";

interface OrgAgentsDoc {
  status: "running" | "ready" | "failed";
  markdown: string;
  rules: number;
  items_used: number;
  projects: number;
  generated_at: number | null;
  error: string;
}

const ORG_AGENTS_WAIT_MS = 180_000;
const ORG_AGENTS_POLL_MS = 3_000;

// The organization's team-wide block, ready. With `generate` a fresh generation is started first (a
// run already in progress is joined) and waited for; without one the last generated block is used.
async function orgAgentsDoc(config: Config, generate: boolean): Promise<OrgAgentsDoc> {
  const get = () => api<{ doc: OrgAgentsDoc | null }>(config.baseUrl, "GET", "/v1/org/agents-md", { token: config.token }).then((r) => r.doc);
  if (generate) {
    try {
      await api(config.baseUrl, "POST", "/v1/org/agents-md", { token: config.token, body: {} });
    } catch (err) {
      if (!(err instanceof ApiError && err.status === 409)) throw err;
    }
  }
  let doc = await get();
  if (!doc) throw new Error("no team-wide AGENTS.md yet; run meshpoint export agents --org --generate (admin or owner), or press Generate on the Org page");
  const until = Date.now() + ORG_AGENTS_WAIT_MS;
  while (doc.status === "running") {
    if (Date.now() > until) throw new Error("the generation is still running; try again in a minute");
    await new Promise((r) => setTimeout(r, ORG_AGENTS_POLL_MS));
    doc = (await get()) ?? doc;
  }
  if (doc.status === "failed") throw new Error(`the last generation failed: ${doc.error || "unknown error"}; run with --generate to try again`);
  return doc;
}

async function requireConfig(): Promise<Config> {
  const config = loadConfig();
  if (!config) throw new Error(`not logged in; run meshpoint login (${configPath()})`);
  return freshConfig(config);
}

// A 401 on a stored session token means the org key rotated or the token was revoked early:
// refresh once and retry before giving up.
async function withAuth<T>(config: Config, fn: (c: Config) => Promise<T>): Promise<T> {
  try {
    return await fn(config);
  } catch (err) {
    const status = err instanceof ApiError || err instanceof MeshpointError ? err.status : 0;
    if (status !== 401 || !config.refresh) throw err;
    return fn(await freshConfig(config, { force: true }));
  }
}

async function orgCommand(args: string[], config: Config): Promise<unknown> {
  const call = (method: string, path: string, body?: unknown) => api(config.baseUrl, method, path, { token: config.token, ...(body === undefined ? {} : { body }) });
  switch (args[0]) {
    case undefined:
      return call("GET", "/v1/org");
    case "invite": {
      if (!args[1]) throw new Error("org invite needs an email");
      const at = args.indexOf("--role");
      return call("POST", "/v1/org/invites", { email: args[1], role: at === -1 ? "member" : args[at + 1] });
    }
    case "invites":
      return call("GET", "/v1/org/invites");
    case "remove": {
      if (!args[1]) throw new Error("org remove needs a user id");
      return call("DELETE", `/v1/org/members/${encodeURIComponent(args[1])}`);
    }
    case "role": {
      if (!args[1] || !args[2]) throw new Error("org role needs a user id and a role");
      return call("PATCH", `/v1/org/members/${encodeURIComponent(args[1])}`, { role: args[2] });
    }
    case "sessions":
      return call("GET", "/v1/org/sessions");
    case "revoke": {
      if (!args[1]) throw new Error("org revoke needs a session id");
      return call("POST", "/v1/org/sessions/revoke", { id: args[1] });
    }
    case "rotate-key":
      return call("POST", "/v1/org/keys/rotate", { revoke_sessions: args.includes("--revoke-sessions") });
    case "projects":
      return call("GET", "/v1/org/projects");
    default:
      throw new Error("org supports: invite, invites, remove, role, sessions, revoke, rotate-key, projects");
  }
}

async function readStdin(): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as Uint8Array));
  return Buffer.concat(chunks).toString("utf8");
}

async function main(argv: string[]): Promise<number> {
  const [cmd, ...rest] = argv;
  switch (cmd) {
    case "--version":
    case "-v":
    case "version": {
      process.stdout.write(`${installedVersion()}\n`);
      return 0;
    }
    case "login": {
      const baseUrl = flag(rest, "--base-url") ?? DEFAULT_BASE_URL;
      const token = flag(rest, "--token");
      if (token) {
        console.log(`saved ${saveConfig({ baseUrl, token })}`);
        return 0;
      }
      const agent = flag(rest, "--agent");
      const org = flag(rest, "--org");
      const useDevice = rest.includes("--device") || (!rest.includes("--browser") && !canOpenBrowser());
      const config = useDevice
        ? await deviceLogin({ baseUrl, ...(agent ? { agent } : {}), log: (line) => console.log(line) })
        : await login({ baseUrl, ...(agent ? { agent } : {}), ...(org ? { org } : {}), log: (line) => console.error(line) });
      console.log(`logged in as ${config.email} (org ${config.orgName}); saved ${saveConfig(config)}`);
      return 0;
    }
    case "logout": {
      const config = loadConfig();
      if (config?.refresh) await api(config.baseUrl, "POST", "/v1/auth/logout", { body: { refresh: config.refresh } }).catch(() => undefined);
      deleteConfig();
      console.log(`removed ${configPath()}`);
      return 0;
    }
    case "whoami": {
      const config = await requireConfig();
      console.log(JSON.stringify(await withAuth(config, (c) => api(c.baseUrl, "GET", "/v1/me", { token: c.token })), null, 2));
      return 0;
    }
    case "org": {
      const config = await requireConfig();
      console.log(JSON.stringify(await withAuth(config, (c) => orgCommand(rest, c)), null, 2));
      return 0;
    }
    case "status": {
      const config = loadConfig();
      const repo = repoContext(process.cwd());
      console.log(JSON.stringify({ config: config ? { baseUrl: config.baseUrl, token: "set" } : null, repo }, null, 2));
      return 0;
    }
    case "fleet": {
      if (rest[0] === "claude-code") console.log(JSON.stringify(managedClaudeCodeSettings(), null, 2));
      else if (rest[0] === "skill") process.stdout.write(fleetSkill());
      else if (rest[0] === "kiro") {
        const dir = flag(rest, "--dir");
        if (!dir) throw new Error("fleet kiro needs --dir <power dir>");
        for (const f of writeKiroPower(path.resolve(dir))) console.log(`wrote ${f}`);
      } else throw new Error("fleet takes: claude-code, skill, kiro --dir <power dir>");
      return 0;
    }
    case "config": {
      const [action, key, value] = rest;
      if (key !== "verbosity") throw new Error("config knows one key: verbosity");
      const repo = repoContext(process.cwd());
      if (action === "get") {
        const got = resolveVerbosity(repo?.root ?? null, loadConfig());
        console.log(`${got.value} (${got.source === "project" ? (repo ? path.join(repo.root, PROJECT_SETTINGS_FILE) : PROJECT_SETTINGS_FILE) : got.source === "user" ? configPath() : "default"})`);
        return 0;
      }
      if (action !== "set") throw new Error("config takes get or set");
      if (!isVerbosity(value)) throw new Error(`verbosity is one of: ${VERBOSITIES.join(", ")}`);
      if (rest.includes("--user")) {
        const config = loadConfig();
        if (!config) throw new Error(`not logged in; run meshpoint login first or set verbosity in ${PROJECT_SETTINGS_FILE}`);
        console.log(`verbosity ${value} written to ${saveConfig({ ...config, verbosity: value })}`);
        return 0;
      }
      if (!repo) throw new Error("not inside a git repository with an origin remote; use --user for the login config");
      console.log(`verbosity ${value} written to ${writeProjectSettings(repo.root, { verbosity: value })}; commit it so the team shares it`);
      return 0;
    }
    case "doctor": {
      const report = await runDoctor({ hooks: rest.includes("--hooks") });
      console.log(rest.includes("--json") ? JSON.stringify(report, null, 2) : renderDoctor(report));
      return report.ok ? 0 : 1;
    }
    case "connect": {
      if (rest[0] === undefined || rest[0] === "--json") {
        const rows = detectHarnesses();
        console.log(rest.includes("--json") ? JSON.stringify(rows, null, 2) : renderDetected(rows));
        return 0;
      }
      const project = flag(rest, "--project");
      if (project !== undefined && !path.isAbsolute(project)) throw new Error("--project must be an absolute path");
      const piDir = flag(rest, "--pi-dir");
      if (piDir !== undefined && !path.isAbsolute(piDir)) throw new Error("--pi-dir must be an absolute path");
      const configDir = flag(rest, "--config-dir");
      if (configDir !== undefined && !path.isAbsolute(configDir)) throw new Error("--config-dir must be an absolute path");
      const remove = rest.includes("--remove");
      const inProject = project ? { projectDir: project } : {};
      if (rest[0] === "claude-code") console.log(connectClaudeCode({ remove, ...(project ? { configDir: path.join(project, ".claude") } : {}) }));
      else if (rest[0] === "codex") console.log(connectCodex({ remove, ...inProject }));
      else if (rest[0] === "cursor") console.log(connectCursor({ remove, ...inProject }));
      else if (rest[0] === "antigravity") console.log(connectAntigravity({ remove, ...inProject }));
      else if (rest[0] === "pi") console.log(connectPi({ remove, ...(piDir ? { piDir } : {}) }));
      else if (rest[0] === "openclaw") console.log(connectOpenclaw({ remove }));
      else if (rest[0] === "opencode") console.log(connectOpencode({ remove, ...(configDir ? { configDir } : {}) }));
      else if (rest[0] === "mcp") console.log(connectMcp({ remove, ...inProject }));
      else throw new Error("connect supports: claude-code, codex, cursor, antigravity, pi, opencode, openclaw, mcp");
      if (!remove && rest[0] !== "mcp") {
        // Past sessions for this repository are worth a line; the offer never fails the connect.
        try {
          const repo = repoContext(process.cwd());
          const offer = importOffer({ repo, env: process.env, runner: detectRunner(process.env)?.name ?? null });
          if (offer) console.log(`\n${offer}`);
          if (repo && !hasBlock(repo.root)) console.log(`\nAgents without a hook read ${AGENTS_FILE}: meshpoint export agents writes the team's conventions there.`);
        } catch {
          // unreadable store or no git
        }
      }
      return 0;
    }
    case "why": {
      const target = rest.find((a) => !a.startsWith("--"));
      if (!target) throw new Error("why needs a path");
      const config = await requireConfig();
      const repo = repoContext(process.cwd());
      if (!repo) throw new Error("not inside a git repo with an origin remote");
      const out = await withAuth(config, (c) => whyPath(target, { config: c, repo }));
      console.log(rest.includes("--json") ? JSON.stringify(out) : renderWhy(out));
      return 0;
    }
    case "blame": {
      const prefix = rest.find((a) => !a.startsWith("--"));
      if (!prefix) throw new Error("blame needs an item id or prefix");
      const config = await requireConfig();
      const repo = repoContext(process.cwd());
      if (!repo) throw new Error("not inside a git repo with an origin remote");
      const item = await withAuth(config, (c) => blameItem(prefix, { config: c, repo }));
      console.log(rest.includes("--json") ? JSON.stringify(item) : renderBlame(item));
      return 0;
    }
    case "claim":
    case "release": {
      const ids = rest.filter((a, i) => !a.startsWith("--") && rest[i - 1] !== "--session");
      if (ids.length === 0) throw new Error(`${cmd} needs an item id`);
      const config = await requireConfig();
      const repo = repoContext(process.cwd());
      if (!repo) throw new Error("not inside a git repo with an origin remote");
      if (cmd === "release") {
        console.log(JSON.stringify(await withAuth(config, (c) => releaseItems(ids, { config: c, repo }))));
        return 0;
      }
      const session = flag(rest, "--session");
      const out = await withAuth(config, (c) => claimItems(ids, { config: c, repo }, session ? { session } : {}));
      console.log(rest.includes("--json") ? JSON.stringify(out) : renderClaimReceipt(out));
      return out.claimed.length === 0 && out.refused.length > 0 ? 1 : 0;
    }
    case "send": {
      const words = rest.filter((a) => a !== "--agent" && a !== "--wake" && a !== "--json");
      const to = words[0];
      if (!to) throw new Error("send needs a handle and the message: meshpoint send @alice 'stop, I am on the token refresh'");
      const text = words.slice(1).join(" ");
      if (!text) throw new Error("send needs the message text after the handle");
      const config = await requireConfig();
      const repo = repoContext(process.cwd());
      if (!repo) throw new Error("not inside a git repo with an origin remote");
      const wake = rest.includes("--wake");
      const out = await withAuth(config, (c) => sendMessage(to, text, { config: c, repo }, { agent: rest.includes("--agent"), wake }));
      console.log(rest.includes("--json") ? JSON.stringify(out) : renderSendResult(out, { wake }));
      return 0;
    }
    case "inbox": {
      const config = await requireConfig();
      const repo = repoContext(process.cwd());
      if (!repo) throw new Error("not inside a git repo with an origin remote");
      if (rest[0] === "ack") {
        const ids = rest.slice(1).filter((a) => !a.startsWith("--"));
        console.log(JSON.stringify(await withAuth(config, (c) => ackInbox(ids, { config: c, repo }))));
        clearRex();
        return 0;
      }
      const sent = rest.includes("--sent");
      const all = rest.includes("--all");
      const messages = await withAuth(config, (c) => listInbox({ config: c, repo }, { sent, all }));
      console.log(rest.includes("--json") ? JSON.stringify({ messages }) : renderInbox(messages, { sent }));
      return 0;
    }
    case "members": {
      const config = await requireConfig();
      const members = await withAuth(config, (c) => listMembers(c));
      console.log(rest.includes("--json") ? JSON.stringify({ members }) : renderMembers(members));
      return 0;
    }
    case "handoff": {
      const config = await requireConfig();
      const handoffs = new Handoffs(stateDir());
      if (rest[0] === "--execute") {
        // The detached process a hook started at turn end.
        const arm = rest[1] ? handoffs.armed(rest[1]) : null;
        if (!arm) return 0;
        await withAuth(config, (c) => executeHandoff(arm, handoffDeps(c, handoffs)));
        return 0;
      }
      const repo = repoContext(process.cwd());
      if (!repo) throw new Error("not inside a git repo with an origin remote");
      const valued = new Set(["--title", "--session", "--transcript", "--harness"]);
      const to = rest.find((a, i) => !a.startsWith("--") && !(i > 0 && valued.has(rest[i - 1]!)));
      if (!to) {
        const cur = handoffs.current(repo.root);
        const lines: string[] = [];
        if (cur?.armed) lines.push(`armed: session ${cur.session.slice(0, 8)} (${cur.armed.harness}) moves to ${cur.armed.to} when its turn ends; meshpoint keep cancels`);
        if (cur?.frozen) {
          const h = await withAuth(config, (c) => fleetClient(c, repo).handoff(cur.frozen!.id)).catch(() => null);
          lines.push(h ? renderHandoff(h.handoff) : `frozen: handed to ${cur.frozen.to}; the platform could not be reached`);
        }
        if (!cur?.armed && !cur?.frozen) lines.push(`nothing armed or frozen for this checkout${cur ? ` (live session ${cur.session.slice(0, 8)})` : " (no live session seen here in the last six hours)"}`);
        const list = await withAuth(config, (c) => fleetClient(c, repo).handoffs());
        for (const h of list.handoffs.slice(0, 10)) lines.push(renderHandoff(h));
        console.log(rest.includes("--json") ? JSON.stringify({ current: cur, handoffs: list.handoffs }) : lines.join("\n"));
        return 0;
      }
      const session = flag(rest, "--session");
      const mark = session ? { session, harness: flag(rest, "--harness") ?? "claude-code", transcript: flag(rest, "--transcript"), at: Date.now() } : handoffs.session(repo.root);
      if (!mark) throw new Error("no live session seen in this checkout in the last six hours; the hooks record one at each prompt, or pass --session <id> [--harness <name>] [--transcript <path>]");
      const transcript = mark.transcript ?? findTranscript(mark.harness, mark.session) ?? undefined;
      const arm: ArmMark = { to, title: flag(rest, "--title") ?? "", withUntracked: rest.includes("--with-untracked"), root: repo.root, session: mark.session, harness: mark.harness, ...(transcript ? { transcript } : {}), at: Date.now() };
      if (rest.includes("--now")) {
        const h = await withAuth(config, (c) => executeHandoff(arm, handoffDeps(c, handoffs)));
        console.log(rest.includes("--json") ? JSON.stringify({ handoff: h }) : `${renderHandoff(h)}\nThis session refuses prompts until meshpoint continue (fork) or meshpoint keep (take it back while untaken).`);
        return 0;
      }
      handoffs.arm(arm);
      console.log(`armed: this ${mark.harness} session (${mark.session.slice(0, 8)}) moves to ${to} when its current turn ends${transcript ? "" : "; no transcript found for it, so only the commits and changes travel"}. meshpoint handoff --now moves it at once; meshpoint keep cancels.`);
      return 0;
    }
    case "take": {
      const id = rest.find((a, i) => !a.startsWith("--") && !(i > 0 && ["--dir", "--as", "--repo"].includes(rest[i - 1]!)));
      if (!id) throw new Error("take needs the handoff id from the offer: meshpoint take <id>");
      const config = await requireConfig();
      const handoffs = new Handoffs(stateDir());
      const confirm = process.stdin.isTTY
        ? async (text: string) => {
            const rl = createInterface({ input: process.stdin, output: process.stdout });
            const answer = await new Promise<string>((r) => rl.question(`${text}\nTake it into a new worktree next to this clone? [y/N] `, r));
            rl.close();
            return /^y(es)?$/i.test(answer.trim());
          }
        : undefined;
      const out = await withAuth(config, (c) => takeHandoff(id, { ...handoffDeps(c, handoffs), cwd: process.cwd(), ...(confirm ? { confirm } : {}) }, { yes: rest.includes("--yes"), noRex: rest.includes("--no-rex"), ...(flag(rest, "--dir") ? { dir: flag(rest, "--dir")! } : {}), ...(flag(rest, "--as") ? { as: flag(rest, "--as")! } : {}), ...(flag(rest, "--repo") ? { repo: flag(rest, "--repo")! } : {}) }));
      clearRex();
      console.log(rest.includes("--json") ? JSON.stringify(out) : renderTaken(out));
      return 0;
    }
    case "keep":
    case "continue": {
      const config = await requireConfig();
      const handoffs = new Handoffs(stateDir());
      const repo = repoContext(process.cwd());
      const given = rest.find((a) => !a.startsWith("--"));
      const cur = repo ? handoffs.current(repo.root) : null;
      if (cmd === "keep" && !given && cur?.armed && !cur.frozen) {
        handoffs.disarm(cur.session);
        console.log(`disarmed: session ${cur.session.slice(0, 8)} stays here`);
        return 0;
      }
      const id = given ?? cur?.frozen?.id;
      if (!id) throw new Error(`${cmd} needs a handoff id, or a checkout whose session was handed off`);
      const client = fleetClient(config, repo);
      const { handoff } = await withAuth(config, async (c) => (cmd === "keep" ? fleetClient(c, repo).handoffKeep(id) : fleetClient(c, repo).handoffContinue(id)));
      if (cur?.frozen?.id === id) handoffs.thaw(cur.session);
      void client;
      const hint = cmd === "continue" && handoff.harness === "claude-code" ? `\nFork it here with: claude --resume ${handoff.from_session} --fork-session` : "";
      console.log(rest.includes("--json") ? JSON.stringify({ handoff }) : `${renderHandoff(handoff)}${hint}`);
      return 0;
    }
    case "now": {
      const config = await requireConfig();
      const fleet = await withAuth(config, (c) => fleetClient(c, repoContext(process.cwd())).now());
      console.log(rest.includes("--json") ? JSON.stringify(fleet) : renderNow(fleet));
      return 0;
    }
    case "relay": {
      const sub = rest[0] ?? "status";
      if (sub === "install") {
        const out = installRelay();
        console.log(`${out.detail}: ${out.file}`);
        return out.started ? 0 : 1;
      }
      if (sub === "uninstall") {
        const out = uninstallRelay();
        console.log(out.removed ? `relay service removed: ${out.file}` : `no relay service at ${out.file}`);
        return 0;
      }
      if (sub === "status") {
        const r = relayState(stateDir());
        console.log(rest.includes("--json") ? JSON.stringify(r) : renderRelayStatus(r));
        return 0;
      }
      if (sub !== "run") throw new Error("relay takes: run, install, uninstall, status");
      const config = await requireConfig();
      const handoffs = new Handoffs(stateDir());
      const relay = new Relay({
        config,
        stateDir: stateDir(),
        sessions: () => readClaudeSessions(claudeSessionsDir()),
        repo: repoContext,
        pending: new RelayPending(stateDir()),
        log: new InboxLog(stateDir()),
        machine: machineLabel(config),
        pane: (root) => handoffs.session(root)?.pane,
        onEvent: (line) => console.log(`${new Date().toISOString()} ${line}`),
      });
      relay.scan();
      const timer = setInterval(() => relay.scan(), RELAY_SCAN_MS);
      const stop = () => {
        clearInterval(timer);
        relay.stop();
        process.exit(0);
      };
      process.on("SIGINT", stop);
      process.on("SIGTERM", stop);
      await new Promise(() => undefined);
      return 0;
    }
    case "machine": {
      const config = await requireConfig();
      const label = rest.find((a) => !a.startsWith("--"));
      if (!label) {
        console.log(`${machineLabel(config)}${config.machine ? "" : " (the hostname; meshpoint machine <label> renames it)"}`);
        return 0;
      }
      if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(label)) throw new Error("a machine label is letters, digits, dots, hyphens and underscores, 64 at most");
      console.log(`machine ${label} written to ${saveConfig({ ...config, machine: label })}`);
      return 0;
    }
    case "who": {
      const target = rest.find((a) => !a.startsWith("--"));
      const config = await requireConfig();
      const repo = repoContext(process.cwd());
      if (!repo) throw new Error("not inside a git repo with an origin remote");
      const out = await withAuth(config, (c) => whoPath(target, { config: c, repo }));
      console.log(rest.includes("--json") ? JSON.stringify(out) : renderWho(out));
      return 0;
    }
    case "items": {
      if (rest[0] !== "put" && rest[0] !== "retract" && rest[0] !== "confirm") throw new Error("items supports: put, retract, confirm");
      const config = await requireConfig();
      const org = rest.includes("--org");
      const me = rest.includes("--me");
      const pkg = flag(rest, "--package");
      if ([org, me, pkg !== undefined].filter(Boolean).length > 1) throw new Error("--org, --me and --package exclude each other");
      if (rest.includes("--package") && pkg === undefined) throw new Error("--package needs an npm package name, optionally with a range");
      const args = rest.filter((a, i) => a !== "--org" && a !== "--me" && a !== "--package" && rest[i - 1] !== "--package");
      const checkout = repoContext(process.cwd());
      const scope: ItemScope | undefined = org ? "org" : me ? "me" : pkg !== undefined ? "upstream" : undefined;
      if (!checkout && !scope) throw new Error("not inside a git repo with an origin remote");
      const upstream = pkg === undefined ? null : upstreamContext(pkg, checkout?.root ?? process.cwd());
      const repo = org ? orgContext(checkout?.root ?? process.cwd()) : me ? meContext(checkout?.root ?? process.cwd()) : (upstream?.repo ?? checkout!);
      if (args[0] === "retract") {
        console.log(JSON.stringify(await withAuth(config, (c) => retractItems(args.slice(1), { config: c, repo }))));
        return 0;
      }
      const asJson = args.includes("--json");
      if (args[0] === "put" && scope) {
        const file = flag(args, "--file");
        const plain = args.filter((a) => a !== "--json");
        const drafts = plain.includes("--item") ? parseItemArgs(plain.slice(1)) : parseItems(file ? readFileSync(file, "utf8") : await readStdin());
        const range = upstream?.range;
        const out = await withAuth(config, (c) => putItems(drafts, { config: c, repo, scope, ...(range !== undefined ? { range } : {}), checkpoints: new Checkpoints(stateDir()) }));
        console.log(asJson ? JSON.stringify({ ...out, scope, ...(range !== undefined ? { package: repo.branch, range } : {}) }) : renderReceipt(out, { ...repo, scope, ...(range !== undefined ? { range } : {}) }));
        return 0;
      }
      if (rest[0] === "confirm") {
        console.log(JSON.stringify(await withAuth(config, (c) => confirmItems(rest.slice(1), { config: c, repo }))));
        return 0;
      }
      const file = flag(args, "--file");
      const anyway = args.includes("--block-anyway");
      const claim = args.includes("--claim");
      // Flags of the command itself are not item arguments, wherever they stand.
      const plain = args.filter((a) => a !== "--block-anyway" && a !== "--json" && a !== "--claim");
      let drafts = plain.includes("--item") ? parseItemArgs(plain.slice(1)) : parseItems(file ? readFileSync(file, "utf8") : await readStdin());
      // A blocking check is run over the checkout first; one the code already breaks widely is written as a warning.
      if (!anyway && drafts.some((d) => d.check?.block)) {
        const gated = gateBlockingChecks(drafts, repo.root, listFiles(repo.root), Date.now());
        drafts = gated.drafts;
        for (const g of gated.gates) console.error(renderGate(g));
      }
      const out = await withAuth(config, (c) => putItems(drafts, { config: c, repo, checkpoints: new Checkpoints(stateDir()), touched: new Touched(stateDir()), evidence: () => liveTestEvidence(repo.root, stateDir(), readOrNull) }));
      for (const m of out.missing) console.error(`ref not found: ${m}`);
      // --claim holds the todo and status items just written for this session, in the same step.
      const toHold = claim ? out.items.filter((i) => i.kind === "todo" || i.kind === "status").map((i) => i.id) : [];
      const held = toHold.length > 0 ? await withAuth(config, (c) => claimItems(toHold, { config: c, repo })) : null;
      // The receipt is what the agent relays to the user; --json keeps the old machine-readable line.
      console.log(asJson ? JSON.stringify({ ...out, project: repo.project, branch: repo.branch, ...(held ? { claims: held } : {}) }) : [renderReceipt(out, repo), held ? renderClaimReceipt(held) : ""].filter(Boolean).join("\n"));
      return 0;
    }
    case "mcp": {
      const cwd = flag(rest, "--cwd") ?? process.cwd();
      if (!path.isAbsolute(cwd)) throw new Error("--cwd must be an absolute path");
      const stored = loadConfig();
      const config = stored ? await freshConfig(stored).catch(() => stored) : null;
      const repo = repoContext(cwd);
      const tap =
        config && repo
          ? new Tap({
              config,
              repo,
              session: `mcp-${randomUUID()}`,
              spool: new Spool(spoolDir()),
              checkpoints: new Checkpoints(stateDir()),
              touched: new Touched(stateDir()),
              cache: new SessionCache(stateDir()),
              local: localChecks(repo.root),
              refresh: () => freshConfig(config, { force: true }).catch(() => null),
            })
          : null;
      const server = new McpServer({
        name: MCP_SERVER_NAME,
        version: installedVersion(),
        instructions: MCP_INSTRUCTIONS,
        tools: meshpointTools({ tap, cwd, config: requireConfig, checkpoints: new Checkpoints(stateDir()), touched: new Touched(stateDir()) }),
      });
      await server.serve(process.stdin, process.stdout);
      return 0;
    }
    case "check": {
      const config = await requireConfig();
      const repo = repoContext(process.cwd());
      if (!repo) throw new Error("not inside a git repo with an origin remote");
      const branch = flag(rest, "--branch") ?? (repo.branch === "HEAD" ? defaultBranch(repo.root) : repo.branch);
      const changed = flag(rest, "--changed");
      const only = rest.filter((a, i) => !a.startsWith("--") && rest[i - 1] !== "--branch" && rest[i - 1] !== "--changed");
      const items = await withAuth(config, (c) => branchItems({ config: c, repo: { ...repo, branch } }));
      const report = runCheck(items, branch, repo.root, listFiles(repo.root, { ...(changed ? { changed } : {}), only }), Date.now());
      if (rest.includes("--json")) console.log(JSON.stringify({ ...report, findings: report.findings.map((f) => ({ path: f.path, line: f.line, item: f.item.id, title: f.item.title, match: f.match, block: f.block })) }));
      else console.log(renderCheck(report));
      return report.findings.length === 0 ? 0 : 1;
    }
    case "context": {
      if (rest[0] !== "write") throw new Error("context supports: write");
      const config = await requireConfig();
      const repo = repoContext(process.cwd());
      if (!repo) throw new Error("not inside a git repo with an origin remote");
      const file = flag(rest, "--file");
      if (file !== undefined && (path.isAbsolute(file) || file.split(/[\\/]/).includes(".."))) throw new Error("--file is a path inside the repository");
      const tap = new Tap({ config, repo, session: `context-${randomUUID()}`, spool: new Spool(spoolDir()), checkpoints: new Checkpoints(stateDir()), local: localChecks(repo.root), refresh: () => freshConfig(config, { force: true }).catch(() => null) });
      const text = await tap.start();
      const out = writeContext(text, repo.root, file);
      const items = (text.match(/^- /gm) ?? []).length;
      console.log(`${out.created ? "created" : out.changed ? "updated" : "unchanged"} ${out.file}: context for ${repo.project} @ ${repo.branch}, ${items} line${items === 1 ? "" : "s"}. Not for committing.`);
      return 0;
    }
    case "export": {
      const target = rest[0];
      if (target !== "agents" && target !== "all" && target !== "claude" && target !== "review" && target !== "me" && target !== "claude-memory" && target !== "kiro-memory" && !(RULE_TARGETS as readonly string[]).includes(target ?? "")) throw new Error(`export supports: agents, claude, ${RULE_TARGETS.join(", ")}, review, me, claude-memory, kiro-memory, all`);
      const config = await requireConfig();
      const file = flag(rest, "--file");
      const check = rest.includes("--check");
      if (target === "me") {
        // Personal items belong to no checkout: the recall of any repository, or of personal memory itself, carries them.
        const repo = repoContext(process.cwd()) ?? meContext(process.cwd());
        const items = await withAuth(config, (c) => branchItems({ config: c, repo }));
        const out = exportMe(items, homedir(), { check });
        for (const line of out.report) console.log(line);
        if (out.skipped.length > 0) console.log(`skipped: ${out.skipped.join(", ")} (no such directory; install the harness first)`);
        if (!check && out.changed.length > 0) console.log("These files are yours alone and stay on this machine; rerun after new personal items.");
        return check && out.changed.length > 0 ? 1 : 0;
      }
      if (target !== "agents") {
        const repo = repoContext(process.cwd());
        if (!repo) throw new Error("not inside a git repo with an origin remote");
        // Personal items ride in the recall but never into a shared file.
        const items = (await withAuth(config, (c) => branchItems({ config: c, repo }))).filter((i) => i.scope !== "me");
        let stale = false;
        const report = (changed: boolean, line: string) => {
          stale ||= changed;
          console.log(line);
        };
        if (target === "claude-memory") {
          const out = exportClaudeMemory(items, { root: repo.root, project: repo.project, branch: repo.branch }, { check });
          const what = `${out.notes} note${out.notes === 1 ? "" : "s"} in ${out.dir}${out.dropped > 0 ? ` (${out.dropped} more items left out to keep MEMORY.md short)` : ""}`;
          report(out.written + out.removed > 0 || out.indexChanged, check ? (out.written + out.removed > 0 || out.indexChanged ? `claude-memory is out of date: ${what}` : `claude-memory is up to date: ${what}`) : out.written + out.removed > 0 || out.indexChanged ? `wrote ${what} (${out.written} written, ${out.removed} removed). Codex picks them up through /import.` : `claude-memory already up to date: ${what}`);
          return check && stale ? 1 : 0;
        }
        if (target === "kiro-memory") {
          const out = exportKiroMemories(items, { project: repo.project }, { ...(file ? { file } : {}), check });
          const what = `${out.memories} memor${out.memories === 1 ? "y" : "ies"} in ${out.file}`;
          report(out.changed, check ? (out.changed ? `kiro-memory is out of date: ${what}` : `kiro-memory is up to date: ${what}`) : out.changed ? `wrote ${what}. In Kiro: /memories, import, From a file, then that path.` : `kiro-memory already up to date: ${what}`);
          return check && stale ? 1 : 0;
        }
        const ruleReport = (name: string, changed: string[], removed: string[], what: string) => {
          const touched = [...changed, ...removed.map((r) => `${r} removed`)];
          report(touched.length > 0, `${name}: ${touched.length === 0 ? `up to date (${what})` : check ? `out of date: ${touched.join(", ")} (${what})` : `${touched.join(", ")} (${what})`}`);
        };
        const targets: RuleTarget[] = target === "all" ? RULE_TARGETS.filter((t) => existsSync(path.join(repo.root, TARGET_DIRS[t]))) : target === "claude" || target === "review" ? [] : [target as RuleTarget];
        if (target === "all") {
          const out = exportConventions(items, repo.root, { check });
          report(out.changed, `${out.file}: ${check ? (out.changed ? "out of date" : "up to date") : out.changed ? (out.created ? "created" : "updated") : "up to date"} (${out.count} convention${out.count === 1 ? "" : "s"})`);
        }
        if (target === "claude" || (target === "all" && existsSync(path.join(repo.root, ".claude")))) {
          const out = exportClaudeRules(items, repo.root, { check });
          ruleReport("claude", out.changed, out.removed, `${out.conventions} convention${out.conventions === 1 ? "" : "s"}, ${out.scoped} rule file${out.scoped === 1 ? "" : "s"} on paths`);
        }
        if (target === "review" || (target === "all" && existsSync(path.join(repo.root, REVIEW_FILE)))) {
          const out = exportReview(items, repo.root, { check });
          const what = `${out.conventions} convention${out.conventions === 1 ? "" : "s"}, ${out.gotchas} gotcha${out.gotchas === 1 ? "" : "s"} on files`;
          report(out.changed, `${out.file}: ${check ? (out.changed ? "out of date" : "up to date") : out.changed ? (out.created ? "created" : "updated") : "up to date"} (${what})`);
        }
        for (const t of targets) {
          const out = exportRules(t, items, repo.root, { check, conventionsInAgentsMd: hasBlock(repo.root) });
          ruleReport(t, out.changed, out.removed, `${out.conventions} convention${out.conventions === 1 ? "" : "s"}, ${out.scoped} on files`);
        }
        if (target === "all" && targets.length === 0 && !existsSync(path.join(repo.root, ".claude"))) console.log(`no rule directories found (.claude, ${RULE_TARGETS.map((t) => TARGET_DIRS[t]).join(", ")}); run meshpoint export <harness> to start one`);
        else if (!check && target !== "all") console.log("Commit the files so every agent and teammate reads them. Rerun after new items; --check tells CI when they drift.");
        return check && stale ? 1 : 0;
      }
      if (rest.includes("--org")) {
        const doc = await withAuth(config, (c) => orgAgentsDoc(c, rest.includes("--generate")));
        const out = exportOrgBlock(doc.markdown, file ?? AGENTS_FILE, { check });
        const when = doc.generated_at ? new Date(doc.generated_at).toLocaleString() : "just now";
        const what = `${doc.rules} team-wide rule${doc.rules === 1 ? "" : "s"} from ${doc.projects} project${doc.projects === 1 ? "" : "s"}, generated ${when}`;
        if (check) console.log(out.changed ? `${out.file} is out of date (${what}); run meshpoint export agents --org` : `${out.file} is up to date (${what})`);
        else console.log(out.changed ? `${out.created ? "created" : "updated"} ${out.file}: ${what}.` : `${out.file} already up to date (${what})`);
        return check && out.changed ? 1 : 0;
      }
      const repo = repoContext(process.cwd());
      if (!repo) throw new Error("not inside a git repo with an origin remote");
      if (file !== undefined && (path.isAbsolute(file) || file.split(/[\\/]/).includes(".."))) throw new Error("--file is a path inside the repository");
      const items = (await withAuth(config, (c) => branchItems({ config: c, repo }))).filter((i) => i.scope !== "me");
      const out = exportConventions(items, repo.root, { ...(file ? { file } : {}), check });
      const what = `${out.count} convention${out.count === 1 ? "" : "s"} on ${repo.branch}`;
      if (check) console.log(out.changed ? `${out.file} is out of date (${what}); run meshpoint export agents` : `${out.file} is up to date (${what})`);
      else console.log(out.changed ? `${out.created ? "created" : "updated"} ${out.file}: ${what}. Commit it so every agent and teammate reads it.` : `${out.file} already up to date (${what})`);
      return check && out.changed ? 1 : 0;
    }
    case "import": {
      if (rest[0] !== "sessions") throw new Error("import supports: sessions");
      if (rest.includes("--help") || rest.includes("-h")) {
        process.stdout.write(IMPORT_USAGE);
        return 0;
      }
      const config = await requireConfig();
      const repo = repoContext(process.cwd());
      const from = flag(rest, "--from");
      if (from !== undefined) {
        if (!rest.includes("--apply")) throw new Error("--from goes with --apply: it uploads a reviewed proposal file");
        await withAuth(config, (c) => applyProposalFile({ config: c, file: from, current: repo ? { project: repo.project, root: repo.root } : null }));
        return 0;
      }
      const sinceDays = Number(flag(rest, "--since") ?? DEFAULT_SINCE_DAYS);
      if (!Number.isInteger(sinceDays) || sinceDays < 1) throw new Error("--since takes a whole number of days");
      const minTurns = Number(flag(rest, "--min-turns") ?? 6);
      const prefer = flag(rest, "--runner") as RunnerName | undefined;
      if (prefer !== undefined && prefer !== "claude" && prefer !== "codex") throw new Error("--runner takes claude or codex");
      const model = flag(rest, "--model");
      const runner = detectRunner(process.env, prefer, model);
      if (!runner) throw new Error("no agent CLI found on PATH (claude or codex); install one to distill transcripts, or write items by hand with meshpoint items put");
      const defaultBranch = repo ? repo.branch : "master";
      const out = await withAuth(config, (c) =>
        importSessions({
          config: c,
          current: repo ? { project: repo.project, root: repo.root, defaultBranch } : null,
          sinceDays,
          allRepos: rest.includes("--all-repos"),
          withTurns: rest.includes("--with-turns"),
          apply: rest.includes("--apply"),
          propose: rest.includes("--propose"),
          yes: rest.includes("--yes"),
          fresh: rest.includes("--fresh"),
          minTurns,
          runner,
          stateDir: stateDir(),
        }),
      );
      return out.cancelled ? 1 : 0;
    }
    case "tap": {
      const harness = rest[0];
      if (!TAP_HARNESSES.has(harness ?? "")) throw new Error(`tap supports: ${[...TAP_HARNESSES].join(", ")}`);
      const stored = loadConfig();
      // A failed refresh keeps the stored token: the hook must never break the harness.
      const config = stored ? await freshConfig(stored).catch(() => stored) : null;
      const raw = await readStdin();
      const parse = <T>(): T => {
        try {
          return JSON.parse(raw) as T;
        } catch {
          return {} as T;
        }
      };
      // A fleet-installed hook answers nothing outside repositories that opted in with the project file.
      const repo = rest.includes(IF_PROJECT_FILE_FLAG) ? onlyMarkedRepos(repoContext) : repoContext;
      const hookDeps = (c: Config) => ({
        config: c,
        refresh: () => freshConfig(c, { force: true }).catch(() => null),
        repo,
        readTranscript: (file: string) => readFileSync(file, "utf8"),
        spool: new Spool(spoolDir()),
        checkpoints: new Checkpoints(stateDir()),
        touched: new Touched(stateDir()),
        cache: new SessionCache(stateDir()),
        local: (root: string) => localChecks(root, harness),
        health: new Health(stateDir()),
        inboxLog: new InboxLog(stateDir()),
        handoffs: new Handoffs(stateDir()),
        spawnHandoff: spawnHandoffProcess,
        machine: machineLabel(c),
        notify: (msg: string) => void notifyRex(msg),
        relayPending: new RelayPending(stateDir()),
        forecast: (root: string) => new MergeForecast(root, stateDir()),
        ...(rexPane() ? { pane: rexPane()! } : {}),
        ...(harness ? { harness } : {}),
      });
      // Each harness has its own "do nothing" answer, needed even without a login.
      if (harness === "cursor") {
        const payload = parse<CursorHookPayload>();
        if (!config) process.stdout.write(payload.hook_event_name === "beforeSubmitPrompt" ? '{"continue":true}' : "{}");
        else process.stdout.write(await runCursorTap(payload, hookDeps(config)));
        return 0;
      }
      if (harness === "antigravity") {
        // Antigravity payloads carry no event name; the installed command passes it as an argument.
        let payload = parse<AntigravityHookPayload>();
        if (rest[1]) payload = { ...payload, hookEventName: rest[1] };
        if (!config) process.stdout.write(payload.hookEventName === "Stop" ? '{"decision":"stop"}' : "{}");
        else process.stdout.write(await runAntigravityTap(payload, { ...hookDeps(config), stateDir: stateDir() }));
        return 0;
      }
      if (harness === "openclaw") {
        if (!config) process.stdout.write("{}");
        else {
          const { readTranscript: _unused, ...deps } = hookDeps(config);
          process.stdout.write(await runOpenclawTap(parse<OpenclawEvent>(), { ...deps, env: process.env, replies: new ReplyLog(stateDir()) }));
        }
        return 0;
      }
      const payload = parse<HookPayload>();
      if (!config) {
        process.stdout.write("{}");
        return 0;
      }
      if (harness === "kiro") {
        process.stdout.write(await runKiroTap(payload, hookDeps(config)));
        return 0;
      }
      process.stdout.write(await runClaudeCodeTap(payload, { ...hookDeps(config), ...(harness === "codex" ? { parseTranscript: parseCodexTranscript } : {}) }));
      return 0;
    }
    default:
      process.stdout.write(USAGE);
      return cmd === undefined || cmd === "--help" || cmd === "-h" ? 0 : 2;
  }
}

main(process.argv.slice(2)).then(
  (code) => {
    process.exitCode = code;
  },
  (err: unknown) => {
    // The tap is the non-fatal boundary: a hook must never break the harness.
    if (process.argv[2] === "tap") {
      process.stdout.write("{}");
      process.exitCode = 0;
      return;
    }
    console.error(err instanceof Error ? err.message : String(err));
    process.exitCode = 1;
  },
);
