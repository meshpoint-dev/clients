import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { MANAGED_EVENTS } from "../src/claude-code/settings.js";
import { PROJECT_SETTINGS_FILE } from "../src/config.js";
import { IF_PROJECT_FILE_FLAG, KIRO_POWER_EVENTS, kiroPowerFiles, managedClaudeCodeSettings, onlyMarkedRepos, writeKiroPower } from "../src/fleet.js";

const dir = mkdtempSync(path.join(tmpdir(), "meshpoint-fleet-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

describe("fleet", () => {
  it("prints the connect hook entries with the opt-in flag for managed settings", () => {
    const settings = managedClaudeCodeSettings();
    const events = Object.keys(settings.hooks ?? {});
    expect(events.sort()).toEqual(MANAGED_EVENTS.map((e) => e.event).sort());
    for (const groups of Object.values(settings.hooks ?? {})) {
      for (const g of groups) for (const h of g.hooks) expect(h.command).toBe(`meshpoint tap claude-code ${IF_PROJECT_FILE_FLAG}`);
    }
    expect(settings.hooks?.PreToolUse?.[0]?.matcher).toBe("Edit|Write|MultiEdit|NotebookEdit");
  });

  it("treats a checkout as a project only when it carries the project file", () => {
    const repo = { project: "p", branch: "master", root: dir };
    const gated = onlyMarkedRepos(() => repo);
    expect(gated(dir)).toBeNull();
    writeFileSync(path.join(dir, PROJECT_SETTINGS_FILE), "{}\n");
    expect(gated(dir)).toEqual(repo);
    expect(onlyMarkedRepos(() => null)(dir)).toBeNull();
  });

  it("writes a Kiro power whose hooks run the tap with the opt-in flag", () => {
    const power = path.join(dir, "power");
    const files = writeKiroPower(power);
    expect(files.map((f) => path.relative(power, f)).sort()).toEqual(["hooks.json", "plugin.json", "skills/meshpoint/SKILL.md"]);
    const hooks = JSON.parse(readFileSync(path.join(power, "hooks.json"), "utf8"));
    expect(Object.keys(hooks.hooks)).toEqual([...KIRO_POWER_EVENTS]);
    expect(hooks.hooks.Stop).toEqual([{ command: "meshpoint", args: ["tap", "kiro", IF_PROJECT_FILE_FLAG] }]);
    expect(JSON.parse(readFileSync(path.join(power, "plugin.json"), "utf8")).name).toBe("meshpoint");
    expect(kiroPowerFiles()["skills/meshpoint/SKILL.md"]).toMatch(/^---\nname: meshpoint\n/);
  });
});
