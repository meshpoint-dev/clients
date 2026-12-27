# Changelog

## 1.58.0

Presence at the edit. The first edit of each file in a session sends the session's edited files to the platform right away, so a teammate who then touches one of them reads "X is editing this file now on <branch>" within seconds; before, the paths rode the capture batch and arrived up to a minute later, after a short task was already done. One small request per new file, never waited on for more than 0.8 s (2026-12-27).

## 1.57.1

The forecast's snapshot commit carries its own author identity, so a machine without `user.name` and `user.email` configured still forecasts; 1.57.0 did not publish (2026-12-26).

## 1.57.0

Merge forecast at the edit. When a change notice names a teammate's commit on another branch, the edit hook asks `git merge-tree` whether that commit conflicts with this checkout's own work, HEAD plus the working tree snapshotted on a temporary index, and the change line says so: "merge-tree says conflict with your branch at lines 10-14 of the merged file", "merges cleanly with your branch", or "not pushed yet; no forecast". A commit not yet local is fetched detached, at most once per branch per ten minutes, so the hook never waits for the network; newest change per branch, three branches at most; results cached per snapshot under `~/.local/state/meshpoint/forecast/`. Every harness with an edit hook, every plan, nothing platform-side. Needs git 2.38 or later; older git shows the change line as before (2026-12-26).

## 1.56.1

A wake message is written into the session as two lines, the message and what to do with it; the hooks' longer peer paragraph is left out, since Claude Code shows a socket message as a visible turn and adds its own peer caveat under it (2026-12-26).

## 1.56.0

`meshpoint send --wake` asks for the teammate's idle Claude Code session to be woken for the message: their relay pushes it into the session's messaging socket at once instead of holding it for the next prompt, the agent tells its user in one line, acks, and does nothing else until they answer; the Rex pane carries the waiting mark meanwhile. Without the flag an idle session still gets the message at its next prompt. Needs the platform of 2026-12-23 and `@meshpoint/sdk` 1.33.0 (2026-12-23).

## 1.55.2

The relay finds a session's terminal for the Rex record through `/proc/<pid>/stat` (the controlling terminal's device number), which a user service may read; the stdout link under `/proc/<pid>/fd` is refused to a service by the ptrace scope, so the mark never appeared when the relay ran under systemd (2026-12-22).

## 1.55.1

`meshpoint relay install` and `uninstall` run `systemctl --user` against the user's real runtime directory (`/run/user/<uid>`) when its bus socket is there. A terminal multiplexer that sets `XDG_RUNTIME_DIR` to its own directory (Rex) otherwise left systemctl without a user bus, so the unit was written but never started. The unit's `ExecStart` now names the CLI's entry file itself rather than the `bin/` symlink (2026-12-22).

## 1.55.0

Relay. `meshpoint relay install` starts a user service (a systemd user unit on Linux, a launchd agent on macOS) that holds one inbox socket per live Claude Code session on the machine and writes each message into that session's own messaging socket: a working agent reads it between tool calls, and a handoff offer wakes an idle session so the agent relays it at once (and may run `meshpoint take <id> --yes` itself when the user said yes to taking handoffs earlier in the session). A plain message to an idle session is not pushed; the relay keeps it under `~/.local/state/meshpoint/relay/pending/` and the next hook in that checkout injects it, throttle or not, so nobody's idle agent starts a turn over a note. In Rex the pane shows a waiting offer or held message as a question (OSC 7501, `id=meshpoint`) and the mark clears when the session is busy again, on `meshpoint take` or `meshpoint inbox ack`. Discovery needs nothing from the hooks: Claude Code publishes every interactive session in `~/.claude/sessions/<pid>.json` (session id, checkout, socket path, busy or idle) with the socket's token beside it. A failed socket write falls back to the hooks too. `relay status` and `meshpoint doctor` report running, stopped or absent; `relay uninstall` removes the service; `connect` never installs it. Without a relay the hooks deliver as before. Claude Code only in this release (2026-12-22).

## 1.54.0

opencode 2.x. The plugin file now carries one default export that both opencode plugin loaders read: opencode 2.x (the GitHub release line, `@opencode/plugin` V2) runs `setup()`, which registers the `prompt`, `context`, `experimental.idle`, `compaction` and `tool.execute.after` hooks on the plugin context; opencode 1.18.29 to 1.19.x (npm `opencode-ai`) calls `server()` and keeps the V1 hooks. Under V2 the reply is read from the session's own history when the session goes idle and the spool is sent when the plugin unloads, so a one-shot `opencode run` loses nothing; edit and write paths come from the tools' `path` input. `meshpoint connect opencode` is unchanged (2026-12-22).

## 1.53.0

