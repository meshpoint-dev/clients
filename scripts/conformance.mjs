#!/usr/bin/env node
// Hook conformance against the real harness binaries on this machine.
//
// For each harness given (default: every supported one found on PATH) this runs one tiny real
// session with the hooks `meshpoint connect` installs, pointed at a local stand-in for the
// platform, and checks that the harness accepted every hook answer and that recall and capture
// reached the stand-in. A harness that rejects a hook answer does so silently in normal use, so
// unit tests of the tap cannot catch it; this does. Each run spends one short prompt on the
// developer's own harness login, which is why it is a script and not part of `npm test`.
//
//   npm run build && node scripts/conformance.mjs            # all harnesses found
//   node scripts/conformance.mjs claude-code codex           # chosen ones
//
// Environment: CONFORMANCE_CODEX_MODEL picks the Codex model (default gpt-5.6-sol).

import { spawn, spawnSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { homedir, tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const BIN = path.join(ROOT, "dist", "bin.js");
const PROMPT = "Reply with the single word ok.";
const RUN_TIMEOUT_MS = 180_000;
const HARNESSES = { "claude-code": { binary: "claude", run: runClaudeCode }, codex: { binary: "codex", run: runCodex } };

const wanted = process.argv.slice(2);
for (const h of wanted) if (!HARNESSES[h]) fail(`unknown harness ${h}; known: ${Object.keys(HARNESSES).join(", ")}`);
if (!existsSync(BIN)) fail(`${BIN} is missing; run npm run build first`);

const work = mkdtempSync(path.join(tmpdir(), "meshpoint-conformance-"));
const shimDir = path.join(work, "bin");
mkdirSync(shimDir);
writeFileSync(path.join(shimDir, "meshpoint"), `#!/usr/bin/env sh\nexec node ${JSON.stringify(BIN)} "$@"\n`, { mode: 0o755 });

const requests = [];
const server = createServer((req, res) => {
  let body = "";
  req.on("data", (c) => (body += c));
  req.on("end", () => {
    requests.push({ method: req.method, url: req.url ?? "", body });
    res.setHeader("content-type", "application/json");
    const url = req.url ?? "";
    if (url.startsWith("/v1/recall")) return res.end(JSON.stringify({ items: [], checkpoint: null, branch: "master" }));
    if (url.startsWith("/v1/presence")) return res.end(JSON.stringify({ presence: [] }));
    if (url.startsWith("/v1/context")) return res.end(JSON.stringify({ items: [], presence: [] }));
    if (url.startsWith("/v1/capture")) {
      res.statusCode = 202;
      return res.end(JSON.stringify({ accepted: 1 }));
    }
    res.end("{}");
  });
});
await new Promise((r) => server.listen(0, "127.0.0.1", r));
const baseUrl = `http://127.0.0.1:${server.address().port}`;
const env = { ...process.env, PATH: `${shimDir}:${process.env.PATH ?? ""}`, MESHPOINT_BASE_URL: baseUrl, MESHPOINT_TOKEN: "conformance-token" };

const chosen = wanted.length ? wanted : Object.keys(HARNESSES).filter((h) => onPath(HARNESSES[h].binary));
if (chosen.length === 0) fail("no supported harness binary on PATH (claude, codex)");

let failed = 0;
for (const name of chosen) {
  const { binary, run } = HARNESSES[name];
  if (!onPath(binary)) {
    console.log(`${name}: SKIP (${binary} not on PATH)`);
    continue;
  }
  requests.length = 0;
  const dir = project(name);
  const checks = [];
  try {
    await run(dir, checks);
  } catch (err) {
    checks.push(["run completed", false, err instanceof Error ? err.message : String(err)]);
  }
  const bad = checks.filter(([, ok]) => !ok);
  console.log(`${name}: ${bad.length ? "FAIL" : "PASS"}`);
  for (const [label, ok, detail] of checks) console.log(`  ${ok ? "ok " : "BAD"} ${label}${detail ? ` (${detail})` : ""}`);
  if (bad.length) {
    failed += 1;
    console.log(`  requests the stand-in saw:`);
    for (const r of requests) console.log(`    ${r.method} ${r.url} ${r.body.slice(0, 160)}`);
    console.log(`  logs kept in ${dir}`);
  }
}
server.close();
if (failed === 0) rmSync(work, { recursive: true, force: true });
else console.log(`\nwork directory kept: ${work}`);
process.exit(failed ? 1 : 0);

// One throwaway repository per harness, with a remote so the tap derives a project id.
function project(name) {
  const dir = path.join(work, name);
  mkdirSync(dir);
  const git = (...args) => spawnSync("git", args, { cwd: dir, stdio: "ignore", env: { ...process.env, GIT_AUTHOR_NAME: "conformance", GIT_AUTHOR_EMAIL: "c@example.com", GIT_COMMITTER_NAME: "conformance", GIT_COMMITTER_EMAIL: "c@example.com" } });
  git("init", "-q", "-b", "master");
  git("remote", "add", "origin", "https://github.com/meshpoint-dev/conformance.git");
  writeFileSync(path.join(dir, "README.md"), "# conformance\n");
  git("add", "README.md");
  git("commit", "-q", "-m", "init");
  return dir;
}

function connect(harness, dir) {
  const out = spawnSync("node", [BIN, "connect", harness, "--project", dir], { env, encoding: "utf8" });
  if (out.status !== 0) throw new Error(`connect ${harness} failed: ${out.stderr || out.stdout}`);
}

async function runClaudeCode(dir, checks) {
  connect("claude-code", dir);
  const debugLog = path.join(dir, "claude-debug.log");
  const out = await run("claude", ["-p", PROMPT, "--setting-sources", "project", "--debug", "--debug-file", debugLog, "--output-format", "json"], dir, env);
  checks.push(["claude exited 0", out.code === 0, out.code === 0 ? "" : `exit ${out.code}: ${out.stderr.slice(0, 300)}`]);
  let sessionId = "";
  try {
    sessionId = JSON.parse(out.stdout).session_id ?? "";
  } catch {
    // The checks below report it.
  }
  checks.push(["result JSON carries a session id", sessionId !== ""]);
  const log = existsSync(debugLog) ? readFileSync(debugLog, "utf8") : "";
  for (const event of ["SessionStart", "UserPromptSubmit", "Stop"]) {
    const re = new RegExp(`Hooks: ${event}(?::\\w+)? \\[meshpoint tap claude-code\\] finished with status 0`);
    checks.push([`${event} hook ran and exited 0`, re.test(log)]);
  }
  const hookErrors = log.split("\n").filter((l) => /\[ERROR\].*Hook/.test(l) || /Hook JSON output validation failed/.test(l));
  checks.push(["no hook answer was rejected", hookErrors.length === 0, hookErrors[0]?.slice(0, 200) ?? ""]);
  platformChecks(checks, sessionId);
}

async function runCodex(dir, checks) {
  const auth = path.join(homedir(), ".codex", "auth.json");
  if (!existsSync(auth)) {
    checks.push(["codex login present at ~/.codex/auth.json", false, "run codex login first"]);
    return;
  }
  const codexHome = path.join(work, "codex-home");
  mkdirSync(codexHome);
  copyFileSync(auth, path.join(codexHome, "auth.json"));
  const models = path.join(homedir(), ".codex", "models_cache.json");
  if (existsSync(models)) copyFileSync(models, path.join(codexHome, "models_cache.json"));
  const model = process.env.CONFORMANCE_CODEX_MODEL ?? "gpt-5.6-sol";
  writeFileSync(path.join(codexHome, "config.toml"), `model = "${model}"\n\n[projects.${JSON.stringify(dir)}]\ntrust_level = "trusted"\n`);
  const codexEnv = { ...env, CODEX_HOME: codexHome };
  try {
    connectWith("codex", dir, codexEnv);
    const out = await run("codex", ["exec", "--dangerously-bypass-hook-trust", "--skip-git-repo-check", "-C", dir, "--json", PROMPT], dir, codexEnv);
    writeFileSync(path.join(dir, "codex.stdout"), out.stdout);
    writeFileSync(path.join(dir, "codex.stderr"), out.stderr);
    checks.push(["codex exited 0", out.code === 0, out.code === 0 ? "" : `exit ${out.code}: ${out.stderr.slice(0, 300)}`]);
    // Codex reports hook trouble as error items in its JSON stream: a rejected answer, a field an
    // event cannot take, a clamped timeout. The notice about the bypass flag this run passes is not.
    const hookErrors = out.stdout
      .split("\n")
      .flatMap((l) => {
        try {
          const ev = JSON.parse(l);
          return ev?.type === "item.completed" && ev.item?.type === "error" && typeof ev.item.message === "string" ? [ev.item.message] : [];
        } catch {
          return [];
        }
      })
      .filter((m) => /hook/i.test(m) && !m.includes("--dangerously-bypass-hook-trust"));
    checks.push(["codex accepted the hooks file and every hook answer", hookErrors.length === 0, hookErrors[0]?.slice(0, 200) ?? ""]);
    platformChecks(checks, null);
  } finally {
    rmSync(codexHome, { recursive: true, force: true });
  }
}

function connectWith(harness, dir, e) {
  const out = spawnSync("node", [BIN, "connect", harness, "--project", dir], { env: e, encoding: "utf8" });
  if (out.status !== 0) throw new Error(`connect ${harness} failed: ${out.stderr || out.stdout}`);
}

// What every harness must have sent the platform: a recall at session start and the turns.
function platformChecks(checks, sessionId) {
  checks.push(["recall requested at session start", requests.some((r) => r.method === "GET" && r.url.startsWith("/v1/recall?"))]);
  const captures = requests.filter((r) => r.method === "POST" && r.url === "/v1/capture").map((r) => JSON.parse(r.body));
  checks.push(["turns captured", captures.some((c) => Array.isArray(c.turns) && c.turns.some((t) => /^\[user\]/.test(t.body)))]);
  checks.push(["capture names the harness session", captures.some((c) => typeof c.session === "string" && c.session !== "" && (sessionId === null || c.session === sessionId))]);
  checks.push(["capture reports the project from the git remote", captures.some((c) => c.project === "github.com--meshpoint-dev--conformance")]);
}

function run(cmd, args, cwd, e) {
  return new Promise((resolve) => {
    const child = spawn(cmd, args, { cwd, env: e, stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (c) => (stdout += c));
    child.stderr.on("data", (c) => (stderr += c));
    const timer = setTimeout(() => child.kill("SIGKILL"), RUN_TIMEOUT_MS);
    child.on("close", (code) => {
      clearTimeout(timer);
      resolve({ code, stdout, stderr });
    });
  });
}

function onPath(binary) {
  return spawnSync("sh", ["-c", `command -v ${binary}`], { stdio: "ignore" }).status === 0;
}

function fail(msg) {
  console.error(msg);
  process.exit(2);
}
