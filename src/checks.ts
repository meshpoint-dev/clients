import { isExpired, type Check, type Item } from "@meshpoint/sdk";
import type { Verdict } from "./verify.js";

// Convention checks, warn mode: an item's `check` names the files it watches (a glob) and the text
// that breaks it (a regular expression). The edit hook evaluates the rule against the text about
// to be written and warns; nothing is blocked.
export const CHECK_MATCH_CHARS = 60;
const CHECKS_MAX = 5;

export interface Violation {
  item: Item;
  // The first stretch of the new text the pattern matched, cut to CHECK_MATCH_CHARS.
  match: string;
}

// `**` crosses directories, `*` and `?` stay inside one, `{a,b}` lists alternatives. A glob
// without a slash matches the file name in any directory, as in .gitignore.
export function globToRegExp(glob: string): RegExp {
  let out = "";
  for (let i = 0; i < glob.length; i += 1) {
    const c = glob[i] as string;
    if (c === "*") {
      if (glob[i + 1] === "*") {
        i += 1;
        if (glob[i + 1] === "/") i += 1;
        out += "(?:.*/)?";
      } else out += "[^/]*";
    } else if (c === "?") out += "[^/]";
    else if (c === "{") {
      const end = glob.indexOf("}", i);
      if (end === -1) out += "\\{";
      else {
        out += `(?:${glob
          .slice(i + 1, end)
          .split(",")
          .map((alt) => alt.replace(/[.*+?^${}()|[\]\\]/g, "\\$&").replace(/\\\*/g, "[^/]*"))
          .join("|")})`;
        i = end;
      }
    } else out += c.replace(/[.+^$()|[\]\\]/g, "\\$&");
  }
  return new RegExp(`^${glob.includes("/") ? "" : "(?:.*/)?"}${out}$`);
}

export function matchesGlob(glob: string, filePath: string): boolean {
  try {
    return globToRegExp(glob).test(filePath);
  } catch {
    return false;
  }
}

function compile(check: Check): RegExp | null {
  try {
    return new RegExp(check.pattern, "m");
  } catch {
    return null;
  }
}

// Live items whose check watches this file and whose pattern finds something in the new text.
// Local verdicts count as they do for the notice: a stale item (its file is gone) stays quiet.
export function evaluateChecks(items: readonly Item[], verdicts: Readonly<Record<string, Verdict>>, filePath: string, newText: string, now: number): Violation[] {
  const out: Violation[] = [];
  for (const item of items) {
    if (!item.check || item.retracted || item.state === "dropped" || item.state === "superseded" || isExpired(item, now) || verdicts[item.id] === "stale") continue;
    if (!matchesGlob(item.check.glob, filePath)) continue;
    const re = compile(item.check);
    const m = re?.exec(newText);
    if (!m) continue;
    out.push({ item, match: (m[0] || newText.slice(m.index, m.index + CHECK_MATCH_CHARS)).replace(/\s+/g, " ").slice(0, CHECK_MATCH_CHARS) });
    if (out.length === CHECKS_MAX) break;
  }
  return out;
}

export function renderViolation(v: Violation): string {
  return `- Convention check, ${v.item.title}: this change contains "${v.match}". ${v.item.body}`;
}
