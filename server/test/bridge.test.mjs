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
  const env = { ...process.env, OC_BRIDGE_OPENCODE_BIN: FAKE, CLAUDE_PLUGIN_DATA: tmp("ocb-data-"), OC_LIVE_CATALOG: "off", ...extraEnv };
  delete env.CLAUDE_CODE_REMOTE;
  delete env.OPENCODE_API_KEY;
  delete env.OC_BRIDGE_API_KEY;
  delete env.OC_BRIDGE_REQUIRE_OPTIN;
  // Paid tiers need a key, so most tests run with one. A test for "no key" passes OPENCODE_API_KEY: "".
  env.OPENCODE_API_KEY = "sk-test-default-key";
  env.OC_COOLDOWN_SECONDS = "0";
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
    assert.deepEqual(r.result.tools.map((t) => t.name).sort(), ["oc_ask", "oc_code", "oc_result", "oc_stats"]);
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

test("free models work by default and can be turned off", async () => {
  await withServer(os.tmpdir(), {}, async ({ call }) => {
    const s = (await call("oc_ask", { prompt: "hi", model: "opencode/big-pickle" })).structuredContent;
    assert.equal(s.status, "ok");
  });
  await withServer(os.tmpdir(), { OC_ALLOW_FREE_MODELS: "0" }, async ({ call }) => {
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

test("oc_code leaves build output out of its commit and tells the model to stay in scope", async () => {
  const repo = makeRepo();
  await withServer(repo, { FAKE_BUILD_OUTPUT: "1" }, async ({ call }) => {
    const s = (await call("oc_code", { task: "add hello" })).structuredContent;
    assert.equal(s.status, "ok");
    assert.deepEqual(s.files_changed.map((f) => f.path), ["hello.txt"]);
    assert.ok(s.warnings.some((w) => /Left 2 build-output file/.test(w)), s.warnings.join(" | "));
    const sent = execFileSync("git", ["-C", repo, "show", `${s.branch}:hello.txt`], { encoding: "utf8" });
    assert.match(sent, /Change only what this task asks for/);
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

test("with no key set, opencode gets no key at all, not a made-up one", async () => {
  const log = path.join(tmp("ocb-log-"), "log.jsonl");
  await withServer(os.tmpdir(), { FAKE_LOG: log, OPENCODE_API_KEY: "" }, async ({ call }) => {
    const r = (await call("oc_ask", { prompt: "hi", tier: "free" })).structuredContent;
    assert.equal(r.status, "ok");
  });
  const entry = readLog(log).at(-1);
  assert.equal(entry.envKey, null);
  assert.equal(entry.key, null);
  assert.equal(JSON.parse(entry.cfgText).provider, undefined, "no key reference in the config");
});

test("a paid tier with no key fails at once with how to set one, and never starts opencode", async () => {
  const log = path.join(tmp("ocb-log-"), "log.jsonl");
  await withServer(os.tmpdir(), { FAKE_LOG: log, OPENCODE_API_KEY: "" }, async ({ call }) => {
    for (const tier of ["flash", "code", "pro"]) {
      const r = await call("oc_ask", { prompt: "hi", tier });
      assert.equal(r.isError, true, tier);
      assert.match(r.content[0].text, /No OpenCode API key is set/);
      assert.match(r.content[0].text, /OPENCODE_API_KEY/);
    }
  });
  assert.ok(!fs.existsSync(log), "opencode was never run");
});

test("a real key in the plugin's setting wins over OPENCODE_API_KEY", async () => {
  const log = path.join(tmp("ocb-log-"), "log.jsonl");
  await withServer(os.tmpdir(), { FAKE_LOG: log, OC_BRIDGE_API_KEY: "sk-setting-1", OPENCODE_API_KEY: "sk-env-2" }, async ({ call }) => {
    await call("oc_ask", { prompt: "hi" });
  });
  const entry = readLog(log).at(-1);
  assert.equal(entry.envKey, "sk-setting-1");
  assert.ok(!entry.cfgText.includes("sk-setting-1"));
});

// A cloud session whose proxy adds the key (a network secret for opencode.ai) has no key of its own.
const CLOUD = { CLAUDE_CODE_REMOTE: "true", HTTPS_PROXY: "http://127.0.0.1:1", OPENCODE_API_KEY: "" };

test("in a cloud session with no key, paid tiers run on a stand-in key that the proxy replaces", async () => {
  const log = path.join(tmp("ocb-log-"), "log.jsonl");
  await withServer(os.tmpdir(), { ...CLOUD, FAKE_LOG: log }, async ({ call }) => {
    for (const tier of ["flash", "code", "pro"]) {
      const r = await call("oc_ask", { prompt: "hi", tier });
      assert.equal(r.structuredContent.status, "ok", tier);
    }
  });
  const entries = readLog(log);
  assert.equal(entries.length, 3);
  for (const entry of entries) {
    assert.equal(entry.envKey, "proxy-injected");
    assert.equal(entry.key, "proxy-injected");
    assert.match(entry.cfgText, /OC_BRIDGE_EFFECTIVE_KEY/);
  }
});

test("the free tier still goes keyless first in a cloud session, then on a stand-in key", async () => {
  const repo = makeRepo();
  const log = path.join(tmp("ocb-log-"), "log.jsonl");
  await withServer(repo, { ...CLOUD, FAKE_LOG: log }, async ({ call }) => {
    const s = (await call("oc_ask", { prompt: "hi", tier: "free" })).structuredContent;
    assert.equal(s.status, "ok");
    assert.equal(s.attempts[0].access, "keyless");
  });
  assert.equal(readLog(log)[0].envKey, null, "the free try carried no key");
  await withServer(repo, { ...CLOUD, FAKE_LIMIT_MODELS: DEEPSEEK }, async ({ call }) => {
    const s = (await call("oc_ask", { prompt: "hi", tier: "free" })).structuredContent;
    assert.equal(s.status, "ok");
    assert.deepEqual(s.attempts.slice(0, 2).map((a) => `${a.model} ${a.access} ${a.outcome}`), [`${DEEPSEEK} keyless limited`, `${DEEPSEEK} key ok`]);
  });
});

test("a real key still wins over the stand-in in a cloud session", async () => {
  const log = path.join(tmp("ocb-log-"), "log.jsonl");
  await withServer(os.tmpdir(), { ...CLOUD, OPENCODE_API_KEY: "sk-real-1", FAKE_LOG: log }, async ({ call }) => {
    await call("oc_ask", { prompt: "hi" });
  });
  assert.equal(readLog(log).at(-1).envKey, "sk-real-1");
});

test("the stand-in key is never sent outside a cloud session, or when OC_BRIDGE_PROXY_KEY=0", async () => {
  const log = path.join(tmp("ocb-log-"), "log.jsonl");
  // No proxy (HTTPS_PROXY unset), though in a cloud session.
  await withServer(os.tmpdir(), { CLAUDE_CODE_REMOTE: "true", HTTPS_PROXY: "", https_proxy: "", OPENCODE_API_KEY: "", FAKE_LOG: log }, async ({ call }) => {
    const r = await call("oc_ask", { prompt: "hi", tier: "flash" });
    assert.equal(r.isError, true);
    assert.match(r.content[0].text, /No OpenCode API key is set/);
  });
  // A cloud session that turned it off.
  await withServer(os.tmpdir(), { ...CLOUD, OC_BRIDGE_PROXY_KEY: "0", FAKE_LOG: log }, async ({ call }) => {
    const r = await call("oc_ask", { prompt: "hi", tier: "flash" });
    assert.equal(r.isError, true);
  });
  // Forced on outside a cloud session.
  await withServer(os.tmpdir(), { OC_BRIDGE_PROXY_KEY: "1", OPENCODE_API_KEY: "", FAKE_LOG: log }, async ({ call }) => {
    const r = await call("oc_ask", { prompt: "hi", tier: "flash" });
    assert.equal(r.structuredContent.status, "ok");
  });
  const entries = readLog(log);
  assert.equal(entries.length, 1, "opencode only ran when the stand-in was forced on");
  assert.equal(entries[0].envKey, "proxy-injected");
});

test("a 401 on the stand-in key says the proxy added no key", async () => {
  await withServer(os.tmpdir(), { ...CLOUD, FAKE_FAIL: "auth" }, async ({ call }) => {
    const r = await call("oc_ask", { prompt: "hi", tier: "flash" });
    assert.equal(r.isError, true);
    assert.match(r.structuredContent.error, /network secret for opencode\.ai/);
  });
});

test("runs use opencode 2.x flags: no --dir, a private server, archived sessions", async () => {
  const log = path.join(tmp("ocb-log-"), "log.jsonl");
  const repo = makeRepo();
  await withServer(repo, { FAKE_LOG: log }, async ({ call }) => {
    const r = await call("oc_ask", { prompt: "hi" });
    assert.equal(r.structuredContent.status, "ok");
  });
  const entry = readLog(log).at(-1);
  assert.ok(!entry.args.includes("--dir"));
  for (const f of ["--standalone", "--archived", "--print-logs"]) assert.ok(entry.args.includes(f), f);
  assert.equal(entry.args[entry.args.indexOf("--log-level") + 1], "info");
  const ask = JSON.parse(entry.cfgText).agent.ask.tools;
  for (const t of ["shell", "execute", "question", "subagent"]) assert.equal(ask[t], false, t);
  assert.notEqual(ask.read, false, "free models refuse a request with no tools at all");
});

test("a usage limit reported in a retry event stops the try at once", async () => {
  const started = Date.now();
  await withServer(os.tmpdir(), { OPENCODE_API_KEY: "sk-test-key-123456", FAKE_RETRY_MODELS: "opencode/deepseek-v4.1-flash-free", FAKE_RETRY_MESSAGE: "Free usage limit reached. Free models work in OpenCode" }, async ({ call }) => {
    const s = (await call("oc_ask", { prompt: "hi", tier: "free" })).structuredContent;
    assert.equal(s.attempts[0].outcome, "limited");
  });
  assert.ok(Date.now() - started < 20_000);
});

test("endless retries count as a stall, with opencode's reason", async () => {
  await withServer(os.tmpdir(), { OC_ASK_STALL_SECONDS: "2", FAKE_RETRY_MODELS: "opencode-go/glm-5.3-flash" }, async ({ call }) => {
    const s = (await call("oc_ask", { prompt: "hi", fallback: false })).structuredContent;
    assert.equal(s.attempts[0].outcome, "stalled");
    assert.match(s.attempts[0].error, /kept retrying.*can't reach opencode\.ai/);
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

test("each run reports its savings and oc_stats adds them up", async () => {
  const repo = makeRepo();
  await withServer(repo, {}, async ({ call, env }) => {
    const a = (await call("oc_ask", { prompt: "secret prompt words" })).structuredContent;
    assert.equal(a.savings.opencode_cost_usd, 0.00037);
    assert.equal(typeof a.savings.est_claude_tokens_saved, "number");
    const c = (await call("oc_code", { task: "add hello" })).structuredContent;
    assert.ok(c.diff_chars > 0);
    const s = (await call("oc_stats", {})).structuredContent;
    assert.equal(s.scope, "session");
    assert.equal(s.delegations, 2);
    assert.deepEqual(s.by_tool, { oc_ask: 1, oc_code: 1 });
    assert.equal(s.opencode.cost_usd, 0.00074);
    assert.equal(s.est_claude_work_tokens, 2 * (120 + 54 + 0 + 1));
    assert.ok(s.est_claude_overhead_tokens >= 300);
    assert.equal(s.est_claude_tokens_saved, s.est_claude_work_tokens - s.est_claude_overhead_tokens);
    const log = fs.readFileSync(path.join(env.CLAUDE_PLUGIN_DATA, "usage.jsonl"), "utf8");
    assert.equal(log.trim().split("\n").length, 2);
    assert.ok(!log.includes("secret prompt words"), "the log holds numbers, not prompts");
    assert.ok(!log.includes("add hello"));
  });
});

test("oc_stats separates this session from the whole log", async () => {
  const repo = makeRepo();
  const data = tmp("ocb-shared-data-");
  await withServer(repo, { CLAUDE_PLUGIN_DATA: data }, async ({ call }) => {
    await call("oc_ask", { prompt: "one" });
  });
  await withServer(repo, { CLAUDE_PLUGIN_DATA: data }, async ({ call }) => {
    assert.equal((await call("oc_stats", {})).structuredContent.delegations, 0);
    assert.equal((await call("oc_stats", { scope: "all" })).structuredContent.delegations, 1);
  });
});

test("polls count toward overhead, and tracking can be turned off", async () => {
  const repo = makeRepo();
  await withServer(repo, { FAKE_DELAY_MS: "1200" }, async ({ call }) => {
    const first = (await call("oc_ask", { prompt: "slow", wait_s: 0 })).structuredContent;
    await call("oc_result", { job_id: first.job_id, wait_s: 20 });
    const s = (await call("oc_stats", {})).structuredContent;
    assert.equal(s.delegations, 1);
    assert.ok(s.est_claude_overhead_tokens >= 300, "run plus one poll");
  });
  await withServer(repo, { OC_BRIDGE_USAGE_LOG: "off" }, async ({ call, env }) => {
    await call("oc_ask", { prompt: "x" });
    assert.ok(!fs.existsSync(path.join(env.CLAUDE_PLUGIN_DATA, "usage.jsonl")));
    assert.equal((await call("oc_stats", {})).structuredContent.delegations, 0);
  });
});

const readLog = (file) => fs.readFileSync(file, "utf8").trim().split("\n").map((l) => JSON.parse(l));

test("an unavailable model falls back to the tier's next one", async () => {
  const repo = makeRepo();
  await withServer(repo, { FAKE_FAIL_MODELS: "opencode-go/glm-5.3" }, async ({ call }) => {
    const s = (await call("oc_code", { task: "add hello" })).structuredContent;
    assert.equal(s.status, "ok");
    assert.equal(s.model, "opencode-go/deepseek-v4-pro");
    assert.deepEqual(s.attempts.map((a) => [a.model, a.outcome]), [
      ["opencode-go/glm-5.3", "error"],
      ["opencode-go/deepseek-v4-pro", "ok"],
    ]);
  });
});

test("fallback can be turned off, and account errors never fall back", async () => {
  const repo = makeRepo();
  await withServer(repo, { FAKE_FAIL_MODELS: "opencode-go/glm-5.3-flash" }, async ({ call }) => {
    const r = await call("oc_ask", { prompt: "hi", fallback: false });
    assert.equal(r.isError, true);
    assert.equal(r.structuredContent.attempts.length, 1);
  });
  await withServer(repo, { FAKE_FAIL: "auth" }, async ({ call }) => {
    const r = await call("oc_ask", { prompt: "hi" });
    assert.equal(r.structuredContent.attempts.length, 1);
  });
});

test("a stalled model is stopped, its partial edit undone, and the next model runs", async () => {
  const repo = makeRepo();
  await withServer(repo, { FAKE_STALL_MODELS: "opencode-go/glm-5.3", OC_STALL_SECONDS: "1" }, async ({ call }) => {
    const s = (await call("oc_code", { task: "add hello" })).structuredContent;
    assert.equal(s.status, "ok");
    assert.equal(s.attempts[0].outcome, "stalled");
    assert.deepEqual(s.files_changed.map((f) => f.path), ["hello.txt"], "the stalled model's partial.txt is gone");
  });
});

test("effort maps to opencode's model variant, and medium leaves the model's default", async () => {
  const repo = makeRepo();
  const log = path.join(tmp("ocb-log-"), "calls.jsonl");
  await withServer(repo, { FAKE_LOG: log }, async ({ call }) => {
    await call("oc_ask", { prompt: "a", effort: "high" });
    await call("oc_ask", { prompt: "b", effort: "medium" });
  });
  const [a, b] = readLog(log);
  assert.match(a.args[a.args.indexOf("-m") + 1], /#high$/);
  assert.ok(!b.args[b.args.indexOf("-m") + 1].includes("#"));
  assert.ok(!a.args.includes("--variant"));
});

test("the free tier works without a setting, warns in its schema, and a repo can turn it off", async () => {
  const repo = makeRepo();
  await withServer(repo, {}, async ({ call, rpc }) => {
    const s = (await call("oc_ask", { prompt: "hi", tier: "free" })).structuredContent;
    assert.equal(s.status, "ok");
    assert.equal(s.model, "opencode/deepseek-v4.1-flash-free");
    const tools = (await rpc("tools/list", {})).result.tools;
    const tierDoc = tools.find((t) => t.name === "oc_code").inputSchema.properties.tier.description;
    assert.match(tierDoc, /WARNING.*train on prompts.*ask if it's okay/s);
  });
  const off = makeRepo();
  fs.writeFileSync(path.join(off, "notes.md"), "x");
  fs.writeFileSync(path.join(off, ".opencode-bridge.json"), JSON.stringify({ allow_free_models: false }));
  await withServer(off, {}, async ({ call }) => {
    const r = await call("oc_code", { task: "add hello", tier: "free" });
    assert.equal(r.isError, true);
    assert.match(r.content[0].text, /turned off/);
  });
});

test("paid tiers never fall back to free models", async () => {
  const repo = makeRepo();
  await withServer(repo, { FAKE_FAIL_MODELS: "opencode-go/glm-5.3-flash", OC_FALLBACK_FLASH: "opencode/glm-5.3-flash-free,opencode-go/qwen3.8-flash" }, async ({ call }) => {
    const s = (await call("oc_ask", { prompt: "hi" })).structuredContent;
    assert.equal(s.model, "opencode-go/qwen3.8-flash");
  });
  // The free tier may fall back to another free model.
  await withServer(repo, { FAKE_FAIL_MODELS: "opencode/deepseek-v4.1-flash-free" }, async ({ call }) => {
    const s = (await call("oc_ask", { prompt: "hi", tier: "free" })).structuredContent;
    assert.equal(s.model, "opencode/hy4-flash-free");
  });
});

test("verify runs the check and reports pass or fail", async () => {
  const repo = makeRepo();
  await withServer(repo, {}, async ({ call }) => {
    const ok = (await call("oc_code", { task: "add hello", verify: "grep -q 'must pass' hello.txt && echo all good" })).structuredContent;
    assert.equal(ok.verify.passed, true, "the check passes and the task told the model about it");
    assert.match(ok.verify.output_tail, /all good/);
    const bad = (await call("oc_code", { task: "add hello", verify: "echo nope; exit 3" })).structuredContent;
    assert.equal(bad.verify.passed, false);
    assert.equal(bad.verify.exit_code, 3);
    assert.match(bad.verify.output_tail, /nope/);
  });
});

test("oc_result with wait_s 0 reports a running job's progress", async () => {
  const repo = makeRepo();
  await withServer(repo, { FAKE_MID_DELAY_MS: "2500" }, async ({ call }) => {
    const first = (await call("oc_code", { task: "add hello", wait_s: 0 })).structuredContent;
    assert.equal(first.status, "running");
    await new Promise((r) => setTimeout(r, 1000));
    const p = (await call("oc_result", { job_id: first.job_id, wait_s: 0 })).structuredContent;
    assert.equal(p.status, "running");
    assert.equal(p.progress.phase, "running");
    assert.equal(p.progress.model, "opencode-go/glm-5.3");
    assert.equal(p.progress.steps, 1);
    assert.equal(p.progress.latest_message, "Looking at the repo");
    const done = (await call("oc_result", { job_id: first.job_id, wait_s: 20 })).structuredContent;
    assert.equal(done.status, "ok");
  });
});

test("the delegation hint fires after many reads, a few times at most, and can be turned off", () => {
  const hook = path.resolve(here, "../../plugins/opencode-bridge/hooks/delegation-hint.mjs");
  const data = tmp("ocb-hint-");
  const run = (extra = {}, size = 100) =>
    execFileSync("node", [hook], {
      input: JSON.stringify({ session_id: "s1", tool_name: "Read", tool_response: "x".repeat(size) }),
      env: { ...process.env, CLAUDE_PLUGIN_DATA: data, ...extra },
    }).toString();
  const outs = Array.from({ length: 40 }, () => run());
  const hints = outs.filter(Boolean);
  assert.equal(outs.slice(0, 7).filter(Boolean).length, 0);
  assert.match(JSON.parse(outs[7]).hookSpecificOutput.additionalContext, /oc_ask/);
  assert.equal(hints.length, 3);
  assert.equal(run({ CLAUDE_PLUGIN_OPTION_DELEGATION_HINTS: "false" }), "");
  const big = execFileSync("node", [hook], {
    input: JSON.stringify({ session_id: "s2", tool_name: "Read", tool_response: "x".repeat(70 * 1024) }),
    env: { ...process.env, CLAUDE_PLUGIN_DATA: data },
  }).toString();
  assert.match(JSON.parse(big).hookSpecificOutput.additionalContext, /KB/);
});

import http from "node:http";

async function withCatalog(lists, fn) {
  const server = http.createServer((req, res) => {
    const body = req.url.startsWith("/inference/go/") ? lists.go : lists.opencode;
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ object: "list", data: body }));
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    return await fn({ OC_LIVE_CATALOG: "on", OC_LIVE_CATALOG_URL_BASE: base, NO_PROXY: "127.0.0.1", no_proxy: "127.0.0.1" });
  } finally {
    server.close();
  }
}

const freeModel = (id) => ({ id, type: "chat", cost: { text: { input: { price: 0 }, output: { price: 0 } } }, capabilities: { tools: { supported: true } } });
const paidModel = (id) => ({ id, type: "chat", cost: { text: { input: { price: 0.15 }, output: { price: 0.6 } } } });

test("models OpenCode no longer lists are skipped before any call", async () => {
  const repo = makeRepo();
  const lists = {
    opencode: [freeModel("mimo-v2.6-flash-free"), freeModel("big-pickle")],
    go: [paidModel("glm-5.3"), paidModel("glm-5.3-flash"), paidModel("qwen3.8-max")],
  };
  await withCatalog(lists, async (env) => {
    await withServer(repo, env, async ({ call }) => {
      const a = (await call("oc_ask", { prompt: "hi", tier: "free" })).structuredContent;
      assert.equal(a.status, "ok");
      assert.equal(a.model, "opencode/mimo-v2.6-flash-free");
      assert.ok(a.attempts.some((t) => t.model === "opencode/deepseek-v4.1-flash-free" && t.outcome === "skipped"));
      const c = (await call("oc_code", { task: "add hello", fallback: true })).structuredContent;
      assert.equal(c.model, "opencode-go/glm-5.3");
      assert.ok(c.attempts.some((t) => t.model === "opencode-go/deepseek-v4-pro" && t.outcome === "skipped"));
    });
  });
});

test("when every listed free model is gone, other live free models are tried", async () => {
  const repo = makeRepo();
  await withCatalog({ opencode: [freeModel("brand-new-free")], go: [paidModel("glm-5.3-flash")] }, async (env) => {
    await withServer(repo, env, async ({ call }) => {
      const a = (await call("oc_ask", { prompt: "hi", tier: "free" })).structuredContent;
      assert.equal(a.model, "opencode/brand-new-free");
    });
  });
});

test("a model that already did work keeps it instead of starting over on another model", async () => {
  const repo = makeRepo();
  await withServer(repo, { FAKE_WORK_THEN_FAIL_MODELS: "opencode-go/glm-5.3" }, async ({ call }) => {
    const r = await call("oc_code", { task: "add hello" });
    const s = r.structuredContent;
    assert.equal(s.attempts.length, 1, "no second model paid for the same work");
    assert.equal(s.status, "error");
    assert.deepEqual(s.files_changed.map((f) => f.path), ["hello.txt"], "the work is kept on the branch");
    assert.ok(s.savings.est_claude_tokens_saved < 0, "a failed run counts as a loss");
    assert.match(s.savings.note, /saved no Claude work/);
    const st = (await call("oc_stats", {})).structuredContent;
    assert.equal(st.unusable, 1);
    assert.equal(st.wasted_usd, 0.01);
    assert.equal(st.est_claude_work_tokens, 0);
  });
});

test("a long silent stretch after the model has started isn't treated as a stall", async () => {
  const repo = makeRepo();
  await withServer(repo, { FAKE_LATE_SILENCE_MS: "2500", OC_STALL_SECONDS: "1" }, async ({ call }) => {
    const s = (await call("oc_code", { task: "add hello" })).structuredContent;
    assert.equal(s.status, "ok");
    assert.equal(s.attempts.length, 1);
  });
});

test("runs with no change or a failed check save nothing", async () => {
  const repo = makeRepo();
  await withServer(repo, {}, async ({ call }) => {
    const bad = (await call("oc_code", { task: "add hello", verify: "exit 1" })).structuredContent;
    assert.ok(bad.savings.est_claude_tokens_saved < 0);
    const plan = (await call("oc_code", { task: "plan it", mode: "plan" })).structuredContent;
    assert.equal(plan.savings.note, undefined, "a plan is a usable answer");
  });
});

test("free models go out keyless first, and paid ones get the key", async () => {
  const repo = makeRepo();
  const log = path.join(tmp("ocb-log-"), "calls.jsonl");
  await withServer(repo, { FAKE_LOG: log, OPENCODE_API_KEY: "sk-test-key-123456" }, async ({ call }) => {
    const free = (await call("oc_ask", { prompt: "a", tier: "free" })).structuredContent;
    assert.equal(free.status, "ok");
    assert.equal(free.attempts[0].access, "keyless");
    await call("oc_ask", { prompt: "b", tier: "flash" });
  });
  const [free, paid] = readLog(log);
  assert.equal(free.envKey, null, "no key reaches a keyless run");
  assert.equal(free.key, null);
  assert.equal(JSON.parse(free.cfgText).provider, undefined);
  assert.equal(paid.envKey, "sk-test-key-123456");
  assert.ok(JSON.parse(paid.cfgText).provider["opencode-go"], "the Go provider gets the key");
});

test("a free model that never answers hands over in time to the next one", async () => {
  const repo = makeRepo();
  await withServer(repo, { FAKE_STALL_MODELS: "opencode/deepseek-v4.1-flash-free", OC_ASK_STALL_SECONDS: "1" }, async ({ call }) => {
    const s = (await call("oc_ask", { prompt: "hi", tier: "free", timeout_s: 30 })).structuredContent;
    assert.equal(s.status, "ok");
    assert.equal(s.model, "opencode/hy4-flash-free");
    assert.equal(s.attempts[0].outcome, "stalled");
  });
});

test("a failed try carries opencode's own log lines, with keys masked", async () => {
  const repo = makeRepo();
  await withServer(repo, { FAKE_FAIL: "auth", FAKE_STDERR: "INFO 2026 service=llm status=401 retrying Authorization: Bearer sk-abcdef1234567\nINFO boring line" }, async ({ call }) => {
    const r = await call("oc_ask", { prompt: "hi" });
    const err = r.structuredContent.attempts[0].error;
    assert.match(err, /opencode log: .*status=401/);
    assert.ok(!err.includes("sk-abcdef1234567"));
    assert.ok(!err.includes("boring line"));
  });
});

const DEEPSEEK = "opencode/deepseek-v4.1-flash-free";
const ALL_FREE = [DEEPSEEK, "opencode/hy4-flash-free", "opencode/mimo-v2.6-flash-free", "opencode/nemotron-3.5-lightning-free", "opencode/iceman-free"].join(",");

test("a keyless free model that is limited gets one more try with the key", async () => {
  const repo = makeRepo();
  const log = path.join(tmp("ocb-log-"), "calls.jsonl");
  await withServer(repo, { FAKE_LOG: log, FAKE_LIMIT_MODELS: DEEPSEEK }, async ({ call }) => {
    const started = Date.now();
    const s = (await call("oc_ask", { prompt: "hi", tier: "free" })).structuredContent;
    assert.ok(Date.now() - started < 15000, "no minute-long wait on a limit");
    assert.equal(s.status, "ok");
    assert.equal(s.model, DEEPSEEK);
    assert.deepEqual(s.attempts.map((a) => `${a.outcome}/${a.access}`), ["limited/keyless", "ok/key"]);
    assert.match(s.attempts[0].error, /Free usage limit reached/);
    assert.ok(!s.attempts[0].error.includes("https://"), "links from the log are left out");
  });
  const [keyless, keyed] = readLog(log);
  assert.equal(keyless.envKey, null);
  assert.equal(keyed.envKey, "sk-test-default-key");
});

test("when keyless and keyed are both limited, the free models are skipped and the paid tier runs", async () => {
  const repo = makeRepo();
  await withServer(repo, { FAKE_LIMIT_MODELS: ALL_FREE, FAKE_LIMIT_ALL: "1" }, async ({ call }) => {
    const s = (await call("oc_ask", { prompt: "hi", tier: "free" })).structuredContent;
    assert.equal(s.model, "opencode-go/glm-5.3-flash");
    assert.deepEqual(
      s.attempts.map((a) => a.outcome),
      ["limited", "limited", "skipped", "skipped", "skipped", "skipped", "ok"],
    );
    assert.deepEqual(s.attempts.slice(0, 2).map((a) => a.access), ["keyless", "key"]);
  });
});

test("a Go key refused on a free model (provider.go-active) counts as a limit and falls to the paid tier", async () => {
  const repo = makeRepo();
  await withServer(repo, { FAKE_LIMIT_MODELS: DEEPSEEK, FAKE_GO_ACTIVE_MODELS: DEEPSEEK }, async ({ call }) => {
    const started = Date.now();
    const s = (await call("oc_ask", { prompt: "hi", tier: "free" })).structuredContent;
    assert.ok(Date.now() - started < 15000);
    assert.equal(s.status, "ok");
    assert.equal(s.model, "opencode-go/glm-5.3-flash");
    assert.equal(s.attempts[1].outcome, "limited");
    assert.match(s.attempts[1].error, /Go is active/);
  });
});

test("with no key there is no keyed try: a limited keyless model ends the free tier", async () => {
  await withServer(os.tmpdir(), { OPENCODE_API_KEY: "", FAKE_LIMIT_MODELS: ALL_FREE }, async ({ call }) => {
    const s = (await call("oc_ask", { prompt: "hi", tier: "free" })).structuredContent;
    assert.equal(s.status, "error");
    assert.deepEqual(s.attempts.map((a) => a.outcome), ["limited", "skipped", "skipped", "skipped", "skipped", "skipped"]);
    assert.match(s.attempts[1].error, /no key is set to try/);
    assert.match(s.attempts.at(-1).error, /No OpenCode API key/);
  });
});

test("a refused rung is remembered for the cooldown, then keyless is tried again", async () => {
  const repo = makeRepo();
  const log = path.join(tmp("ocb-log-"), "calls.jsonl");
  await withServer(repo, { FAKE_LOG: log, FAKE_LIMIT_MODELS: DEEPSEEK, OC_COOLDOWN_SECONDS: "3" }, async ({ call }) => {
    await call("oc_ask", { prompt: "one", tier: "free" });
    const second = (await call("oc_ask", { prompt: "two", tier: "free" })).structuredContent;
    assert.deepEqual(second.attempts.map((a) => a.access), ["key"], "starts on the key while keyless is cooling down");
    await new Promise((r) => setTimeout(r, 3200));
    const third = (await call("oc_ask", { prompt: "three", tier: "free" })).structuredContent;
    assert.equal(third.attempts[0].access, "keyless", "keyless is tried again after the cooldown");
  });
});

test("a paid plan's limit does not try more paid models", async () => {
  const repo = makeRepo();
  await withServer(repo, { FAKE_LIMIT_MODELS: "opencode-go/glm-5.3-flash", FAKE_LIMIT_ALL: "1" }, async ({ call }) => {
    const s = (await call("oc_ask", { prompt: "hi", tier: "flash" })).structuredContent;
    assert.equal(s.status, "error");
    assert.deepEqual(s.attempts.map((a) => a.outcome), ["limited"]);
  });
});

const GLM = "opencode-go/glm-5.3-flash";
const DS_FLASH = "opencode-go/deepseek-v4.1-flash";

test("a route that fails goes to the back of the line for a cooldown", async () => {
  const repo = makeRepo();
  await withServer(repo, { FAKE_FAIL_MODELS: GLM, OC_COOLDOWN_SECONDS: "60" }, async ({ call }) => {
    const first = (await call("oc_ask", { prompt: "one", tier: "flash" })).structuredContent;
    assert.deepEqual(first.attempts.map((a) => `${a.model}:${a.outcome}`), [`${GLM}:error`, `${DS_FLASH}:ok`]);
    const second = (await call("oc_ask", { prompt: "two", tier: "flash" })).structuredContent;
    assert.deepEqual(second.attempts.map((a) => `${a.model}:${a.outcome}`), [`${DS_FLASH}:ok`], "the failing model isn't tried first again");
    const named = (await call("oc_ask", { prompt: "three", model: GLM })).structuredContent;
    assert.equal(named.attempts[0].model, GLM, "a model the caller names stays first");
  });
});

test("a route that answers slowly is demoted, and oc_stats shows how each route is doing", async () => {
  const repo = makeRepo();
  await withServer(repo, { FAKE_SLOW_MODELS: GLM, FAKE_SLOW_MS: "1500", OC_SLOW_SECONDS: "0.5", OC_COOLDOWN_SECONDS: "60" }, async ({ call }) => {
    const first = (await call("oc_ask", { prompt: "one", tier: "flash" })).structuredContent;
    assert.equal(first.model, GLM);
    const second = (await call("oc_ask", { prompt: "two", tier: "flash" })).structuredContent;
    assert.equal(second.model, DS_FLASH, "the slow model is passed over");
    const stats = (await call("oc_stats", {})).structuredContent;
    const slow = stats.routes.find((r) => r.model === GLM);
    assert.equal(slow.state, "slow");
    assert.ok(slow.avg_first_step_s >= 1.4, `average first step was ${slow.avg_first_step_s}s`);
    assert.equal(stats.routes.find((r) => r.model === DS_FLASH).state, "ok");
    assert.equal(stats.free_access.keyless, "ok");
  });
});

test("oc_stats says which way into the free models is cooling down", async () => {
  const repo = makeRepo();
  await withServer(repo, { FAKE_LIMIT_MODELS: ALL_FREE, FAKE_LIMIT_ALL: "1", OC_COOLDOWN_SECONDS: "60" }, async ({ call }) => {
    await call("oc_ask", { prompt: "hi", tier: "free" });
    const stats = (await call("oc_stats", {})).structuredContent;
    assert.match(stats.free_access.keyless, /limited, tried again in \d+s/);
    assert.match(stats.free_access.key, /limited/);
    assert.ok(stats.routes.some((r) => r.model === GLM && r.state === "ok"));
  });
});
