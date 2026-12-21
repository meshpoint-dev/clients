import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import type { HookStats } from "@meshpoint/sdk";

// Hook runs per project: the last day of runs for `meshpoint doctor`, and the counts not yet sent
// to the platform. Hooks run as separate processes, so this lives on disk, one file per project.
// A run "reached" when the platform answered in time; otherwise the hook failed open.
export const HEALTH_WINDOW_MS = 24 * 3_600_000;
const RUNS_CAP = 5000;

// [event, reached (1 or 0), ms, at, units?]; units is a magnitude summed per event (tokens
// injected for `inject`, items shown for `notice`), absent for events that only count runs.
type Run = [string, 0 | 1, number, number, number?];

interface Counts {
  fired: number;
  failed: number;
  ms: number;
  units?: number;
  // Per-item counts for the event, by item id: shown at an edit (`notice`), check fired (`check`).
  items?: Record<string, number>;
}

interface HealthFile {
  runs: Run[];
  unsent: Record<string, Counts>;
}

export interface EventHealth extends Counts {
  event: string;
}

export interface TakenHooks {
  stats: HookStats[];
  // Merges the counts back in after a failed send.
  restore(): void;
}

export class Health {
  constructor(private readonly dir: string) {}

  private file(project: string): string {
    return path.join(this.dir, "health", `${project.replace(/[^A-Za-z0-9._-]/g, "_")}.json`);
  }

  private read(project: string): HealthFile {
    try {
      const parsed = JSON.parse(readFileSync(this.file(project), "utf8")) as Partial<HealthFile>;
      return { runs: Array.isArray(parsed.runs) ? parsed.runs : [], unsent: parsed.unsent && typeof parsed.unsent === "object" ? parsed.unsent : {} };
    } catch {
      return { runs: [], unsent: {} };
    }
  }

  private write(project: string, data: HealthFile): void {
    const file = this.file(project);
    mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    writeFileSync(file, `${JSON.stringify(data)}\n`, { mode: 0o600 });
  }

  // `items` names the items this run concerned (shown at the edit, or the check that fired); the
  // platform keeps a lifetime count per item from them.
  record(project: string, event: string, reached: boolean, ms: number, at: number, units = 0, items: readonly string[] = []): void {
    const data = this.read(project);
    const rounded = Math.max(0, Math.round(ms));
    const run: Run = units > 0 ? [event, reached ? 1 : 0, rounded, at, units] : [event, reached ? 1 : 0, rounded, at];
    data.runs = [...data.runs.filter((r) => r[3] > at - HEALTH_WINDOW_MS), run].slice(-RUNS_CAP);
    const counted: Record<string, number> = {};
    for (const id of items) counted[id] = (counted[id] ?? 0) + 1;
    data.unsent[event] = add(data.unsent[event], { fired: 1, failed: reached ? 0 : 1, ms: rounded, ...(units > 0 ? { units } : {}), ...(items.length > 0 ? { items: counted } : {}) });
    this.write(project, data);
  }

  // The counts since the previous report, cleared on disk; empty when nothing ran since.
  take(project: string, harness: string): TakenHooks {
    const data = this.read(project);
    const stats = Object.entries(data.unsent).map(([event, c]) => ({ harness, event, ...c }));
    if (stats.length > 0) this.write(project, { ...data, unsent: {} });
    return {
      stats,
      restore: () => {
        const now = this.read(project);
        for (const [event, c] of Object.entries(data.unsent)) now.unsent[event] = add(now.unsent[event], c);
        this.write(project, now);
      },
    };
  }

  // Runs of the last day per event, in the order they first ran.
  recent(project: string, now: number): EventHealth[] {
    const out = new Map<string, EventHealth>();
    for (const [event, reached, ms, at, units] of this.read(project).runs) {
      if (at <= now - HEALTH_WINDOW_MS) continue;
      out.set(event, { event, ...add(out.get(event), { fired: 1, failed: reached ? 0 : 1, ms, ...(units ? { units } : {}) }) });
    }
    return [...out.values()];
  }
}

function add(cur: Counts | undefined, more: Counts): Counts {
  const units = (cur?.units ?? 0) + (more.units ?? 0);
  const items: Record<string, number> = { ...(cur?.items ?? {}) };
  for (const [id, n] of Object.entries(more.items ?? {})) items[id] = (items[id] ?? 0) + n;
  return { fired: (cur?.fired ?? 0) + more.fired, failed: (cur?.failed ?? 0) + more.failed, ms: (cur?.ms ?? 0) + more.ms, ...(units > 0 ? { units } : {}), ...(Object.keys(items).length > 0 ? { items } : {}) };
}
