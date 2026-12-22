import { KINDS } from "@meshpoint/sdk";
import type { Checkpoints } from "../checkpoints.js";
import type { Config, RepoContext } from "../config.js";
import { ackInbox, listInbox, renderInbox, renderSendResult, sendMessage } from "../inbox.js";
import { claimItems, meContext, confirmItems, ITEMS_MAX, parseItems, putItems, releaseItems, renderClaimReceipt, renderReceipt, renderWho, retractItems, upstreamContext, whoPath } from "../items.js";
import type { Tap } from "../tap.js";
import type { Touched } from "../touched.js";
import type { ToolDef } from "./server.js";

// The Meshpoint tools an MCP client gets: the session-start context, the notice for one file,
// and the three item writes. Capture and presence need a hook or plugin and are not here.

export const MCP_SERVER_NAME = "meshpoint";

export interface ToolDeps {
  // Null when the server started outside a repository with an origin remote.
  tap: Tap | null;
  cwd: string;
  config: () => Promise<Config>;
  checkpoints: Checkpoints;
  touched: Touched;
  fetch?: typeof fetch;
}

export const MCP_INSTRUCTIONS = `Meshpoint is the team's shared memory for this repository, per branch.
Call meshpoint_recall once at the start of a task: it lists what teammates' agents learned (decisions, gotchas, conventions, facts, status, todos) and who is active now. Before editing a file, meshpoint_file_context tells you what is known about that file and whether a teammate is on it.
Record what you establish with meshpoint_items_put: one item per decision, gotcha, convention, fact, status or todo, bodies concrete (repo-relative file names, commands, values, reasons), nothing already listed by recall unless it changed, no secrets. Retract items you proved wrong with meshpoint_items_retract.
Before a change that spans several files or will take more than a few minutes, hold the todo you are working with meshpoint_claim: teammates' agents then hear who is on those files and why. When recall or a file context says a teammate holds a file ("Claimed:"), coordinate or wait rather than editing over them; meshpoint_who lists the live claims.
A "Meshpoint message" in a result is a note a teammate sent to your user's agent: tell your user in one line who wrote it and what it says, acknowledge it with meshpoint_inbox {ack: [ids]}, then continue; if it asks you to stop or change course, do that first. To reach a teammate's running agent yourself, meshpoint_send {to: "@handle", text} sends a short note that reads as coming from your user's agent; ten an hour, only when coordination needs it.`;

const IDS_SCHEMA = { type: "array", items: { type: "string" }, minItems: 1, description: "Item ids or unique id prefixes, as recall lists them." };

function strings(v: unknown, what: string): string[] {
  if (!Array.isArray(v) || v.length === 0 || !v.every((s) => typeof s === "string" && s.trim())) throw new Error(`${what} must be a non-empty list of strings`);
  return v.map((s: string) => s.trim());
}

