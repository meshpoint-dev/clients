import { describe, expect, it } from "vitest";
import { anchorCandidates, deriveAnchors, lineRanges, parseAnchorFlag } from "../src/anchors.js";

describe("anchors", () => {
  const texts = (cs: ReturnType<typeof anchorCandidates>) => cs.map((c) => (c.once ? `${c.text}?` : c.text));

  it("takes backticked quotes of any shape, plain words only once-in-file, and leaves paths, versions, URLs and flags", () => {
    expect(texts(anchorCandidates("Use `matchesGlob` from `@meshpoint/sdk`; `DEFAULT_FLUSH_MAX_TURNS` is 200 (`npm test`, `redact`, `src/x.ts`, `v1.2.3`, `--block`, `https://x.dev/a.b`, `ab_c`, `ab_`, `config.toml`)."))).toEqual(["matchesGlob", "@meshpoint/sdk", "DEFAULT_FLUSH_MAX_TURNS", "npm test", "redact?", "ab_c"]);
    expect(anchorCandidates("no quotes here")).toEqual([]);
  });

  it("keeps expressions, hyphenated names and settings verbatim and trims a call's parentheses", () => {
    expect(texts(anchorCandidates("`upgradeItems()` runs after `purge(` sets `extra: { additionalContextLimit: CONTEXT_LIMIT }`; the skill is `meshpoint-checkpoint` and `.npmrc` has `tag=next`; events are `{ event }`, `RULES` is a template."))).toEqual([
      "upgradeItems",
      "purge?",
      "extra: { additionalContextLimit: CONTEXT_LIMIT }",
      "meshpoint-checkpoint",
      "tag=next",
      "{ event }",
      "RULES",
      "additionalContextLimit",
      "CONTEXT_LIMIT",
    ]);
  });

  it("takes identifier-shaped bare tokens and leaves prose, paths, globals and tool names", () => {
    expect(texts(anchorCandidates("src/agents-md.ts applyBlock(existing, block) finds BLOCK_START and BLOCK_END; publishConfig.tag in package.json pins it. GitHub reads README.md; JSON.parse(x) and console.log stay. See github.com--acme--api:src/a.ts, Node.js and TypeScript."))).toEqual([
      "applyBlock",
      "BLOCK_START",
      "BLOCK_END",
      "publishConfig.tag",
    ]);
  });

  it("reads line ranges for files that exist", () => {
    const exists = (p: string) => p === "src/x.ts";
    expect(lineRanges("See src/x.ts:L10-L20 and src/x.ts:L7, not src/nope.ts:L1-L2 or src/x.ts:L9-L3.", exists)).toEqual([
      { path: "src/x.ts", lines: [10, 20] },
      { path: "src/x.ts", lines: [7, 7] },
    ]);
  });

  it("parses the --anchor flag", () => {
    expect(parseAnchorFlag("src/x.ts:export const A")).toEqual({ path: "src/x.ts", text: "export const A" });
    expect(() => parseAnchorFlag("src/x.ts")).toThrow(/path>:<text/);
    expect(() => parseAnchorFlag(undefined)).toThrow(/path>:<text/);
  });

  it("derives anchors from the quotes found in each ref, with their line, capped per ref and per item, explicit ones first", () => {
    const files: Record<string, string> = {
      "src/a.ts": "import { matchesGlob } from './glob.js';\nexport const A_ONE = 1;\nexport const A_TWO = 2;\nexport const A_THREE = 3;\n",
      "src/b.ts": "export function withAuth() {}\n",
    };
    const read = (p: string) => files[p] ?? null;
    const text = "`matchesGlob`, `A_ONE`, `A_TWO`, `A_THREE`, `withAuth`, `notAnywhere`";
    expect(deriveAnchors(text, ["src/a.ts", "src/b.ts"], read)).toEqual([
      { path: "src/a.ts", text: "matchesGlob", lines: [1, 1] },
      { path: "src/a.ts", text: "A_ONE", lines: [2, 2] },
      { path: "src/a.ts", text: "A_TWO", lines: [3, 3] },
      { path: "src/b.ts", text: "withAuth", lines: [1, 1] },
    ]);
    expect(deriveAnchors("`A_ONE`", ["src/a.ts", "github.com--acme--api:src/a.ts", "src/missing.ts"], read, [{ path: "src/b.ts", text: "withAuth" }])).toEqual([
      { path: "src/b.ts", text: "withAuth" },
      { path: "src/a.ts", text: "A_ONE", lines: [2, 2] },
    ]);
    expect(deriveAnchors("plain words", ["src/a.ts"], read)).toEqual([]);
    // A plain backticked word pins only when the file holds it once; a bare identifier pins where it is.
    expect(deriveAnchors("`export` and `glob` matter; withAuth too", ["src/a.ts", "src/b.ts"], read)).toEqual([
      { path: "src/a.ts", text: "glob", lines: [1, 1] },
      { path: "src/b.ts", text: "export", lines: [1, 1] },
      { path: "src/b.ts", text: "withAuth", lines: [1, 1] },
    ]);
  });
});

