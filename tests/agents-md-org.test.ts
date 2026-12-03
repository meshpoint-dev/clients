import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { BLOCK_END, BLOCK_START, exportOrgBlock, ORG_END, ORG_START } from "../src/agents-md.js";

const block = `${ORG_START}\n## Team-wide conventions\nKept by Meshpoint.\n\n### Conventions\n- Run the tests before every push. <!-- mp:a1 -->\n${ORG_END}`;

describe("export agents --org", () => {
  it("creates a file, keeps a project block beside the org block, and replaces in place", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "mp-org-"));
    const file = path.join(dir, "AGENTS.md");

    const created = exportOrgBlock(block, file);
    expect(created).toEqual({ file, created: true, changed: true });
    expect(readFileSync(file, "utf8")).toBe(`# Agent instructions\n\n${block}\n`);

    const project = `${BLOCK_START}\n## Team conventions\n- Local rule. <!-- mp:p1 -->\n${BLOCK_END}`;
    writeFileSync(file, `# Mine\n\n${project}\n`);
    expect(exportOrgBlock(block, file)).toEqual({ file, created: false, changed: true });
    const both = readFileSync(file, "utf8");
    expect(both).toContain(project);
    expect(both).toContain(block);
    expect(both.indexOf(project)).toBeLessThan(both.indexOf(block));

    const fresh = block.replace("Run the tests before every push.", "Run the whole test suite before every push.");
    expect(exportOrgBlock(fresh, file, { check: true })).toEqual({ file, created: false, changed: true });
    expect(readFileSync(file, "utf8")).toBe(both);
    expect(exportOrgBlock(fresh, file)).toEqual({ file, created: false, changed: true });
    expect(readFileSync(file, "utf8")).toContain("Run the whole test suite before every push.");
    expect(readFileSync(file, "utf8")).not.toContain("Run the tests before every push.");
    expect(exportOrgBlock(fresh, file)).toEqual({ file, created: false, changed: false });
  });

  it("refuses text that is not an org block", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "mp-org-"));
    expect(() => exportOrgBlock("## not a block", path.join(dir, "AGENTS.md"))).toThrow(/org block/);
  });
});