Change notices at the edit. The taps read the identifiers a reply declared out of the edit tool's input (Claude Code and Codex) and whether it ran a commit, and send them with the captured turn; the platform keeps a one-day change log per file. The edit hook then says `bob's codex changed \`parseToken\` in this file 12m ago on feature/y (status: "retry budget moved to config"; committed: "move retry budget to config"); read the current shape before relying on what you remember of it` for a teammate who changed the file and moved on, after the lines for teammates still on it. Done with evidence: a `status` item written without `--evidence` carries the live session's last test command and what it printed (`npm test -> 246 passed (14:02)`, with `files edited since` when edits followed the run), read from the Claude Code or Codex transcript the hooks recorded for the checkout; session start and the pull request comment show it beside the status. Codex shell commands and their output now count for the recovery block too. sdk 1.32.0 (2026-12-22).

## 1.52.0

Session handoff. `meshpoint handoff @bob --title 'where the work stands'` (or `@bob/<machine>`, or `@me/<machine>` for one of your own) moves the live session in this checkout to a teammate or another machine when its current turn ends (`--now`: at once): the harness transcript, the commits not on origin as a git bundle, the uncommitted changes as a diff, untracked files only with `--with-untracked` and secret-shaped files never, packed and sealed with a fresh AES-256-GCM key the platform holds sealed. The offer rides the team inbox, so the recipient's running agent hears it in any harness; in Rex the terminal shows it as a waiting question (OSC 7501 record under its own id). The handed-off session is frozen: Claude Code and Codex refuse the next prompt with the reason, pi and opencode tell the agent to do nothing but relay; `meshpoint continue` forks it so you can go on, `meshpoint keep` takes an untaken offer back or cancels one that is armed. `meshpoint take <id>` on the recipient's machine downloads and opens the bundle, adds a git worktree next to the clone on the branch (`<repo>--<branch>`; `--dir` picks another), applies the diff, copies the untracked files, installs the transcript into the same harness's own store (Claude Code, Codex, pi) and prints or runs the resume command, or writes a context packet that the next session start in the worktree reads once when the harness differs (`--as` picks one). When Rex is present it opens the session as a new tab in the Rex session whose panes sit in the repository, else a new session named after it (`--no-rex` to skip). `meshpoint now` shows the fleet: every member's live sessions with machine, harness, state and Rex pane, the machines seen, offers waiting, claims held; `meshpoint machine [<label>]` names this machine (the hostname by default). The hooks send the machine, harness, presence state and Rex pane with every inbox call and record which session is live in each checkout; the skill tells the agent how to relay an offer and when to run `handoff`. sdk 1.31.0 (2026-12-22).

## 1.51.0

Team inbox. `meshpoint send @alice 'stop, I am on the token refresh'` delivers a short text into alice's running agent, whatever harness and machine she uses (Team and Pro). Hook-spawned taps (Claude Code, Codex, Cursor, Kiro, Antigravity, OpenClaw) ask the platform on their hooks, at most every 30 s per session and always at the prompt and at session start; Claude Code and Codex gain a PostToolUse hook on every tool for it, so a working agent hears a message within a tool call or two (rerun `meshpoint connect` to install it). The pi extension and the opencode plugin hold a WebSocket to the inbox and get a message the moment it arrives, shown on the next tool result or prompt. The agent reads `Meshpoint message <id> from @bob (sent 2m ago from web @ feat): "..."` as what a teammate said, tells its user in one line, acknowledges with `meshpoint inbox ack <id>` and continues; every message is written to `~/.local/state/meshpoint/inbox/received.jsonl` before it is shown. `meshpoint inbox [--sent]` lists received or sent messages with their receipts (delivered to which agent, read, or turned into a personal todo after a day with no taker), `meshpoint members` lists the handles, `--agent` on `send` marks a message the agent sends for itself (ten an hour). The MCP server adds `meshpoint_send` and `meshpoint_inbox`; the skill tells the agent how to read a message and when to send one. sdk 1.30.0 (2026-12-22).

## 1.50.0

Item sources. `--source human|test|peer` after an `--item` (and `source` on the MCP tool and in JSON input) says where the knowledge came from; the default, `agent`, is the writer's own observation. A `test` item needs `--evidence`, the command run and what it showed. Session start and edit notices label items that are not the agent's own (`[convention, peer]`, `[fact, test]`), the legend says what peer means when one is present, `blame` prints the source and evidence, and a blocking check on an unconfirmed peer convention warns instead of denying. The platform holds a member's peer items for review and ranks human and test items before agent items and peer items last within a kind. The skill tells the agent when to declare each source. sdk 1.29.0 (2026-12-21).

## 1.49.0

