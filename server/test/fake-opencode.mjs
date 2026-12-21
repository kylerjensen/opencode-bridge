#!/usr/bin/env node
// Stand-in for `opencode run --format json`, emitting the same event shapes.
import fs from "node:fs";
const args = process.argv.slice(2);
if (process.env.FAKE_LOG) fs.appendFileSync(process.env.FAKE_LOG, JSON.stringify({ args, cwd: process.cwd(), cfg: process.env.OPENCODE_CONFIG, cfgText: process.env.OPENCODE_CONFIG ? fs.readFileSync(process.env.OPENCODE_CONFIG, "utf8") : null, key: process.env.OC_BRIDGE_EFFECTIVE_KEY ?? null, envKey: process.env.OPENCODE_API_KEY ?? null }) + "\n");
if (process.env.FAKE_STDERR) process.stderr.write(process.env.FAKE_STDERR + "\n");
const agent = args[args.indexOf("--agent") + 1];
// opencode 2.x: -m provider/model#variant.
const model = args[args.indexOf("-m") + 1].split("#")[0];
const listed = (v) => (v ?? "").split(",").includes(model);
const msg = fs.readFileSync(0, "utf8");
const sid = "ses_fake123";
const emit = (type, data) => console.log(JSON.stringify({ type, timestamp: Date.now(), sessionID: sid, ...data }));
const keyed = Boolean(process.env.OPENCODE_API_KEY);
const isFree = model.startsWith("opencode/");
// OpenCode's free models refuse a request that carries no tools. The agent's tools map is the stand-in's view of that.
let noTools = false;
try { noTools = JSON.parse(fs.readFileSync(process.env.OPENCODE_CONFIG, "utf8")).agent?.[agent]?.tools?.read === false; } catch {}
const limitLog = () => process.stderr.write(`timestamp=2026-12-21T06:50:00Z level=ERROR run=x message="stream error" providerID=opencode modelID=${model} error.error="AI_APICallError: Free usage limit reached. Free models work in OpenCode (https://opencode.ai); subscribe to OpenCode Go to keep going: https://opencode.ai/go?utm_source=gateway"\n`);
if (args.includes("--dir")) { console.error("error: unknown flag --dir"); process.exit(2); }
if (listed(process.env.FAKE_RETRY_MODELS)) {
  // 2.x: opencode retries a failing provider call and reports each try as a retry event.
  emit("step_start", { part: { id: "p0", type: "step-start" } });
  let n = 0;
  const msg = process.env.FAKE_RETRY_MESSAGE ?? "ERR_PROXY_TUNNEL: Proxy refused to open a tunnel: 403 Forbidden";
  setInterval(() => emit("retry", { attempt: ++n, error: { type: "provider.transport", message: msg } }), 200);
} else if (isFree && noTools) {
  limitLog();
  setTimeout(() => {}, 60000);
} else if (listed(process.env.FAKE_GO_ACTIVE_MODELS) && keyed) {
  // A Go key on a free model: OpenCode names the refusal in an error event.
  emit("step_start", { part: { id: "p0", type: "step-start" } });
  emit("error", { error: { type: "provider.go-active", message: "OpenCode Go is active. Switch to an OpenCode Go model to keep going.", status: 429 } });
  setTimeout(() => {}, 60000);
} else if (listed(process.env.FAKE_LIMIT_MODELS) && (!keyed || process.env.FAKE_LIMIT_ALL === "1")) {
  limitLog();
  setTimeout(() => {}, 60000);
} else if (listed(process.env.FAKE_STALL_MODELS)) {
  if (agent === "build") fs.writeFileSync("partial.txt", "half done\n");
  setTimeout(() => {}, 60000);
} else if (listed(process.env.FAKE_WORK_THEN_FAIL_MODELS)) {
  emit("step_start", { part: { id: "p0", type: "step-start" } });
  if (agent === "build") fs.writeFileSync("hello.txt", "partial work\n");
  emit("tool_use", { part: { tool: "write", state: { status: "completed" } } });
  emit("step_finish", { part: { id: "p1", type: "step-finish", reason: "tool-calls", cost: 0.01, tokens: { input: 5000, output: 900, reasoning: 0, cache: { read: 0, write: 0 } } } });
  emit("error", { error: { name: "APIError", data: { message: "503 Service Unavailable: model overloaded" } } });
  process.exit(0);
} else if (listed(process.env.FAKE_FAIL_MODELS)) {
  emit("error", { error: { name: "APIError", data: { message: "503 Service Unavailable: model overloaded" } } });
  process.exit(0);
} else {
if (process.env.FAKE_FAIL === "auth") { emit("error", { error: { name: "APIError", data: { message: "401 Unauthorized: invalid api key" } } }); process.exit(0); }
if (listed(process.env.FAKE_SLOW_MODELS)) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, Number(process.env.FAKE_SLOW_MS ?? 1500));
if (process.env.FAKE_DELAY_MS) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, Number(process.env.FAKE_DELAY_MS));
if (process.env.FAKE_SLEEP) { setTimeout(() => {}, 60000); }
else {
emit("step_start", { part: { id: "p0", type: "step-start" } });
if (process.env.FAKE_LATE_SILENCE_MS) {
  emit("tool_use", { part: { tool: "read", state: { status: "completed" } } });
  emit("step_finish", { part: { id: "p0f", type: "step-finish", reason: "tool-calls", cost: 0, tokens: { input: 1, output: 1, reasoning: 0, cache: { read: 0, write: 0 } } } });
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, Number(process.env.FAKE_LATE_SILENCE_MS));
}
if (process.env.FAKE_MID_DELAY_MS) {
  emit("text", { part: { id: "t0", type: "text", text: "Looking at the repo" } });
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, Number(process.env.FAKE_MID_DELAY_MS));
}
if (agent === "build") {
  emit("tool_use", { part: { tool: "write", state: { status: "completed" } } });
  fs.writeFileSync("hello.txt", `done: ${msg}\n`);
  if (process.env.FAKE_BUILD_OUTPUT) {
    // What a model's own pytest run leaves behind.
    fs.mkdirSync("pkg/__pycache__", { recursive: true });
    fs.writeFileSync("pkg/__pycache__/calc.cpython-312.pyc", "junk");
    fs.mkdirSync(".pytest_cache", { recursive: true });
    fs.writeFileSync(".pytest_cache/README.md", "junk");
  }
  emit("text", { part: { id: "t1", type: "text", text: "Created hello" } });
  emit("text", { part: { id: "t1", type: "text", text: ".txt with the message." } });
} else if (agent === "plan") {
  emit("tool_use", { part: { tool: "read", state: { status: "completed" } } });
  emit("text", { part: { id: "t1", type: "text", text: "Plan: 1) do X 2) do Y" } });
} else {
  emit("text", { part: { id: "t1", type: "text", text: "pong: " } });
  emit("text", { part: { id: "t1", type: "text", text: msg } });
}
emit("step_finish", { part: { id: "p1", type: "step-finish", reason: "stop", cost: 0.00037, tokens: { input: 120, output: 54, reasoning: 0, cache: { read: 10, write: 0 } } } });
}
}