describe("items put with anchors", async () => {
  const { parseItemArgs, putItems, renderReceipt } = await import("../src/items.js");
  const { Checkpoints } = await import("../src/checkpoints.js");
  const { mkdtempSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const path = await import("node:path");

  it("parses --anchor and JSON anchors", () => {
    expect(parseItemArgs(["--item", "fact", "T", "B", "--anchor", "src/x.ts:export const A", "--anchor", "src/y.ts:B"])).toEqual([
      { kind: "fact", title: "T", body: "B", anchors: [{ path: "src/x.ts", text: "export const A" }, { path: "src/y.ts", text: "B" }] },
    ]);
    expect(() => parseItemArgs(["--item", "fact", "T", "B", "--anchor", "nocolon"])).toThrow(/path>:<text/);
  });

  it("pins each item to the quotes found in its refs, keeps explicit anchors, and reports the ones the file lacks", async () => {
    const calls: Array<{ body: any }> = [];
    const fetchImpl = async (_input: string | URL | Request, init?: RequestInit) => {
      calls.push({ body: JSON.parse(init?.body as string) });
      return Response.json({ count: 2, superseded: 0 }, { status: 202 });
    };
    const files: Record<string, string> = {
      "/repo/src/recall.ts": "import { x } from './kv.js';\nexport function recallBlob() {}\nexport const RECALL_TTL_MS = 60_000;\n",
      "/repo/src/kv.ts": "export const KV_TTL = 60;\n",
    };
    const out = await putItems(
      [
        { kind: "decision", title: "Recall is served from KV", body: "`recallBlob` in src/recall.ts builds it; `RECALL_TTL_MS` is the edge TTL. `npm test` covers it. See src/kv.ts:L1.", anchors: [{ path: "src/kv.ts", text: "KV_TTL" }, { path: "src/kv.ts", text: "missingQuote" }] },
        { kind: "todo", title: "Add tests", body: "for recall" },
      ],
      {
        config: { baseUrl: "https://api.test", token: "tok" },
        repo: { project: "github.com--acme--web", branch: "master", root: "/repo" },
        checkpoints: new Checkpoints(mkdtempSync(path.join(tmpdir(), "mp-anchors-"))),
        fetch: fetchImpl as unknown as typeof fetch,
        exists: (p) => p in files,
        read: (p) => files[p] ?? null,
        sha: () => "c".repeat(40),
      },
    );
    expect(out.unanchored).toEqual(["src/kv.ts:missingQuote"]);
    expect(out.items[0]?.anchors).toEqual([
      { path: "src/kv.ts", text: "KV_TTL" },
      { path: "src/kv.ts", lines: [1, 1] },
      { path: "src/recall.ts", text: "recallBlob", lines: [2, 2] },
      { path: "src/recall.ts", text: "RECALL_TTL_MS", lines: [3, 3] },
    ]);
    expect(out.items[1]?.anchors).toBeUndefined();
    expect(calls[0]?.body.items[0].anchors).toHaveLength(4);
    expect(calls[0]?.body.items[1].anchors).toBeUndefined();
    const receipt = renderReceipt(out, { project: "github.com--acme--web", branch: "master" });
    expect(receipt).toContain("(src/recall.ts, src/kv.ts; pinned to `KV_TTL` in src/kv.ts, src/kv.ts:L1-L1, `recallBlob` in src/recall.ts, `RECALL_TTL_MS` in src/recall.ts)");
    expect(receipt).toContain("Anchor text not in the file, so not pinned: src/kv.ts:missingQuote.");
  });
});
