#!/usr/bin/env node
// PostToolUse hook: once Claude has read a lot in a session by itself, add a short hint that
// bulk reading can go to OpenCode. Hints are rare (a few per session) because each costs tokens.
// No dependencies; keeps only counters, never file contents.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const READS_PER_HINT = Number(process.env.OC_HINT_READS ?? 8);
const KB_PER_HINT = Number(process.env.OC_HINT_KB ?? 150);
const BIG_FILE_KB = Number(process.env.OC_HINT_BIG_FILE_KB ?? 60);
const MAX_HINTS = Number(process.env.OC_HINT_MAX ?? 3);

function main() {
  const option = String(process.env.CLAUDE_PLUGIN_OPTION_DELEGATION_HINTS ?? "true").toLowerCase();
  if (option === "false" || option === "0") return;
  let input;
  try {
    input = JSON.parse(fs.readFileSync(0, "utf8"));
  } catch {
    return;
  }
  const session = String(input.session_id ?? "unknown").replace(/[^A-Za-z0-9_-]/g, "");
  const dir = path.join(process.env.CLAUDE_PLUGIN_DATA || path.join(os.tmpdir(), "opencode-bridge"), "hints");
  const file = path.join(dir, `${session}.json`);
  let state = { reads: 0, bytes: 0, readsAtHint: 0, bytesAtHint: 0, hints: 0, bigFileHinted: false };
  try {
    state = { ...state, ...JSON.parse(fs.readFileSync(file, "utf8")) };
  } catch {
    // First call this session.
  }
  if (state.hints >= MAX_HINTS) return;

  const size = JSON.stringify(input.tool_response ?? "").length;
  state.reads += 1;
  state.bytes += size;

  let hint;
  if (!state.bigFileHinted && input.tool_name === "Read" && size > BIG_FILE_KB * 1024) {
    state.bigFileHinted = true;
    hint = `That file was about ${Math.round(size / 1024)} KB. OpenCode Bridge's oc_ask with files can read and summarize large files on a cheaper or free model, returning only the summary.`;
  } else if (state.reads - state.readsAtHint >= READS_PER_HINT || state.bytes - state.bytesAtHint >= KB_PER_HINT * 1024) {
    hint =
      `Claude has read ${state.reads} files or searches this session (about ${Math.round(state.bytes / 1024)} KB). ` +
      `If more bulk reading is ahead, OpenCode Bridge's oc_ask with files, or oc_code in plan mode, can do it on a cheaper or free model (see the delegate-to-opencode skill).`;
  }
  if (hint) {
    state.hints += 1;
    state.readsAtHint = state.reads;
    state.bytesAtHint = state.bytes;
  }
  try {
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(file, JSON.stringify(state));
  } catch {
    // Best effort.
  }
  if (hint) {
    process.stdout.write(JSON.stringify({ hookSpecificOutput: { hookEventName: "PostToolUse", additionalContext: hint } }));
  }
}

try {
  main();
} catch {
  // A hint must never break a tool call.
}
