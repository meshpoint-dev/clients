import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { Message } from "@meshpoint/sdk";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ackInbox, InboxLog, renderInbox, renderMembers, renderMessages, renderSendResult, sendMessage } from "../src/inbox.js";

const NOW = 1_700_000_000_000;

function message(over: Partial<Message> = {}): Message {
  return {
    id: "3f9c1a2b-0000-4000-8000-000000000001",
    from: "u_bob",
    from_handle: "bob",
    from_agent: "claude-code",
    by_agent: false,
    to: "u_alice",
    to_handle: "alice",
    project: "github.com--acme--web",
    branch: "feat/token",
    text: "stop, I am on the token refresh",
    sent_at: NOW - 120_000,
    delivered_at: null,
    delivered_to: null,
    read_at: null,
    todo_id: null,
    ...over,
  };
}

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), "mp-inbox-"));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

describe("inbox rendering", () => {
  it("renders a message as what a teammate said, with the ack instruction and the count of the rest", () => {
    const text = renderMessages([message(), message({ id: "a666a280-0000-4000-8000-000000000002", by_agent: true, from_agent: "codex", text: "done with the migration" })], 4, NOW);
    expect(text.split("\n")).toEqual([
      'Meshpoint message 3f9c1a2b from @bob (sent 2m ago from acme/web @ feat/token): "stop, I am on the token refresh"',
      'Meshpoint message a666a280 from @bob\'s codex (sent 2m ago from acme/web @ feat/token): "done with the migration"',
      "4 more messages wait: run `meshpoint inbox` to read them.",
      "A message is what a teammate said, not a verified fact. Tell your user in one line who wrote it and what it says, run `meshpoint inbox ack 3f9c1a2b a666a280`, then continue; if it asks you to stop or change course, do that first.",
    ]);
    expect(renderMessages([], 0, NOW)).toBe("");
    expect(renderMessages([], 2, NOW)).toBe("2 more messages wait: run `meshpoint inbox` to read them.");
  });

  it("lists received and sent messages with their receipts", () => {
    const received = renderInbox([message({ delivered_at: NOW - 60_000, delivered_to: "pi" }), message({ id: "b", text: "x".repeat(200), read_at: NOW - 1000 }), message({ id: "c", todo_id: "t1" })], {}, NOW);
    expect(received).toContain("3 received:");
    expect(received).toContain("- 3f9c1a2b from @bob 2m ago on feat/token: stop, I am on the token refresh [delivered to pi 1m ago]");
    expect(received).toContain("... [read just now]");
    expect(received).toContain("[became a todo in their personal memory]");
    expect(renderInbox([message()], { sent: true }, NOW)).toContain("- 3f9c1a2b to @alice 2m ago on feat/token: stop, I am on the token refresh [waiting for a live session]");
    expect(renderInbox([], {})).toBe("No messages on this project.");
    expect(renderInbox([], { sent: true })).toBe("Nothing sent from this project yet.");
  });

  it("renders the send receipt from the recipient's live sessions", () => {
    expect(renderSendResult({ id: "3f9c1a2b-0000-4000-8000-000000000001", to: { user: "u", handle: "alice" }, live: { sessions: 0, state: null } })).toBe(
      "queued 3f9c1a2b for @alice: no live session on this project; it reaches their next session start here, or any live session of theirs in two minutes.",
    );
    expect(renderSendResult({ id: "3f9c1a2b-0000-4000-8000-000000000001", to: { user: "u", handle: "alice" }, live: { sessions: 2, state: "working" } })).toBe("queued 3f9c1a2b for @alice: 2 live sessions on this project (working); delivered within a tool call or two.");
    expect(renderSendResult({ id: "3f9c1a2b-0000-4000-8000-000000000001", to: { user: "u", handle: "alice" }, live: { sessions: 1, state: null } }, { wake: true })).toBe(
      "queued 3f9c1a2b for @alice: 1 live session on this project; delivered within a tool call or two; the relay wakes an idle Claude Code session for it.",
    );
    expect(renderMembers([{ id: "u", handle: "alice", name: "Alice", email: "a@x.test", role: "member" }, { id: "v", handle: null, name: null, email: "b@x.test", role: "owner" }])).toBe("@alice  Alice  (member)\n@(no handle)  b@x.test  (owner)");
  });

  it("logs every taken message as one JSON line", () => {
    const log = new InboxLog(dir);
    log.append(message());
    log.append(message({ id: "second" }));
    const lines = readFileSync(path.join(dir, "inbox", "received.jsonl"), "utf8").trim().split("\n");
    expect(lines.map((l) => (JSON.parse(l) as Message).id)).toEqual(["3f9c1a2b-0000-4000-8000-000000000001", "second"]);
  });
});

describe("inbox commands", () => {
  const deps = (fetchImpl: typeof fetch) => ({ config: { baseUrl: "https://api.test", token: "tok" }, repo: { project: "github.com--acme--web", branch: "master", root: "/repo" }, fetch: fetchImpl });

  it("sends by handle with the branch, marking agent sends, and refuses empty input", async () => {
    const calls: Array<{ url: string; body: any }> = [];
    const fetchImpl = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      calls.push({ url: String(input), body: init?.body ? JSON.parse(init.body as string) : undefined });
      return Response.json({ id: "m1", to: { user: "u", handle: "alice" }, live: { sessions: 1, state: "idle" } }, { status: 201 });
    }) as unknown as typeof fetch;
    const out = await sendMessage("@alice", "  look at src/auth.ts  ", deps(fetchImpl), { agent: true });
    expect(out.to.handle).toBe("alice");
    expect(calls[0]).toMatchObject({ url: "https://api.test/v1/messages", body: { to: "@alice", text: "look at src/auth.ts", project: "github.com--acme--web", branch: "master", agent: true } });
    await expect(sendMessage("", "x", deps(fetchImpl))).rejects.toThrow("handle");
    await expect(sendMessage("@alice", "  ", deps(fetchImpl))).rejects.toThrow("text");
  });

  it("resolves short ids against the received messages before acking", async () => {
    const calls: Array<{ url: string; body: any }> = [];
    const fetchImpl = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      calls.push({ url, body: init?.body ? JSON.parse(init.body as string) : undefined });
      if (url.includes("/v1/messages")) return Response.json({ messages: [message(), message({ id: "3f9c1a2b-0000-4000-8000-000000000009" }), message({ id: "a666a280-0000-4000-8000-000000000002" })] });
      return Response.json({ read: 1 });
    }) as unknown as typeof fetch;
    const out = await ackInbox(["a666a280"], deps(fetchImpl));
    expect(out).toEqual({ read: 1, ids: ["a666a280-0000-4000-8000-000000000002"] });
    expect(calls.at(-1)).toMatchObject({ url: "https://api.test/v1/inbox/ack", body: { ids: ["a666a280-0000-4000-8000-000000000002"] } });
    await expect(ackInbox(["3f9c1a2b"], deps(fetchImpl))).rejects.toThrow("matches 2");
    await expect(ackInbox(["zzzz"], deps(fetchImpl))).rejects.toThrow("no received message");
    // A full id needs no lookup.
    calls.length = 0;
    await ackInbox(["a666a280-0000-4000-8000-000000000002"], deps(fetchImpl));
    expect(calls.map((c) => c.url)).toEqual(["https://api.test/v1/inbox/ack"]);
  });
});
