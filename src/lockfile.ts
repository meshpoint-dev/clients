// The checkout's direct npm dependencies as the lockfile resolved them, for upstream memory. The
// lockfile stays on the machine: only `name@version` pairs leave it. Anything unreadable yields
// nothing; a missing or odd lockfile must never break a session start.
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { PACKAGES_MAX } from "@meshpoint/sdk";

const DEPENDENCY_FIELDS = ["dependencies", "devDependencies", "optionalDependencies"] as const;

type Resolver = (text: string, declared: ReadonlyMap<string, string>) => Map<string, string>;

const LOCKFILES: ReadonlyArray<readonly [string, Resolver]> = [
  ["package-lock.json", resolveNpm],
  ["npm-shrinkwrap.json", resolveNpm],
  ["pnpm-lock.yaml", resolvePnpm],
  ["yarn.lock", resolveYarn],
  ["bun.lock", resolveBun],
];

// `name@version` for each direct dependency the first lockfile found resolves, sorted, capped.
export function directDependencies(root: string): string[] {
  const declared = declaredDependencies(root);
  if (declared.size === 0) return [];
  for (const [file, resolve] of LOCKFILES) {
    const abs = path.join(root, file);
    if (!existsSync(abs)) continue;
    let resolved: Map<string, string>;
    try {
      resolved = resolve(readFileSync(abs, "utf8"), declared);
    } catch {
      return [];
    }
    return [...resolved]
      .filter(([name, version]) => declared.has(name) && /^\d/.test(version))
      .map(([name, version]) => `${name}@${version}`)
      .sort()
      .slice(0, PACKAGES_MAX);
  }
  return [];
}

// Direct dependencies from package.json: name to the declared range.
export function declaredDependencies(root: string): Map<string, string> {
  const abs = path.join(root, "package.json");
  if (!existsSync(abs)) return new Map();
  let pkg: Record<string, unknown>;
  try {
    pkg = JSON.parse(readFileSync(abs, "utf8")) as Record<string, unknown>;
  } catch {
    return new Map();
  }
  const out = new Map<string, string>();
  for (const field of DEPENDENCY_FIELDS) {
    const deps = pkg[field];
    if (!deps || typeof deps !== "object") continue;
    for (const [name, range] of Object.entries(deps as Record<string, unknown>)) {
      if (typeof range === "string" && !out.has(name)) out.set(name, range);
    }
  }
  return out;
}

// package-lock v2/v3 list `packages["node_modules/<name>"]`; v1 lists `dependencies[<name>]`.
export function resolveNpm(text: string, declared: ReadonlyMap<string, string>): Map<string, string> {
  const lock = JSON.parse(text) as { packages?: Record<string, { version?: string }>; dependencies?: Record<string, { version?: string }> };
  const out = new Map<string, string>();
  for (const name of declared.keys()) {
    const entry = lock.packages?.[`node_modules/${name}`] ?? lock.dependencies?.[name];
    if (entry?.version) out.set(name, entry.version);
  }
  return out;
}

