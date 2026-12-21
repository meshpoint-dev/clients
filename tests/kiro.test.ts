import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it, vi } from "vitest";
import { Checkpoints } from "../src/checkpoints.js";
import { runKiroTap } from "../src/kiro/tap.js";
import { Spool } from "../src/spool.js";
import type { TapDeps } from "../src/claude-code/tap.js";

const dir = mkdtempSync(path.join(tmpdir(), "meshpoint-kiro-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

function deps(): TapDeps {
  const fetchImpl = vi.fn(async (input: string | URL | Request) => {
    const url = String(input);
    if (url.includes("/v1/recall")) return Response.json({ project: "p", branch: "master", checkpoint: null, items: [{ id: "d1aaaaaa-1", kind: "decision", title: "Use KV", body: "edge speed", branch: "master", created_at: 1, confirmations: 0, retracted: 0, provenance: "" }], generated_at: 1, source: "do" });
    if (url.includes("/v1/presence")) return Response.json({ presence: [] });
    return Response.json({ ok: true }, { status: 202 });
  });
  return {
    config: { baseUrl: "https://api.test", token: "tok" },
    repo: () => ({ project: "p", branch: "master", root: "/repo" }),
    readTranscript: () => "",
    spool: new Spool(path.join(dir, "spool")),
    checkpoints: new Checkpoints(dir),
    fetch: fetchImpl as unknown as typeof fetch,
    presenceWaitMs: 0,
  };
}

describe("kiro tap", () => {
  it("answers in the Agent Plugins shape: additional_context at session start, nothing on a plain stop", async () => {
    const d = deps();
    const start = JSON.parse(await runKiroTap({ hook_event_name: "SessionStart", session_id: "k1", cwd: "/repo" }, d));
    expect(Object.keys(start)).toEqual(["additional_context"]);
    expect(start.additional_context).toContain("Use KV");
    expect(await runKiroTap({ hook_event_name: "UserPromptSubmit", session_id: "k1", cwd: "/repo", prompt: "hi" }, d)).toBe("{}");
    expect(await runKiroTap({ hook_event_name: "Stop", session_id: "k1", cwd: "/repo" }, d)).toBe("{}");
    expect(d.spool.read("k1").map((t) => t.body)).toEqual(["[user] hi"]);
  });
});
