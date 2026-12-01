import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import type { HookStats } from "@meshpoint/sdk";

// Hook runs per project: the last day of runs for `meshpoint doctor`, and the counts not yet sent
// to the platform. Hooks run as separate processes, so this lives on disk, one file per project.
// A run "reached" when the platform answered in time; otherwise the hook failed open.
export const HEALTH_WINDOW_MS = 24 * 3_600_000;
const RUNS_CAP = 5000;

// [event, reached (1 or 0), ms, at]
type Run = [string, 0 | 1, number, number];

interface Counts {
  fired: number;
  failed: number;
  ms: number;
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

  record(project: string, event: string, reached: boolean, ms: number, at: number): void {
    const data = this.read(project);
    const rounded = Math.max(0, Math.round(ms));
    const run: Run = [event, reached ? 1 : 0, rounded, at];
    data.runs = [...data.runs.filter((r) => r[3] > at - HEALTH_WINDOW_MS), run].slice(-RUNS_CAP);
    const cur = data.unsent[event] ?? { fired: 0, failed: 0, ms: 0 };
    data.unsent[event] = { fired: cur.fired + 1, failed: cur.failed + (reached ? 0 : 1), ms: cur.ms + rounded };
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
        for (const [event, c] of Object.entries(data.unsent)) {
          const cur = now.unsent[event] ?? { fired: 0, failed: 0, ms: 0 };
          now.unsent[event] = { fired: cur.fired + c.fired, failed: cur.failed + c.failed, ms: cur.ms + c.ms };
        }
        this.write(project, now);
      },
    };
  }

  // Runs of the last day per event, in the order they first ran.
  recent(project: string, now: number): EventHealth[] {
    const out = new Map<string, EventHealth>();
    for (const [event, reached, ms, at] of this.read(project).runs) {
      if (at <= now - HEALTH_WINDOW_MS) continue;
      const cur = out.get(event) ?? { event, fired: 0, failed: 0, ms: 0 };
      out.set(event, { event, fired: cur.fired + 1, failed: cur.failed + (reached ? 0 : 1), ms: cur.ms + ms });
    }
    return [...out.values()];
  }
}