// pnpm-lock.yaml: `importers: '.': dependencies: <name>: version: 1.2.3(peer@x)`; a single-package
// lockfile (v5) puts `dependencies:` at the top. Read line by line on indentation.
export function resolvePnpm(text: string, declared: ReadonlyMap<string, string>): Map<string, string> {
  const out = new Map<string, string>();
  const lines = text.split(/\r?\n/);
  let section: "root" | "importer" | "skip" = "root";
  let inDeps = false;
  let depIndent = -1;
  let current: string | null = null;
  const sectionRe = /^([A-Za-z]+):\s*$/;
  for (const raw of lines) {
    if (raw.trim() === "" || raw.trimStart().startsWith("#")) continue;
    const indent = raw.length - raw.trimStart().length;
    const line = raw.trim();
    if (indent === 0) {
      const m = sectionRe.exec(line);
      section = m && (m[1] === "importers" || m[1] === "dependencies" || m[1] === "devDependencies" || m[1] === "optionalDependencies") ? (m[1] === "importers" ? "importer" : "root") : "skip";
      inDeps = section === "root";
      depIndent = inDeps ? 2 : -1;
      current = null;
      continue;
    }
    if (section === "skip") continue;
    if (section === "importer") {
      if (indent === 2) {
        // An importer path; only the root package counts.
        inDeps = false;
        current = null;
        section = /^(['"]?)\.\1:\s*$/.test(line) ? "importer" : "skip";
        continue;
      }
      if (indent === 4) {
        inDeps = /^(dependencies|devDependencies|optionalDependencies):\s*$/.test(line);
        depIndent = 6;
        current = null;
        continue;
      }
    }
    if (!inDeps) continue;
    if (indent === depIndent) {
      const m = /^(['"]?)(@?[^'":\s]+)\1:\s*(.*)$/.exec(line);
      current = m ? m[2]! : null;
      // pnpm v5 inline form: `name: 1.2.3`.
      if (current && m![3] && !m![3].startsWith("{")) out.set(current, cleanPnpmVersion(m![3]));
      continue;
    }
    if (current && indent > depIndent) {
      const m = /^version:\s*(['"]?)(.+?)\1\s*$/.exec(line);
      if (m) out.set(current, cleanPnpmVersion(m[2]!));
    }
  }
  return out;
}

function cleanPnpmVersion(v: string): string {
  const paren = v.indexOf("(");
  const bare = paren >= 0 ? v.slice(0, paren) : v;
  const underscore = bare.indexOf("_");
  return underscore >= 0 ? bare.slice(0, underscore) : bare;
}

// yarn.lock classic (`"name@^1", name@^2:` then `  version "1.2.3"`) and berry
// (`"name@npm:^1":` then `  version: 1.2.3`). The declared range picks among several entries
// for one name; without a match the first entry for the name stands.
export function resolveYarn(text: string, declared: ReadonlyMap<string, string>): Map<string, string> {
  const bySpec = new Map<string, string>();
  const byName = new Map<string, string>();
  let specs: string[] = [];
  for (const raw of text.split(/\r?\n/)) {
    if (raw.trim() === "" || raw.startsWith("#")) {
      specs = [];
      continue;
    }
    if (!/^\s/.test(raw)) {
      specs = raw
        .replace(/:\s*$/, "")
        .split(",")
        .map((s) => s.trim().replace(/^"|"$/g, ""))
        .filter(Boolean);
      continue;
    }
    const m = /^\s+version:?\s+"?([^"\s]+)"?\s*$/.exec(raw);
    if (!m || specs.length === 0) continue;
    for (const spec of specs) {
      const at = spec.lastIndexOf("@");
      if (at <= 0) continue;
      const name = spec.slice(0, at);
      const range = spec.slice(at + 1).replace(/^npm:/, "");
      bySpec.set(`${name}@${range}`, m[1]!);
      if (!byName.has(name)) byName.set(name, m[1]!);
    }
  }
  const out = new Map<string, string>();
  for (const [name, range] of declared) {
    const version = bySpec.get(`${name}@${range}`) ?? byName.get(name);
    if (version) out.set(name, version);
  }
  return out;
}

// bun.lock is JSON with comments and trailing commas: `packages: { "<name>": ["<name>@<version>", ...] }`.
export function resolveBun(text: string, declared: ReadonlyMap<string, string>): Map<string, string> {
  const lock = JSON.parse(stripJsonc(text)) as { packages?: Record<string, unknown[]> };
  const out = new Map<string, string>();
  for (const name of declared.keys()) {
    const first = lock.packages?.[name]?.[0];
    if (typeof first !== "string") continue;
    const at = first.lastIndexOf("@");
    if (at > 0 && first.slice(0, at) === name) out.set(name, first.slice(at + 1));
  }
  return out;
}

function stripJsonc(text: string): string {
  let out = "";
  let inString = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i]!;
    if (inString) {
      out += c;
      if (c === "\\") out += text[++i] ?? "";
      else if (c === '"') inString = false;
      continue;
    }
    if (c === '"') {
      inString = true;
      out += c;
    } else if (c === "/" && text[i + 1] === "/") {
      while (i < text.length && text[i] !== "\n") i++;
    } else if (c === "/" && text[i + 1] === "*") {
      i = text.indexOf("*/", i + 2);
      if (i < 0) break;
      i += 1;
    } else out += c;
  }
  return out.replace(/,(\s*[}\]])/g, "$1");
}
