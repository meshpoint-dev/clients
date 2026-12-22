import { describe, expect, it } from "vitest";
import { notifyRex, rexLand, rexSessionFor, statusSequence } from "../src/rex.js";

describe("rex", () => {
  it("writes the OSC 7501 record under its own id, base64 message, and nothing outside Rex", () => {
    expect(statusSequence("blocked", { kind: "question", msg: "hi" })).toBe("\u001b]7501;state=blocked:kind=question:msg=aGk=:id=meshpoint\u001b\\");
    expect(statusSequence("clear")).toBe("\u001b]7501;state=clear:id=meshpoint\u001b\\");
    const written: string[] = [];
    expect(notifyRex("take it", { env: {}, write: (s) => (written.push(s), true) })).toBe(false);
    expect(notifyRex("take it", { env: { REX_BLOCK: "block:1" }, write: (s) => (written.push(s), true) })).toBe(true);
    expect(written).toEqual([statusSequence("blocked", { kind: "question", msg: "take it" })]);
  });

  it("finds the session whose pane sits in the repo and opens the tab there, else a new session", () => {
    const calls: string[][] = [];
    const run = (args: string[]) => {
      calls.push(args);
      const key = args.join(" ");
      if (key === "api call session.list") return JSON.stringify({ sessions: [{ session_id: "s-other", label: "x" }, { session_id: "s-web", label: "web" }] });
      if (key.startsWith("api call -s s-other session.list_blocks")) return JSON.stringify({ blocks: [{ block_id: "b1" }] });
      if (key.startsWith("api call -s s-web session.list_blocks")) return JSON.stringify({ blocks: [{ block_id: "b2" }, { block_id: "b3" }] });
      if (key === "block call -b b1 pwd") return JSON.stringify({ pwd: "file://host/home/u/elsewhere" });
      if (key === "block call -b b2 pwd") return JSON.stringify({ pwd: "file://host/home/u/Code/web/src" });
      if (args[0] === "window") return JSON.stringify({ window: { window_id: "w9" } });
      if (args[0] === "new") return JSON.stringify({ session_id: "s-new" });
      return null;
    };
    expect(rexSessionFor("/home/u/Code/web", run)).toBe("s-web");
    const landed = rexLand({ root: "/home/u/Code/web", cwd: "/home/u/Code/web--feat", label: "@alice → feat", sessionLabel: "web", command: ["claude", "--resume", "s1"], run });
    expect(landed).toEqual({ session: "s-web", created: "window", id: "w9" });
    expect(calls.at(-1)).toEqual(["window", "new", "-s", "s-web", "@alice → feat", "--cwd", "/home/u/Code/web--feat", "--keep-open", "--json", "--", "claude", "--resume", "s1"]);
    // No pane in the repo anywhere: a new session named after it.
    const none = rexLand({ root: "/home/u/Code/api", cwd: "/home/u/Code/api--fix", label: "@bob → fix", sessionLabel: "api", command: ["pi", "--session", "/f"], run });
    expect(none).toEqual({ session: "s-new", created: "session", id: "s-new" });
    expect(calls.at(-1)!.slice(0, 2)).toEqual(["new", "api"]);
  });
});
