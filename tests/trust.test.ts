import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { antigravityTrust, codexTrust, cursorStatePath, cursorTrust, trustChecks } from "../src/trust.js";

const home = mkdtempSync(path.join(tmpdir(), "mp-trust-"));
const root = path.join(home, "work", "repo");
mkdirSync(root, { recursive: true });
afterAll(() => rmSync(home, { recursive: true, force: true }));

describe("folder trust", () => {
  it("reads Codex project trust and hook review state from config.toml", () => {
    const env = { CODEX_HOME: path.join(home, "codex") };
    mkdirSync(env.CODEX_HOME);
    const file = path.join(env.CODEX_HOME, "config.toml");
    expect(codexTrust({ root, home, env })).toMatchObject({ id: "trust:codex", status: "info" });

    writeFileSync(file, `model = "x"\n\n[projects."${path.join(home, "other")}"]\ntrust_level = "trusted"\n\n[projects."${root}"]\ntrust_level = "untrusted"\n`);
    expect(codexTrust({ root, home, env })).toMatchObject({ status: "fail", detail: expect.stringContaining("codex --trust") });

    // A parent folder's entry does not cover the repo.
    writeFileSync(file, `[projects."${path.join(home, "work")}"]\ntrust_level = "trusted"\n`);
    expect(codexTrust({ root, home, env })).toMatchObject({ status: "fail", detail: expect.stringContaining("codex --trust") });

    writeFileSync(file, `[projects."${root}"]\ntrust_level = "trusted"\n`);
    expect(codexTrust({ root, home, env })).toMatchObject({ status: "fail", detail: expect.stringContaining("await review") });

    writeFileSync(file, `[projects."${root}"]\ntrust_level = "trusted"\n\n[hooks.state."${path.join(root, ".codex", "hooks.json")}:SessionStart:0:0"]\ntrusted_hash = "sha256:abc"\n`);
    expect(codexTrust({ root, home, env })).toMatchObject({ status: "ok", detail: `trusted (projects entry ${root}), hook definitions reviewed` });
  });

  it("scans the Cursor state store for the workspace's trust record", () => {
    const env = { XDG_CONFIG_HOME: path.join(home, "xdg") };
    const file = cursorStatePath(home, env);
    if (process.platform !== "linux") return;
    expect(cursorTrust({ root, home, env })).toMatchObject({ status: "info" });
    mkdirSync(path.dirname(file), { recursive: true });
    const record = (p: string, trusted: boolean) => `{"uri":{"$mid":1,"path":"${p}","scheme":"file"},"trusted":${trusted}}`;
    writeFileSync(file, `SQLite format 3\u0000garbage content.trust.model.key{"uriTrustInfo":[${record("/elsewhere", true)},${record(root, false)}]}more`);
    expect(cursorTrust({ root, home, env })).toMatchObject({ status: "fail", detail: expect.stringContaining("Manage Workspace Trust") });
    writeFileSync(file, `binary${record(path.join(home, "work"), true)}tail`);
    expect(cursorTrust({ root, home, env })).toMatchObject({ status: "ok", detail: "workspace trusted" });
  });

  it("reads the Antigravity CLI trusted workspaces and points at the App store otherwise", () => {
    expect(antigravityTrust({ root, home, env: {} })).toMatchObject({ status: "info", detail: expect.stringContaining("Settings > Projects") });
    const dir = path.join(home, ".gemini", "antigravity-cli");
    mkdirSync(dir, { recursive: true });
    writeFileSync(path.join(dir, "settings.json"), JSON.stringify({ trustedWorkspaces: ["/elsewhere"] }));
    expect(antigravityTrust({ root, home, env: {} })).toMatchObject({ status: "fail", detail: expect.stringContaining("trustedWorkspaces") });
    writeFileSync(path.join(dir, "settings.json"), JSON.stringify({ trustedWorkspaces: [root] }));
    expect(antigravityTrust({ root, home, env: {} })).toMatchObject({ status: "ok" });
  });

  it("checks only the harnesses that gate project hooks on trust", () => {
    const ids = trustChecks(["claude-code", "codex", "opencode", "antigravity"], { root, home, env: {} }).map((c) => c.id);
    expect(ids).toEqual(["trust:codex", "trust:antigravity"]);
  });
});
