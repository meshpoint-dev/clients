import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import path from "node:path";
import { repoContext } from "./config.js";

// Refs are the repository paths an item depends on, read out of its own text. Only paths that
// exist in the checkout when the item is written count; the rest are reported so the agent can
// fix a typo. Verification later checks these same paths against other checkouts.
export const REFS_MAX = 50;

const KNOWN_EXTENSIONS = new Set([
  "ts", "tsx", "js", "jsx", "mjs", "cjs", "mts", "cts", "json", "jsonc", "md", "mdx", "yml", "yaml", "toml", "ini", "cfg", "conf",
  "py", "rs", "go", "java", "kt", "kts", "rb", "php", "c", "h", "cc", "cpp", "hpp", "cs", "swift", "m", "mm", "scala", "ex", "exs",
  "sh", "bash", "zsh", "fish", "nix", "sql", "html", "css", "scss", "sass", "less", "vue", "svelte", "astro", "txt", "lock", "env",
  "xml", "proto", "graphql", "gql", "tf", "hcl", "tfvars", "dockerfile", "mk", "cmake", "gradle", "properties", "csv", "svg", "wasm",
]);
const TOKEN_RE = /[A-Za-z0-9_@~./-]+/g;
const BACKTICK_RE = /`([^`\n]+)`/g;
const STRIP_LEAD = /^[([{'"<]+/;
const STRIP_TRAIL = /[.,;:!?)\]}'">]+$/;
const VERSION_RE = /^v?\d+(\.\d+)+$/;
const DOMAIN_RE = /\.(com|dev|io|org|net|ai|app|sh|co|us|uk|de|fr|cloud|edu|gov)$/i;

// Maps an absolute path outside the checkout to `<project>:<path>` when it sits in another
// checkout whose origin remote names a project, else null.
export type ForeignResolver = (abs: string) => string | null;

const FOREIGN_REF_RE = /^[A-Za-z0-9._-]+--[A-Za-z0-9._-]+:/;
const REPO_WALK_MAX = 16;

export function isForeignRef(ref: string): boolean {
  return FOREIGN_REF_RE.test(ref);
}

export function foreignRef(abs: string, exists: (p: string) => boolean = existsSync): string | null {
  if (!exists(abs)) return null;
  let dir = path.dirname(abs);
  for (let i = 0; i < REPO_WALK_MAX; i++) {
    if (exists(path.join(dir, ".git"))) {
      const ctx = repoContext(dir);
      return ctx ? `${ctx.project}:${path.relative(ctx.root, abs).split(path.sep).join("/")}` : null;
    }
    const up = path.dirname(dir);
    if (up === dir) return null;
    dir = up;
  }
  return null;
}

export interface ExtractedRefs {
  // Repo-relative paths that exist in the checkout, and `<project>:<path>` for files in another
  // checkout named from the parent directory (`other-repo/src/x.ts`) or by absolute path.
  refs: string[];
  // Path-like tokens that resolve to nothing; shown to the writer as warnings.
  missing: string[];
}

function clean(token: string): string {
  return token.replace(STRIP_LEAD, "").replace(STRIP_TRAIL, "");
}

// A token is path-like when it has a directory separator or a known file extension. URLs,
// flags, versions and bare domains are not.
export function looksLikePath(token: string): boolean {
  if (!token || token.length > 512) return false;
  if (token.includes("://") || token.startsWith("www.") || token.startsWith("-") || token.startsWith("@")) return false;
  if (VERSION_RE.test(token)) return false;
  if (token.includes("/")) return !token.split("/").some((seg) => seg === "..");
  const dot = token.lastIndexOf(".");
  if (dot <= 0) return false;
  if (DOMAIN_RE.test(token)) return false;
  return KNOWN_EXTENSIONS.has(token.slice(dot + 1).toLowerCase());
}

// Resolves a token against the repo root; null when it leaves the root or does not exist.
function resolve(token: string, root: string, exists: (p: string) => boolean): string | null {
  const abs = path.isAbsolute(token) ? token : path.join(root, token.startsWith("~/") ? token.slice(2) : token);
  const rel = path.relative(root, abs);
  if (!rel || rel.startsWith("..") || path.isAbsolute(rel)) return null;
  return exists(abs) ? rel.split(path.sep).join("/") : null;
}

export function extractRefs(text: string, root: string, exists: (p: string) => boolean = existsSync, foreign: ForeignResolver = (abs) => foreignRef(abs, exists)): ExtractedRefs {
  const refs = new Set<string>();
  const missing = new Set<string>();
  const consider = (raw: string, strict: boolean) => {
    const token = clean(raw);
    if (!token) return;
    const pathLike = looksLikePath(token);
    // Backticked tokens may be bare file names (Makefile); they count only when they exist.
    if (!pathLike && strict) return;
    // An absolute path outside the repository is a ref when it sits in another checkout
    // (/home/me/api/src/x.ts); otherwise (/dev/null, /etc/hosts) neither a ref nor a miss.
    if (path.isAbsolute(token) && path.relative(root, token).startsWith("..")) {
      const f = foreign(token);
      if (f) refs.add(f);
      return;
    }
    const rel = resolve(token, root, exists);
    if (rel) {
      refs.add(rel);
      return;
    }
    if (!pathLike) return;
    // `other-repo/src/x.ts`: a sibling checkout named from the parent directory.
    const sibling = token.includes("/") && !token.startsWith("~/") ? foreign(path.join(root, "..", token)) : null;
    if (sibling) refs.add(sibling);
    else missing.add(token);
  };
  for (const m of text.matchAll(BACKTICK_RE)) {
    const span = m[1] ?? "";
    if (!/\s/.test(span.trim())) consider(span.trim(), false);
    else for (const t of span.match(TOKEN_RE) ?? []) consider(t, true);
  }
  for (const t of text.replace(BACKTICK_RE, " ").match(TOKEN_RE) ?? []) consider(t, true);
  return { refs: [...refs].slice(0, REFS_MAX), missing: [...missing].slice(0, REFS_MAX) };
}

export function headSha(root: string): string {
  try {
    const out = execFileSync("git", ["rev-parse", "HEAD"], { cwd: root, stdio: ["ignore", "pipe", "ignore"], timeout: 2000 }).toString().trim();
    return /^[0-9a-f]{40}$/.test(out) ? out : "";
  } catch {
    return "";
  }
}