Claims: who is working on what, before the edit. `meshpoint claim <id>` holds a todo or status item for this session (`--claim` on `items put` holds the items just written); the item text is the intent, its scope the files the item names plus the files the holder edits while it is live, renewed by presence and lapsing after two idle hours or when the item is retracted, superseded or its branch merges. A teammate's agent about to edit a file inside the claim reads "Claimed: alice's claude-code is working on … since …; lapses in …" in the edit notice; where the project blocks claims (Pro), Claude Code denies the edit with that reason and a retry on the same file is denied too. Session start lists the live claims, and a lapsed or released claim leaves its note on the item ("last held by …"). `meshpoint release <id>` ends a claim (admins may release anyone's), `meshpoint who [<path>]` lists them; the skill and the MCP server (`meshpoint_claim`, `meshpoint_release`, `meshpoint_who`) know the commands. With the project's auto-claim setting on (Pro), the first edit of a session holds the branch's status item. sdk 1.28.0 (2026-12-21).

## 1.48.0

Teammates see what an agent is doing, not only that it was here. Every tap reports the session's live state to the platform once per change: working at a prompt or tool call, idle when the reply ends, and in Claude Code blocked when a permission prompt waits (new `Notification` hook; run `meshpoint connect claude-code` again to add it). The edit notice reads the state: "alice's codex is editing this file now on feature/x" within a minute of her last touch, "edited 4m ago on feature/x and is still working there" after, "and is waiting on a permission prompt" when blocked, plain "edited 4m ago" when idle. The session-start teammates list carries the state too (sdk 1.27.0 `Presence.state`, `since`) (2026-12-21).

## 1.47.0

Reverted changes demote their items. When a merged pull request reverts an earlier change, the GitHub App marks the items written on it suspect with the reason `reverted by owner/repo#13` (sdk 1.26.0 `Item.state_note`). The CLI treats such an item as possibly stale wherever this checkout reaches no verdict of its own: the session start lists it under "Possibly stale" with that reason, the edit notice leads with it on the files the item names and asks for a confirm or a retract, and the checkpoint nudge names it. A verified sighting still clears the mark (2026-12-21).

## 1.46.0

`meshpoint doctor` reports folder trust for hooks installed in the repository (`connect --project`). Codex skips project `.codex/` files until the project is trusted and runs a hook only after its definition was reviewed; Cursor runs project hooks only in a trusted workspace; the Antigravity CLI keeps trusted folders in its settings. Each `trust:<harness>` line reads the harness's own store on disk and prints the vendor step that grants trust. Claude Code and OpenCode run hooks before trust, so they have no line (2026-12-21).

## 1.45.0

