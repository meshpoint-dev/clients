import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { Health } from "../src/health.js";

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), "mp-health-"));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

describe("Health units", () => {
  it("sums units per event on disk, sends them with the counts and merges them back after a failed send", () => {
    const h = new Health(dir);
    const t = 1_700_000_000_000;
    h.record("p", "inject", true, 0, t, 900);
    h.record("p", "inject", true, 0, t + 1, 300);
    h.record("p", "notice", true, 0, t + 2, 4);
    h.record("p", "edit", true, 12, t + 3);
    expect(h.recent("p", t + 10)).toEqual([
      { event: "inject", fired: 2, failed: 0, ms: 0, units: 1200 },
      { event: "notice", fired: 1, failed: 0, ms: 0, units: 4 },
      { event: "edit", fired: 1, failed: 0, ms: 12 },
    ]);
    const taken = h.take("p", "codex");
    expect(taken.stats).toEqual([
      { harness: "codex", event: "inject", fired: 2, failed: 0, ms: 0, units: 1200 },
      { harness: "codex", event: "notice", fired: 1, failed: 0, ms: 0, units: 4 },
      { harness: "codex", event: "edit", fired: 1, failed: 0, ms: 12 },
    ]);
    expect(h.take("p", "codex").stats).toEqual([]);
    h.record("p", "inject", true, 0, t + 4, 100);
    taken.restore();
    expect(h.take("p", "codex").stats).toEqual([
      { harness: "codex", event: "inject", fired: 3, failed: 0, ms: 0, units: 1300 },
      { harness: "codex", event: "notice", fired: 1, failed: 0, ms: 0, units: 4 },
      { harness: "codex", event: "edit", fired: 1, failed: 0, ms: 12 },
    ]);
  });

  it("counts the items a notice showed and the check that fired, per id, and merges them back after a failed send", () => {
    const h = new Health(dir);
    const t = 1_700_000_000_000;
    h.record("p", "notice", true, 0, t, 2, ["a1", "b2"]);
    h.record("p", "notice", true, 0, t + 1, 1, ["a1"]);
    h.record("p", "check", true, 0, t + 2, 0, ["c3"]);
    h.record("p", "check", true, 0, t + 3, 0, ["c3"]);
    expect(h.recent("p", t + 10)).toEqual([
      { event: "notice", fired: 2, failed: 0, ms: 0, units: 3 },
      { event: "check", fired: 2, failed: 0, ms: 0 },
    ]);
    const taken = h.take("p", "claude-code");
    expect(taken.stats).toEqual([
      { harness: "claude-code", event: "notice", fired: 2, failed: 0, ms: 0, units: 3, items: { a1: 2, b2: 1 } },
      { harness: "claude-code", event: "check", fired: 2, failed: 0, ms: 0, items: { c3: 2 } },
    ]);
    h.record("p", "check", true, 0, t + 4, 0, ["c3", "d4"]);
    taken.restore();
    expect(h.take("p", "claude-code").stats.find((s) => s.event === "check")).toEqual({ harness: "claude-code", event: "check", fired: 3, failed: 0, ms: 0, items: { c3: 3, d4: 1 } });
  });
});
