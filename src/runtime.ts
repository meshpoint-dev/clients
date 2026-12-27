import { Checkpoints } from "./checkpoints.js";
import { loadConfig, repoContext, spoolDir, stateDir } from "./config.js";
import { SessionCache } from "./context.js";
import { freshConfig } from "./control.js";
import { Health } from "./health.js";
import { Handoffs } from "./handoff.js";
import { InboxLog } from "./inbox.js";
import { RelayPending } from "./relay.js";
import { MergeForecast } from "./forecast.js";
import { notifyRex, rexPane } from "./rex.js";
import { spawnHandoffProcess } from "./handoff-process.js";
import { hostname } from "node:os";
import { Spool } from "./spool.js";
import { localChecks, Tap } from "./tap.js";
import { Touched } from "./touched.js";

// A Tap for one harness session, wired to the stored login and the on-disk spool. Null when the
// machine is not logged in or the directory is not a repo with an origin remote. In-process
// adapters (pi, opencode, openclaw) call this once per harness session.
export async function openTap(session: string, cwd: string, harness?: string): Promise<Tap | null> {
  const stored = loadConfig();
  if (!stored) return null;
  const repo = repoContext(cwd);
  if (!repo) return null;
  // A failed refresh keeps the stored token: the adapter must never break the harness.
  const config = await freshConfig(stored).catch(() => stored);
  return new Tap({
    config,
    repo,
    session,
    spool: new Spool(spoolDir()),
    checkpoints: new Checkpoints(stateDir()),
    touched: new Touched(stateDir()),
    cache: new SessionCache(stateDir()),
    local: localChecks(repo.root, harness),
    refresh: () => freshConfig(config, { force: true }).catch(() => null),
    health: new Health(stateDir()),
    inboxLog: new InboxLog(stateDir()),
    handoffs: new Handoffs(stateDir()),
    spawnHandoff: spawnHandoffProcess,
    relayPending: new RelayPending(stateDir()),
    forecast: new MergeForecast(repo.root, stateDir()),
    machine: config.machine ?? hostname(),
    notify: (msg: string) => void notifyRex(msg),
    ...(rexPane() ? { pane: rexPane()! } : {}),
    ...(harness ? { harness } : {}),
  });
}