Quiet nudges in every harness (platform #11). The checkpoint nudge now rides a channel the user never sees: Cursor `postToolUse` `additional_context` on the first tool call after it falls due (the `stop` hook never answers `followup_message`); Antigravity the `injectSteps` system message of the next prompt's first model call (`Stop` always answers `stop`); pi the hidden custom message of the next user prompt (`agent_before_settle` only spools); OpenCode the system prompt of the next user turn through `experimental.chat.system.transform` (no more `promptAsync` follow-up). OpenClaw already delivered it inside the bootstrap context (2026-12-21).

## 1.44.1

Conventions say why. The skill asks for the reason at the end of a convention's body, and the `items put` receipt names conventions whose body has no reason word ("because", "so that", "otherwise", ...) so the writer can rewrite them with `--supersedes`. Nothing is dropped: measured on 49 real conventions on 2026-12-21, 6% carried a reason word while many gave the reason without one, so the exports keep every rule (2026-12-21).

## 1.43.0

Fleet rollout. `meshpoint fleet claude-code` prints the hooks block for Claude Code managed settings (the `connect claude-code` entries, each running `meshpoint tap claude-code --if-project-file`); `fleet skill` prints the checkpoint skill for the managed skills directory; `fleet kiro --dir <power dir>` writes a Kiro power (`plugin.json`, `hooks.json`, the skill) whose hooks run the new `meshpoint tap kiro` adapter, which answers in the Agent Plugins shape (`additional_context`, `decision`). With `--if-project-file` any `tap` answers nothing in a checkout whose root has no `.meshpoint.json`, so fleet-wide hooks stay project-scoped and a repository opts in by committing that file (2026-12-21).

## 1.42.0

`items retract` resolves an id prefix the current branch does not know against every branch of the project (`@meshpoint/sdk` 1.25.0 `listItems({ all: true })`, platform `GET /v1/items?all=1`), so an item the stale-items reminder names from a merged feature branch can be retracted from the base branch. A prefix the branch knows never triggers the wider lookup (2026-12-21).

## 1.41.0

Hooks go quiet. In Claude Code and Codex the checkpoint nudge, the stale-items reminder and the corrections nudge no longer block the Stop hook, which Claude Code showed as "Stop hook reported a problem" on every routine checkpoint; they ride as hidden context on the next prompt, and on the session start after a compaction. A reply is now one Stop (one answer to one prompt), recorded per session in `~/.local/state/meshpoint/replies/`, instead of every assistant record in the transcript, where each tool call counted and one long turn looked like fifty replies. The skill tells the agent to say nothing about the checkpoint; held items are still named in one line. New `meshpoint config set verbosity quiet|normal` writes a committed `.meshpoint.json` at the repository root (`--user` writes the login config; the project file wins; `quiet` is the default), `config get verbosity` and `meshpoint doctor` show the effective value, and `normal` lets the agent add one line with the item count. OpenCode counts a message with several text parts as one reply (2026-12-21).

## 1.40.0

Correction detection follows `@meshpoint/sdk` 1.24.0: task prompts ("we need to", "lets", "can you"), "still" inside a question, "should have", "accidentally" without "you" and "stop <thing>" no longer count as corrections, so the checkpoint nudge quotes fewer task prompts. Measured on real sessions: precision 77% to 92% with no correction lost (2026-12-21).

## 1.39.1

`items put --json` works with `--item` arguments again; the flag was being read as an item argument and rejected (2026-12-21).

## 1.39.0

Two guards. A blocking check is run over the checkout before it is written: a rule the code already breaks in more than 10 files or 25 places is written as a warning instead, with the count and the glob's reach on stderr; `--block-anyway` skips the gate. In Claude Code, the block injected after a compaction ends with **This session before compaction**: the files the agent edited, the commands it ran more than once or that run tests, and the corrections the user typed, read from the transcript rather than summarized (2026-12-21).

## 1.38.0

`meshpoint connect mcp` prints how cloud agents reach the hosted MCP server at `https://api.meshpoint.dev/mcp` with a service-account token: Claude Code (`claude mcp add --transport http`, `.mcp.json`), Codex (`config.toml`), the Copilot coding agent (repository MCP configuration). The hosted server serves the same five tools; each takes the repository and branch (2026-12-21).

## 1.37.0

Personal memory. `meshpoint items put --me` writes items about how you work (your style, your tools, your machine) to your own memory: they reach your session start in every repository and harness under **Yours**, and nobody else's. `items retract` takes their ids as usual. The skill tells the agent to put a correction about how you work there. The MCP `meshpoint_items_put` tool takes `me: true`. `meshpoint export me` writes them into `~/.claude/rules/meshpoint-me.md` and a marked block in `~/.codex/AGENTS.md`, each only where the harness directory exists, for sessions without the hook. Team exports never carry personal items. Needs @meshpoint/sdk 1.23.0 and a platform with the `_me` scope (2026-12-21).

## 1.36.0

Rule cost. The hooks now report, with the counts they already send, which items an edit notice showed and which check fired, by item id. The platform keeps a lifetime count per item and the project page and the Monday digest list the costliest items: what each adds to every session-start block (tokens times sessions this week) against its confirmations, the edits it was shown at and whether its check ever fired. A check that has not fired in 90 days on an item at least that old becomes a retirement proposal for an admin: applying writes the item again without the check. Needs @meshpoint/sdk 1.22.0 and a platform that reads `items` in hook stats (2026-12-21).

## 1.35.0

Subagents get the rules. The Claude Code adapter adds a `SubagentStart` hook: every subagent Claude Code spawns with the Agent tool receives the same block the parent received at session start, team principles and the precedence sentence first, then the items, teammates and checkpoint. A subagent starts with a fresh context and never sees the parent's session-start hook output, so until now the agents that did most of the file work ran without the team's conventions. Run `meshpoint connect claude-code` once per connected repository (or at user scope) to add the hook to the settings file; existing hooks are kept.

An item id that is not a platform UUID, such as a review item's `gh-review-4770675118`, now shows whole in the session-start block, the edit notice and `items put` output instead of as an ambiguous eight-character prefix.

## 1.34.0

Rules in Claude Code's own binding format, and review instructions. `meshpoint export claude` writes the branch's conventions to `.claude/rules/meshpoint.md`, which Claude Code loads at launch with the weight of CLAUDE.md, and one `.claude/rules/meshpoint-<id>.md` per gotcha or convention that names files, with `paths:` front matter: Claude Code loads it when a matching file is read, written or edited, and never otherwise. Each scoped file ends with the precedence sentence. Claude Code's auto memory, where `export claude-memory` lands, is advisory since Claude Code 2.1.348; rules bind, and a teammate without Meshpoint, a subagent or Claude Code on the web reads them like any committed file. A rerun removes the file of an item that left recall and touches nothing else in the directory. Sessions with the hook leave conventions found in `.claude/rules/meshpoint.md` out of the session-start context.

`meshpoint export review` writes conventions and file gotchas as review instructions into a marked block in `REVIEW.md` at the repository root, the file Claude Code's `/code-review`, Code Review in Claude Ship and Kiro's reviewer read: flag a change that breaks a convention, with a convention's check spelled out as files and pattern and blocking ones marked; check the files that bite when the change touches them. The rest of the file is never touched.

Every rule target now scopes an item to files through its refs, its `applies` glob and the glob of its check, not refs alone. `export all` refreshes the Claude Code rules when `.claude` exists and `REVIEW.md` when the file exists.

## 1.33.0

Rules at the point of action. `--applies <glob>` after an item names the files it holds for; the edit hook shows the item before any write to a matching file, above the file's own items, with nothing to pattern-match (`--applies 'src/routes/**'` for "handlers return a Response, never throw"). Two such items per edit at most, on top of the two the file's refs select. In the study this follows, rules shown just before the write were violated 1.7% of the time against 38.1% for the same rules shown at session start.

The session-start inject and every edit notice that lists items now end with one precedence sentence: if an item disagrees with the code in this checkout, the code is right; say so, then confirm, retract or rewrite the item. One such sentence moved agents from following a stale instruction file 96% of the time to following the code 91% of the time in the study it comes from. The inject lists rules first: conventions (blocking ones at the top), then gotchas, decisions, the status, facts, todos; the token budget drops from the end.

Needs @meshpoint/sdk 1.21.0 and a platform that stores `applies` (2026-12-20).

## 1.32.0

A changed line counts. An item whose quoted line changed since it was written used to carry a `?` and nothing else; the memory regression benchmark showed agents read that as no mark. It now joins the Possibly stale list at session start (after items whose quote is gone) and leads the edit notice with the reason and the line as it reads now ("Possibly stale, the line holding `x` in src/a.ts changed since, now `const x = 3`: ..."). The way out when the item still holds is `meshpoint items confirm <id>`, which now pins the item to this checkout: the CLI derives its anchors again at HEAD and sends them with the commit, and the platform (same day) stores them and clears the mark. A file that moved, and a line range that changed on an item without quotes, keep the `?`.

## 1.31.0

Wider anchors. Any backticked quote pins once it is found verbatim in one of the item's files: identifiers as before, and now dotted and hyphenated names, settings, expressions and commands (`config.baseUrl`, `meshpoint-checkpoint`, `tag=next`, `extra: { limit: MAX }`, `npm run check`); a plain word in backticks pins only when the file holds it once. Identifier-shaped tokens outside backticks (camelCase, snake_case, dotted members) pin too. A quote written as `name()` pins `name`. On the memory regression benchmark the stale convention item is now marked in 11 of 14 scenarios (4 before) with no supporting item marked. The edit notice puts a stale item first and leads with the reason.

## 1.30.0

Verification by anchors. `items put` pins each item to the backticked identifiers in its text that it finds in the item's files (three per file, six per item), to line ranges written as `path:L10-L20`, and to quotes given with `--anchor <path>:<text>`; the receipt names the pins. Session start judges an item by its anchors: a quote gone from its file is stale (the inject's Possibly stale line says which), the line holding a quote changed since the item is `?`, a file that moved is `?` with the new path, and a file that changed in lines the item does not quote changes nothing. Items without anchors get theirs from their text as of their commit. The edit hook repeats a stale item's line with the reason when its file is edited; the Stop hook lists the checkout's stale items once per session when no checkpoint is due. Sightings carry the reason and the session id.

## 1.29.0

The MCP tool `meshpoint_items_put` takes `package` (`name[@range]`) and writes upstream memory the way `items put --package` does, also when the server runs outside a repository. The skill tells agents when knowledge belongs to a dependency and how to write it there.

## 1.28.0

Upstream memory. Session start reads the checkout's direct dependencies from package-lock.json, npm-shrinkwrap.json, pnpm-lock.yaml, yarn.lock or bun.lock (the lockfile stays local; only `name@version` pairs are sent, at most 300) and the inject shows matching team items under "Upstream". `meshpoint items put --package <name[@range]>` writes them (admins and owners); `items retract --package <name>` removes them. Exports carry them under "Dependencies" (AGENTS.md, rule files, Claude memory). Needs sdk 1.18.0.

## 1.27.0

The edit notice names a write held for review that names the file, marked "held for review; not yet the team's", so an admin editing the file sees what waits for them. Needs sdk 1.17.0.

## 1.26.0

Write receipts. `meshpoint items put` prints what it did instead of a JSON line: each item with its id prefix, kind, title, refs and check; what was superseded; what the platform held for review, with the proposal link and the reason (a project that reviews members' writes, or an item carrying a check); refs not found in the checkout. `--json` keeps the raw answer. The MCP tool `meshpoint_items_put` answers the same receipt. The skill tells the agent to relay the receipt and to say when items wait for an admin. Needs sdk 1.15.2 or later.

## 1.25.0

Organization-scope items. `meshpoint items put --org` writes items that reach every repository's session start (admins and owners; `items retract --org` takes them back). The session-start inject lists them under "Organization-wide" ahead of the repository's own items. `export agents` and every rule target (cursor, copilot, antigravity, kiro, junie) carry them under "Across the organization"; `export claude-memory` notes say they hold for every repository; `export kiro-memory` gives them the `Global` scope. Needs sdk 1.14.0.

## 1.24.0

`meshpoint export` reaches the harnesses' own files. `export cursor | copilot | antigravity | kiro | junie` writes the branch's conventions as an always-on rule file in that harness's format, plus a second file scoped to the repository paths the gotchas and conventions name (`.cursor/rules/meshpoint*.mdc`, `.github/instructions/meshpoint*.instructions.md`, `.agents/rules/meshpoint*.md`, `.kiro/steering/meshpoint*.md`, `.junie/rules/meshpoint.md`); Meshpoint owns the files and a rerun rewrites them. `export claude-memory` writes the durable items as notes into Claude Code's auto-memory directory for the repository with an indexed block in `MEMORY.md`, the directory Codex's `/import` reads too. `export kiro-memory` writes a Kiro memory import file (JSON Lines). `export all` refreshes `AGENTS.md` and every rule target whose directory the repository has. `--check` on each exits 1 when a file would change. Session-start context now leaves out items already in the Cursor and Antigravity rule files, and Claude Code's fallback to `AGENTS.md` (no `CLAUDE.md`) counts as committed too.

## 1.23.2

The correction detector behind the checkpoint nudge now comes from `@meshpoint/sdk` 1.13.0, where the platform shares it. No behavior change.

## 1.23.1

Glob matching for checks comes from `@meshpoint/sdk` 1.12.0, the one copy the platform's PR comment uses too. No behavior change.

## 1.23.0

`meshpoint check` runs the branch's convention checks over the checkout: every tracked file (or the files changed since `--changed <ref>`, or those under the paths given) against each live check's glob and pattern, one line per match with the file and line, exit 1 when anything matches. Detached checkouts take the remote's default branch; `--branch` picks another. `--json` for machines.

## 1.22.0

`meshpoint doctor --hooks` sends one synthetic SessionStart through each connected harness's installed hook, the way the harness runs it: the command string from its hooks file, through `sh`, the payload on stdin. It reports exit code, time, and whether the answer has that harness's shape and how much context it carries. Plugin harnesses (pi, opencode, openclaw) have no hook command and are listed as such.

## 1.21.0

`meshpoint why <path>` lists the branch's items about one file: those whose refs name it, then those written while it was being edited. `meshpoint blame <id>` prints one item's provenance: who wrote it, from which agent or review, when and at which commit, with its refs, state, confirmations and check. Both take `--json`.

## 1.20.0

The session-start block carries a budget line under its header: `Budget: 14 items, ~1,900 tokens; CLAUDE.md ~4,200 tokens.` The item count and tokens are what Meshpoint injected; each committed instruction file is listed with its own size, so the cost of memory sits next to the cost of the rules the harness reads on every turn.

## 1.19.1

A check glob ending in `**` (`scripts/**`) now matches every file beneath that directory; it matched nothing before.

## 1.19.0

Blocking convention checks and corrections that make a checkpoint due. `items put ... --check <glob> <pattern> --block` (or `check: {glob, pattern, block: true}` in the JSON form) marks a check an admin or owner wants enforced: in Claude Code the PreToolUse hook denies a matching edit with the convention, the matched text and the item id as the reason, so the agent rewrites the change; Codex and the other harnesses get the same line as a warning. The platform refuses a blocking check from a member. A blocked edit counts as a `check` run like a warning. Separately, the Stop hook now makes a checkpoint due after two corrections since the last checkpoint or nudge, before the twenty replies, so the mistake is written down while it is fresh; the nudge reads "2 corrections since the last one". Needs SDK 1.11.0.

## 1.16.0

Usage counts for the platform's memory usage report. The session-start hook records an `inject` run with the tokens of team knowledge it injected; the edit hook records a `notice` run with the items it showed. Both ride with the hook health counts (SDK 1.9.0 `units`) and appear in `meshpoint doctor` next to the other events. The project page and the Monday digest sum them for the week.

## 1.15.0

Correction capture, phase 1. The Stop hook reads the user's prompts out of the transcript and marks the ones that read as a correction of the previous reply: a short prompt that opens with an objection ("no,", "don't", "wrong", "wait", "why did you", "I said") or carries one ("it is still", "it did not", "should be", "looks the same", "I never", "needs to be fixed"). The checkpoint nudge quotes the newest three typed since the branch's last checkpoint, with the files the reply then touched, and asks the agent to write what the user meant as a convention or gotcha; the checkpoint skill says the same. Each detected correction counts as a `correction` run in the hook health counts, so `meshpoint doctor` and the project page show how often someone had to say it again. Measured on one week of the maintainer's own sessions before shipping: 28 prompts flagged out of 215 short ones, 26 of them corrections. Harnesses whose transcript carries no user turns (OpenCode, OpenClaw) get the nudge without quotes.

## 1.14.0

Convention checks, warn mode. `items put --item ... --check <glob> <pattern>` (or `check: {glob, pattern}` in the JSON form) attaches a rule to an item: the files it watches and a regular expression for the text that breaks it. The edit hook evaluates every check of the branch against the text about to be written (Edit new string, Write content, MultiEdit strings, notebook source, the added lines of a Codex patch) to a matching file and adds a warning line per rule that matches, on every edit, blocking nothing. Each warning counts as a `check` run in the hook health counts. The checkpoint skill explains when to add one. Needs SDK 1.8.0.

## 1.13.0

Hook health. Every hook run is counted per project in `~/.local/state/meshpoint/health/`: the event, whether the platform answered in time, the time spent. The counts ride along with the next capture, so the platform learns about runs that failed open once it is reachable again. `meshpoint doctor` prints the last 24 hours (`hooks` line: runs per event, fail-opens, ms per run). Needs SDK 1.7.0.

## 1.12.0

Refs may name a file in another repository. `items put` turns `other-repo/src/file.ts` (a checkout next to this one, named from the parent directory) and absolute paths inside another checkout into `<project>:<path>` refs; the platform then shows the item when someone edits that file in the other project, labelled `(from owner/repo)` in the edit notice. Verification skips refs into other projects. The checkpoint skill explains the form. Needs SDK 1.6.0.

## 1.11.0

`meshpoint import sessions --with-turns` names the harness that produced each transcript on the upload (SDK 1.5.0 `agent`), so pi and Codex sessions no longer appear on the platform as the CLI. The Codex hooks file now sets `additionalContextLimit` only on the events that can carry context and asks for the 3 s SessionEnd timeout Codex allows; Codex printed a warning for each on every run. Run `meshpoint connect codex` again to rewrite the file. New maintainer script `npm run conformance`: one real session per installed harness (Claude Code, Codex) with the hooks against a local stand-in platform, checking that the harness accepted every hook answer and that recall and capture arrived. It catches the 1.10.1 Stop hook answer.

## 1.10.1

The Claude Code and Codex `Stop` hook answered `{"decision":"continue"}` when no checkpoint was due. Claude Code's hook schema allows only `approve` or `block` there and reported a validation failure after every reply. The hook now answers `{}` like the other events; `block` with a reason when a checkpoint is due is unchanged.

## 1.10.0

The distillation prompts and parsers behind `import sessions` now come from `@meshpoint/sdk` 1.4.0, shared with the platform's console Distill action, so both paths send the model the same prompt for the same transcript. No change in behaviour.

## 1.9.0

`meshpoint context write [--file <path>]`: the session-start context (team knowledge with item ids, verification marks against this checkout, the stale list, teammates active) as a marked block in `AGENTS.md`, for a checkout without hooks: CI jobs and cloud agents logged in with a service account token. The block sits beside the conventions block from `export agents` and is replaced in place on rerun. `whoami` on a service account token shows the account under `service`.

## 1.8.0

`meshpoint mcp [--cwd <dir>]`: a stdio MCP server for agents without a hook (VS Code with Copilot, Claude Desktop, Zed, cloud agents). Tools: `meshpoint_recall` (the session-start block), `meshpoint_file_context` (the pre-edit notice, every call), `meshpoint_items_put`, `meshpoint_items_retract`, `meshpoint_items_confirm`. The server's instructions carry the checkpoint rules. `meshpoint connect mcp --project <repo>` writes the entry into `<repo>/.mcp.json` (Claude Code project scope, VS Code with Copilot); without `--project` it prints the entry and the user-level file per client. No capture, presence or nudge on this path.

## 1.7.0

`meshpoint export agents [--file <path>] [--check]` writes the branch's conventions into `AGENTS.md` as a marked block, one line per convention with its item id, for agents that read the file without a hook and for teammates without Meshpoint. Only the block is touched; a rerun refreshes it in place and `--check` exits 1 when it is out of date. The session-start context leaves out conventions the harness already reads from the file (Codex, Cursor, pi, opencode read `AGENTS.md`; Claude Code through `CLAUDE.md` or its `@AGENTS.md` import) and says how many are there. `connect` points at the command when the repository has no block yet.

## 1.6.0

`import sessions --help` prints the flags and runs nothing. Discovery reads transcript headers only, so a run starts within seconds. Per-session results are cached under `~/.local/state/meshpoint/import/cache/` (`--fresh` ignores them). Every proposed item carries a verbatim transcript quote as evidence, checked against the transcript; items without one are dropped. Items from a branch that is gone or already merged land on the default branch. After `connect`, the CLI says how many past sessions it found for the repository and the command to import them.

## 1.5.0

`import sessions --propose` sends the proposal to the platform and prints a console link; the review page shows every item per branch with checkboxes and editable fields, and the author or an admin applies it there. Nothing is written until then.

## 1.4.2

`import sessions --apply --from <items.json>` uploads a reviewed proposal file exactly as edited (delete entries, fix titles or bodies, change kinds; refs are re-read from the text). The dry run now prints the review path and that command. Saved proposals carry each item's session date and source harnesses.

## 1.4.1

Imports never write `status` items (a new status would supersede the branch's current one), and imported items carry the time of the newest session that produced them, so ranking and decay see their real age.

## 1.4.0

`meshpoint import sessions`: backfill a repository's memory from the harness transcripts already on the machine. Reads Claude Code, Codex, pi, opencode and Antigravity stores (Cursor best effort; OpenClaw keeps none), maps each session to a project by its recorded directory's origin remote, distills every session into items with your own agent CLI (`claude -p` or `codex exec`, no platform model), merges per branch (keys for conventions, recurring gotchas marked, supersedes against live items), drops items naming files the checkout no longer has, and writes a proposal plus a report under `~/.local/state/meshpoint/import/`. Dry run by default; `--apply` uploads with `import:<harness>` provenance; `--with-turns` also uploads the last 30 days of turns as sessions. Defaults to the current repository and 90 days; `--since` beyond that or `--all-repos` asks first (`--yes` skips).

## 1.3.0

Every capture carries the harness session id, so the console's Sessions view groups turns into exact runs. Depends on `@meshpoint/sdk` 1.3.0.

## 1.2.0

- `items put` takes `--supersedes <id>[,<id>]` and `--key <slot>` after an `--item` (and `supersedes`, `key` in the JSON form). Supersedes prefixes resolve like retract. The replaced item leaves recall with a link to its successor; a `status` item always replaces the branch's previous status.
- `status` and `todo` items unconfirmed for 30 days are left out of the inject and the edit notice, even when a cached blob still carries them.
- The skill explains supersedes, keys and decay. Depends on `@meshpoint/sdk` 1.2.0.

## 1.1.0

Memory follows the code.

- `items put` attaches each item's refs (repo-relative paths named in its text that exist in the checkout), the paths edited on the branch since the last checkpoint, and HEAD. Path-like tokens that resolve to nothing print `ref not found: <path>`.
- Session start verifies the branch's items against the checkout, with no model: every ref present and untouched since the item is verified (and counts as a confirmation), changed since is suspect (marked `?` in the inject), gone is stale (listed under "Possibly stale" for the agent to retract or rewrite). A checkout older than the item's commit skips it. Results go to the platform; three users seeing an item stale drop it from recall.
- Edit hook: before a file is edited (Claude Code `PreToolUse`, Codex `PreToolUse` on `apply_patch`), or right after (opencode `tool.execute.after`, pi `tool_result`, Cursor `postToolUse`), the agent gets the file's gotcha, decision and convention items and any teammate who touched the file in the last five minutes on any branch. One notice per file per session.
- Import nudge: the first session on a branch with no items and committed instruction files (CLAUDE.md, AGENTS.md, Cursor rules, Copilot instructions, Kiro steering) is asked once to run the new `meshpoint-import` skill, installed by every `connect`.
- `items confirm <id>...`.
- Depends on `@meshpoint/sdk` 1.1.0.

## 1.0.0

First stable release of the `meshpoint` CLI: login, connect, tap for Claude Code, Codex, Cursor, Antigravity, OpenClaw, pi and opencode, items, recall, device-code auth. Same behavior as 1.0.0-rc.4; depends on `@meshpoint/sdk` 1.0.0.