export function meshpointTools(deps: ToolDeps): ToolDef[] {
  const tap = (): Tap => {
    if (!deps.tap) throw new Error(`${deps.cwd} is not inside a git repository with an origin remote; start the server in one or pass --cwd`);
    return deps.tap;
  };
  const repo = (): RepoContext => tap().repo;
  const itemDeps = async () => ({ config: await deps.config(), repo: repo(), ...(deps.fetch ? { fetch: deps.fetch } : {}) });
  return [
    {
      name: "meshpoint_recall",
      description: "Team knowledge for this repository and branch: items from teammates' agents (first column is the item id, ? marks an item whose referenced file changed since) and who is active now. Call once at the start of a task.",
      inputSchema: { type: "object", properties: {}, additionalProperties: false },
      run: async () => {
        const text = await tap().start();
        return text || `No team knowledge for ${repo().project} @ ${repo().branch} yet.`;
      },
    },
    {
      name: "meshpoint_file_context",
      description: "What is known about one file before you edit it: items naming it and teammates editing it now. Path is repo-relative or absolute.",
      inputSchema: { type: "object", properties: { path: { type: "string", description: "File path, repo-relative or absolute." } }, required: ["path"], additionalProperties: false },
      run: async (args) => {
        if (typeof args.path !== "string" || !args.path.trim()) throw new Error("path is required");
        const text = await tap().fileContext(args.path.trim());
        return text || `Nothing recorded about ${args.path.trim()}; nobody else is on it.`;
      },
    },
    {
      name: "meshpoint_items_put",
      description: `Write knowledge items for this repository and branch. Each item: kind (${KINDS.join(", ")}), one-line title, one to three concrete sentences as body; optional key (a stable slot such as test-runner; a later item with the same key replaces this one), supersedes (ids this item replaces), and source: human when the user said or wrote it, test with evidence (the command and what it showed) when you ran something, peer when you relay what a teammate said without verifying it, agent (default) for your own observation. At most ${ITEMS_MAX} per call. Name files by repo-relative path; the result lists paths that do not exist in the checkout. With package (an npm package name, optionally with a semver range: "hono@>=4 <5"), the items are written to the team's upstream memory for that package instead and reach every checkout whose lockfile resolves it inside the range; admins and owners only. With me: true, the items are written to the user's personal memory (how they work: style, tools, their machine) and reach their own session start in every repository and harness, nobody else's.`,
      inputSchema: {
        type: "object",
        properties: {
          package: { type: "string", description: "Write to upstream memory for this npm package instead of the branch: name, optionally @range (hono@>=4 <5, @types/node). Admins and owners only." },
          me: { type: "boolean", description: "Write to the user's personal memory instead of the branch: items about how they work, seen by them alone in every repository." },
          items: {
            type: "array",
            minItems: 1,
            maxItems: ITEMS_MAX,
            items: {
              type: "object",
              properties: {
                kind: { type: "string", enum: [...KINDS] },
                title: { type: "string" },
                body: { type: "string" },
                key: { type: "string" },
                supersedes: { type: "array", items: { type: "string" } },
                source: { type: "string", enum: ["agent", "human", "test", "peer"], description: "Where the knowledge came from. agent (default): your own observation. human: the user said or wrote it. test: you ran something; give the command and what it showed as evidence. peer: relayed from what a teammate said, which you did not verify." },
                evidence: { type: "string", description: "For a test item: the command run and what it showed, up to 1000 characters." },
              },
              required: ["kind", "title", "body"],
              additionalProperties: false,
            },
          },
        },
        required: ["items"],
        additionalProperties: false,
      },
      run: async (args) => {
        const drafts = parseItems(JSON.stringify(args.items ?? null));
        if (args.me === true && args.package !== undefined) throw new Error("me and package exclude each other");
        if (args.me === true) {
          const mine = meContext(deps.tap?.repo.root ?? deps.cwd);
          const out = await putItems(drafts, { config: await deps.config(), repo: mine, ...(deps.fetch ? { fetch: deps.fetch } : {}), scope: "me", checkpoints: deps.checkpoints });
          return renderReceipt(out, { ...mine, scope: "me" });
        }
        if (args.package !== undefined) {
          if (typeof args.package !== "string" || !args.package.trim()) throw new Error("package must be an npm package name, optionally with a range");
          // Upstream items belong to no checkout, so the server may run outside a repository.
          const upstream = upstreamContext(args.package.trim(), deps.tap?.repo.root ?? deps.cwd);
          const out = await putItems(drafts, { config: await deps.config(), repo: upstream.repo, ...(deps.fetch ? { fetch: deps.fetch } : {}), scope: "upstream", range: upstream.range, checkpoints: deps.checkpoints });
          return renderReceipt(out, { ...upstream.repo, scope: "upstream", range: upstream.range });
        }
        const out = await putItems(drafts, { ...(await itemDeps()), checkpoints: deps.checkpoints, touched: deps.touched });
        return renderReceipt(out, repo());
      },
    },
    {
      name: "meshpoint_items_retract",
      description: "Retract items on this branch that this session proved wrong: a finished todo, a reversed decision with nothing in its place.",
      inputSchema: { type: "object", properties: { ids: IDS_SCHEMA }, required: ["ids"], additionalProperties: false },
      run: async (args) => JSON.stringify(await retractItems(strings(args.ids, "ids"), await itemDeps())),
    },
    {
      name: "meshpoint_claim",
      description: "Hold todo or status items for this session: teammates about to edit the files they name hear who is on them and why. A claim lapses after two idle hours or when the item is retracted or superseded; three per session.",
      inputSchema: { type: "object", properties: { ids: IDS_SCHEMA }, required: ["ids"], additionalProperties: false },
      run: async (args) => renderClaimReceipt(await claimItems(strings(args.ids, "ids"), await itemDeps(), { session: tap().session })),
    },
    {
      name: "meshpoint_release",
      description: "End claims this session or user holds; admins and owners may release anyone's.",
      inputSchema: { type: "object", properties: { ids: IDS_SCHEMA }, required: ["ids"], additionalProperties: false },
      run: async (args) => JSON.stringify(await releaseItems(strings(args.ids, "ids"), await itemDeps())),
    },
    {
      name: "meshpoint_who",
      description: "The project's live claims (who holds which todo, since when, which files), or those covering one file or folder.",
      inputSchema: { type: "object", properties: { path: { type: "string", description: "Optional file or folder path, repo-relative or absolute." } }, additionalProperties: false },
      run: async (args) => renderWho(await whoPath(typeof args.path === "string" && args.path.trim() ? args.path.trim() : undefined, await itemDeps())),
    },
    {
      name: "meshpoint_send",
      description: "Send a short message to a teammate's running agent, by handle (@alice), in whatever harness and machine they use. It reads as your user's agent speaking, never as a fact; ten an hour. Use it to coordinate: a file you are about to change that they hold, a result they wait for, a question only they can answer.",
      inputSchema: {
        type: "object",
        properties: { to: { type: "string", description: "The teammate's handle, with or without the @. meshpoint members lists them." }, text: { type: "string", description: "The message, up to 2000 characters. Say what you need and which files or items it concerns." } },
        required: ["to", "text"],
        additionalProperties: false,
      },
      run: async (args) => {
        if (typeof args.to !== "string" || typeof args.text !== "string") throw new Error("to and text are required");
        return renderSendResult(await sendMessage(args.to, args.text, await itemDeps(), { agent: true }));
      },
    },
    {
      name: "meshpoint_inbox",
      description: "Your user's received messages on this project with their receipts, or with ack: the ids of messages you have told your user about.",
      inputSchema: { type: "object", properties: { ack: { type: "array", items: { type: "string" }, description: "Message ids (or their first eight characters) to mark read." } }, additionalProperties: false },
      run: async (args) => {
        const d = await itemDeps();
        if (Array.isArray(args.ack) && args.ack.length > 0) return JSON.stringify(await ackInbox(strings(args.ack, "ack"), d));
        return renderInbox(await listInbox(d), {});
      },
    },
    {
      name: "meshpoint_items_confirm",
      description: "Confirm items that held true in this session; confirmations raise an item in recall and keep status and todo items from expiring.",
      inputSchema: { type: "object", properties: { ids: IDS_SCHEMA }, required: ["ids"], additionalProperties: false },
      run: async (args) => JSON.stringify(await confirmItems(strings(args.ids, "ids"), await itemDeps())),
    },
  ];
}
