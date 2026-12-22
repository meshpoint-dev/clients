// The process that carries out an armed handoff once a hook saw the turn end. Hooks have seconds;
// packing and uploading a bundle may take longer, so the hook starts this detached and returns.
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";

export function spawnHandoffProcess(session: string): void {
  try {
    const bin = fileURLToPath(new URL("./bin.js", import.meta.url));
    const child = spawn(process.execPath, [bin, "handoff", "--execute", session], { detached: true, stdio: "ignore", env: process.env });
    child.unref();
  } catch {
    // The arm stays; the next turn end tries again.
  }
}
