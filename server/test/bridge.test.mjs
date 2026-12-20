// Integration tests: run the bundled MCP server against a stand-in opencode.
// Run with `npm run build && npm test`.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn, execFileSync } from "node:child_process";
import { createInterface } from "node:readline";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const SERVER = path.resolve(here, "../../plugins/opencode-bridge/server/index.mjs");
// Copy the stand-in somewhere it can be made executable (some mounts drop the exec bit).
const FAKE = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "ocb-fake-")), "opencode");
fs.copyFileSync(path.join(here, "fake-opencode.mjs"), FAKE);
fs.chmodSync(FAKE, 0o755);

function tmp(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function makeRepo({ optIn } = {}) {
  const dir = tmp("ocb-repo-");
  const git = (...a) => execFileSync("git", a, { cwd: dir });
  git("init", "-q");
  git("config", "user.email", "t@t");
  git("config", "user.name", "t");
  fs.writeFileSync(path.join(dir, "README.md"), "# demo\n");
  if (optIn !== undefined) fs.writeFileSync(path.join(dir, ".opencode-bridge.json"), JSON.stringify({ enabled: optIn }) + "\n");
  git("add", ".");
  git("commit", "-qm", "init");
  return dir;
}

async function withServer(cwd, extraEnv, fn) {
  const env = { ...process.env, OC_BRIDGE_OPENCODE_BIN: FAKE, CLAUDE_PLUGIN_DATA: tmp("ocb-data-"), ...extraEnv };
  delete env.CLAUDE_CODE_REMOTE;
  delete env.OPENCODE_API_KEY;
  delete env.OC_BRIDGE_API_KEY;
  delete env.OC_BRIDGE_REQUIRE_OPTIN;
  Object.assign(env, extraEnv);
  const child = spawn("node", [SERVER], { cwd, env, stdio: ["pipe", "pipe", "ignore"] });
  const rl = createInterface({ input: child.stdout });
  const pending = new Map();
  rl.on("line", (l) => {
    const m = JSON.parse(l);
    pending.get(m.id)?.(m);
  });
  let id = 0;
  const rpc = (method, params) =>
    new Promise((res) => {
      const i = ++id;
      pending.set(i, res);
      child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: i, method, params }) + "\n");
    });
  await rpc("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "t", version: "0" } });
  child.stdin.write(JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }) + "\n");
  const call = async (name, args) => (await rpc("tools/call", { name, arguments: args })).result;
  try {
    return await fn({ call, rpc, env });
  } finally {
    child.kill();
  }
}

test("lists oc_ask and oc_code", async () => {
  await withServer(os.tmpdir(), {}, async ({ rpc }) => {
    const r = await rpc("tools/list", {});
    assert.deepEqual(r.result.tools.map((t) => t.name).sort(), ["oc_ask", "oc_code", "oc_result"]);
  });
});

test("oc_ask sends the prompt verbatim and reports usage", async () => {
  await withServer(os.tmpdir(), {}, async ({ call }) => {
    const r = await call("oc_ask", { prompt: "two words\nand a line" });
    assert.equal(r.structuredContent.status, "ok");
    assert.equal(r.structuredContent.answer, "pong: two words\nand a line");
    assert.equal(r.structuredContent.model, "opencode-go/glm-5.3-flash");
    assert.equal(r.structuredContent.cost_usd, 0.00037);
  });
});

test("free models are refused unless allowed", async () => {
  await withServer(os.tmpdir(), {}, async ({ call }) => {
    const r = await call("oc_ask", { prompt: "hi", model: "opencode/big-pickle" });
    assert.equal(r.isError, true);
    assert.match(r.content[0].text, /free model/);
  });
});

test("oc_code works in a repo with no config file", async () => {
  const repo = makeRepo();
  await withServer(repo, {}, async ({ call }) => {
    const r = await call("oc_code", { task: "add hello" });
    assert.equal(r.structuredContent.status, "ok");
  });
});

test("a repo can opt out", async () => {
  const repo = makeRepo({ optIn: false });
  await withServer(repo, {}, async ({ call }) => {
    const r = await call("oc_code", { task: "add hello" });
    assert.equal(r.isError, true);
    assert.match(r.content[0].text, /turned off/);
  });
});

test("strict mode needs an opt-in", async () => {
  const repo = makeRepo();
  await withServer(repo, { OC_BRIDGE_REQUIRE_OPTIN: "true" }, async ({ call }) => {
    const r = await call("oc_code", { task: "add hello" });
    assert.equal(r.isError, true);
    assert.match(r.content[0].text, /needs an opt-in/);
  });
  const allowed = makeRepo({ optIn: true });
  await withServer(allowed, { OC_BRIDGE_REQUIRE_OPTIN: "true" }, async ({ call }) => {
    const r = await call("oc_code", { task: "add hello" });
    assert.equal(r.structuredContent.status, "ok");
  });
});

test("oc_code works on a branch in a worktree and leaves the checkout alone", async () => {
  const repo = makeRepo();
  await withServer(repo, {}, async ({ call }) => {
    const r = await call("oc_code", { task: "add hello" });
    const s = r.structuredContent;
    assert.equal(s.status, "ok");
    assert.deepEqual(s.files_changed, [{ status: "A", path: "hello.txt" }]);
    assert.ok(s.branch.startsWith("oc/"));
    assert.equal(execFileSync("git", ["status", "--porcelain"], { cwd: repo }).toString(), "");
    assert.ok(!fs.existsSync(path.join(repo, "hello.txt")));

    const again = (await call("oc_code", { task: "again", branch: s.branch })).structuredContent;
    assert.equal(again.branch, s.branch);
    assert.equal(again.base, s.base, "follow-up review range starts where the branch started");
  });
});

