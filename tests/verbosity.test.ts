import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { PROJECT_SETTINGS_FILE, readProjectSettings, resolveVerbosity, writeProjectSettings } from "../src/config.js";

const dir = mkdtempSync(path.join(tmpdir(), "meshpoint-verbosity-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

describe("verbosity", () => {
  it("defaults to quiet, takes the user config next, and lets the project file win", () => {
    expect(resolveVerbosity(dir, null)).toEqual({ value: "quiet", source: "default" });
    expect(resolveVerbosity(dir, { verbosity: "normal" })).toEqual({ value: "normal", source: "user" });
    writeProjectSettings(dir, { verbosity: "quiet" });
    expect(resolveVerbosity(dir, { verbosity: "normal" })).toEqual({ value: "quiet", source: "project" });
    expect(resolveVerbosity(null, { verbosity: "normal" })).toEqual({ value: "normal", source: "user" });
  });

  it("keeps unknown keys of the project file and ignores values it does not know", () => {
    const file = path.join(dir, PROJECT_SETTINGS_FILE);
    writeFileSync(file, JSON.stringify({ other: 1, verbosity: "loud" }));
    expect(readProjectSettings(dir)).toEqual({});
    writeProjectSettings(dir, { verbosity: "normal" });
    expect(JSON.parse(readFileSync(file, "utf8"))).toEqual({ other: 1, verbosity: "normal" });
    writeFileSync(file, "not json");
    expect(readProjectSettings(dir)).toEqual({});
  });
});