test("plan mode returns a plan and removes its worktree", async () => {
  const repo = makeRepo();
  await withServer(repo, {}, async ({ call }) => {
    const s = (await call("oc_code", { task: "plan it", mode: "plan" })).structuredContent;
    assert.equal(s.status, "ok");
    assert.match(s.summary, /Plan:/);
    const branches = execFileSync("git", ["branch", "--list", "oc/*"], { cwd: repo }).toString().trim();
    assert.equal(branches, "");
  });
});

test("auth errors come back with an actionable hint", async () => {
  await withServer(os.tmpdir(), { FAKE_FAIL: "auth" }, async ({ call }) => {
    const r = await call("oc_ask", { prompt: "hi" });
    assert.equal(r.isError, true);
    assert.match(r.structuredContent.error, /rejected the key/);
  });
});

test("the key goes to opencode by env var and is never written to disk", async () => {
  const log = path.join(tmp("ocb-log-"), "log.jsonl");
  await withServer(os.tmpdir(), { OC_BRIDGE_API_KEY: "sk-canary-1", FAKE_LOG: log }, async ({ call, env }) => {
    await call("oc_ask", { prompt: "hi" });
    const entry = JSON.parse(fs.readFileSync(log, "utf8").trim().split("\n").at(-1));
    assert.equal(entry.key, "sk-canary-1");
    const config = fs.readFileSync(entry.cfg, "utf8");
    assert.ok(!config.includes("sk-canary-1"));
    assert.match(config, /OC_BRIDGE_EFFECTIVE_KEY/);
  });
});

test("cloud sessions with no key use a placeholder for the network secret", async () => {
  const log = path.join(tmp("ocb-log-"), "log.jsonl");
  await withServer(os.tmpdir(), { CLAUDE_CODE_REMOTE: "true", FAKE_LOG: log }, async ({ call }) => {
    await call("oc_ask", { prompt: "hi" });
    const entry = JSON.parse(fs.readFileSync(log, "utf8").trim().split("\n").at(-1));
    assert.equal(entry.key, "proxy-injected");
  });
});

test("timeouts are reported, not hung", async () => {
  await withServer(os.tmpdir(), { FAKE_SLEEP: "1" }, async ({ call }) => {
    const r = await call("oc_ask", { prompt: "hi", timeout_s: 10 });
    assert.equal(r.isError, true);
    assert.match(r.structuredContent.error, /timed out/);
  });
});

test("oc_code uses the one repo inside a folder that isn't a repo", async () => {
  const parent = tmp("ocb-parent-");
  const repo = makeRepo();
  const inside = path.join(parent, "app");
  fs.renameSync(repo, inside);
  await withServer(parent, {}, async ({ call }) => {
    const s = (await call("oc_code", { task: "add hello" })).structuredContent;
    assert.equal(s.status, "ok");
    assert.ok(s.branch.startsWith("oc/"));
    assert.match(s.warnings.join(" "), /used the one repo inside it/);
    assert.ok(!fs.existsSync(path.join(inside, "hello.txt")));
  });
});

test("oc_code asks for dir when a folder holds several repos", async () => {
  const parent = tmp("ocb-parent-");
  fs.renameSync(makeRepo(), path.join(parent, "a"));
  fs.renameSync(makeRepo(), path.join(parent, "b"));
  await withServer(parent, {}, async ({ call }) => {
    const r = await call("oc_code", { task: "add hello" });
    assert.equal(r.isError, true);
    assert.match(r.content[0].text, /several \(a, b\)\. Pass dir/);
  });
});

test("oc_code works on a copy of a plain folder and returns a patch", async () => {
  const dir = tmp("ocb-plain-");
  fs.writeFileSync(path.join(dir, "notes.md"), "hi\n");
  fs.mkdirSync(path.join(dir, "node_modules"));
  fs.writeFileSync(path.join(dir, "node_modules", "big.js"), "x");
  await withServer(dir, {}, async ({ call }) => {
    const s = (await call("oc_code", { task: "add hello" })).structuredContent;
    assert.equal(s.status, "ok");
    assert.ok(s.branch.startsWith("snapshot/"));
    assert.deepEqual(s.files_changed, [{ status: "A", path: "hello.txt" }]);
    assert.match(s.warnings.join(" "), /left out node_modules/);
    assert.ok(!fs.existsSync(path.join(dir, "hello.txt")), "original folder untouched");
    assert.ok(!fs.existsSync(path.join(s.worktree, "node_modules")));
    execFileSync("git", ["apply", s.patch], { cwd: dir });
    assert.match(fs.readFileSync(path.join(dir, "hello.txt"), "utf8"), /done: add hello/);
    // A follow-up goes back to the same copy.
    const again = (await call("oc_code", { task: "again", branch: s.branch })).structuredContent;
    assert.equal(again.worktree, s.worktree);
    assert.equal(again.status, "ok");
  });
});

test("slow runs return a job id, and oc_result waits for them", async () => {
  const repo = makeRepo();
  await withServer(repo, { FAKE_DELAY_MS: "1500" }, async ({ call }) => {
    const first = (await call("oc_code", { task: "add hello", wait_s: 0 })).structuredContent;
    assert.equal(first.status, "running");
    assert.match(first.job_id, /^job_/);
    const done = (await call("oc_result", { job_id: first.job_id, wait_s: 20 })).structuredContent;
    assert.equal(done.status, "ok");
    assert.equal(done.job_id, first.job_id);
    const missing = await call("oc_result", { job_id: "job_nope" });
    assert.equal(missing.isError, true);
  });
});
