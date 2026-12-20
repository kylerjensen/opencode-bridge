// Savings tracking: what each delegation cost on OpenCode, what it cost Claude to hand off,
// and a rough estimate of the Claude tokens it saved. Logs numbers only, never prompts or code.
import fs from "node:fs/promises";
import path from "node:path";
import { randomBytes } from "node:crypto";
import { dataDir, type Tokens } from "./opencode.js";

/** One id per server process, which is one Claude Code session. */
export const SESSION = `srv_${Date.now().toString(36)}${randomBytes(3).toString("hex")}`;

/** Rough characters per token for English and code. */
const CHARS_PER_TOKEN = 4;
/** Claude tokens each tool call costs beyond its arguments and result: the call itself and its framing. */
const CALL_OVERHEAD_TOKENS = 150;
/** Cached input is cheap, so it counts for a tenth when estimating the work Claude would have done. */
const CACHE_READ_WEIGHT = 0.1;

export interface RunEvent {
  type: "run";
  ts: string;
  session: string;
  tool: "oc_ask" | "oc_code";
  job_id: string;
  status: string;
  model: string;
  tokens: Tokens;
  cost_usd: number;
  /** Characters Claude wrote in the call's arguments (the brief). */
  brief_chars: number;
  /** Characters of the result Claude read back. */
  result_chars: number;
  /** Characters of the diff Claude is expected to review (oc_code). */
  review_chars: number;
  /**
   * Whether the run produced something Claude can use: an answer, or an edit whose check passed.
   * A run that failed, changed nothing or failed its check saved Claude nothing.
   */
  usable?: boolean;
}

export interface PollEvent {
  type: "poll";
  ts: string;
  session: string;
  job_id: string;
  result_chars: number;
}

type UsageEvent = RunEvent | PollEvent;

export function logPath(): string {
  return process.env.OC_BRIDGE_USAGE_LOG || path.join(dataDir(), "usage.jsonl");
}

const off = () => process.env.OC_BRIDGE_USAGE_LOG === "off";

export async function record(event: Omit<RunEvent, "ts" | "session"> | Omit<PollEvent, "ts" | "session">): Promise<void> {
  if (off()) return;
  const line = JSON.stringify({ ts: new Date().toISOString(), session: SESSION, ...event }) + "\n";
  try {
    await fs.mkdir(path.dirname(logPath()), { recursive: true });
    await fs.appendFile(logPath(), line);
  } catch {
    // Tracking is best effort and must never fail a delegation.
  }
}

/** The OpenCode work, in Claude-equivalent tokens, that Claude would have done itself. */
export function workTokens(t: Tokens): number {
  return t.input + t.output + t.reasoning + Math.round(t.cacheRead * CACHE_READ_WEIGHT);
}

const charsToTokens = (c: number) => Math.round(c / CHARS_PER_TOKEN);

export function overheadTokens(e: UsageEvent): number {
  const chars = e.type === "run" ? e.brief_chars + e.result_chars + e.review_chars : e.result_chars;
  return CALL_OVERHEAD_TOKENS + charsToTokens(chars);
}

const isUsable = (e: Pick<RunEvent, "usable" | "status">) => e.usable ?? e.status === "ok";

/** Estimate for one finished run, as shown with its result. */
export function runSavings(e: Omit<RunEvent, "ts" | "session">) {
  const usable = isUsable(e);
  const work = usable ? workTokens(e.tokens) : 0;
  const overhead = overheadTokens({ ...e, ts: "", session: "" });
  return {
    opencode_cost_usd: e.cost_usd,
    est_claude_tokens_saved: work - overhead,
    ...(usable ? {} : { note: "Nothing usable came back, so this run saved no Claude work and its hand-off cost counts as a loss." }),
  };
}

export interface Stats {
  scope: "session" | "all";
  since?: string;
  delegations: number;
  by_tool: Record<string, number>;
  by_model: Record<string, { calls: number; cost_usd: number }>;
  failed: number;
  /** Runs that produced nothing usable: failed, changed nothing, or failed their check. */
  unusable: number;
  /** OpenCode spend on those runs. */
  wasted_usd: number;
  opencode: { cost_usd: number; tokens: Tokens };
  est_claude_work_tokens: number;
  est_claude_overhead_tokens: number;
  est_claude_tokens_saved: number;
  log: string;
  method: string;
}

export async function stats(scope: "session" | "all", sinceDays?: number): Promise<Stats> {
  let text = "";
  if (!off()) try {
    text = await fs.readFile(logPath(), "utf8");
  } catch {
    // No log yet.
  }
  const cutoff = sinceDays ? Date.now() - sinceDays * 86_400_000 : undefined;
  const events: UsageEvent[] = [];
  for (const line of text.split("\n")) {
    if (!line.trim()) continue;
    try {
      const e = JSON.parse(line) as UsageEvent;
      if (scope === "session" && e.session !== SESSION) continue;
      if (cutoff && Date.parse(e.ts) < cutoff) continue;
      events.push(e);
    } catch {
      // Skip a torn line.
    }
  }
  const tokens: Tokens = { input: 0, output: 0, reasoning: 0, cacheRead: 0, cacheWrite: 0 };
  const by_tool: Record<string, number> = {};
  const by_model: Record<string, { calls: number; cost_usd: number }> = {};
  let cost = 0;
  let work = 0;
  let overhead = 0;
  let runs = 0;
  let failed = 0;
  let unusable = 0;
  let wasted = 0;
  let first: string | undefined;
  for (const e of events) {
    first ??= e.ts;
    overhead += overheadTokens(e);
    if (e.type !== "run") continue;
    runs++;
    if (e.status === "error" || e.status === "timeout") failed++;
    by_tool[e.tool] = (by_tool[e.tool] ?? 0) + 1;
    const m = (by_model[e.model] ??= { calls: 0, cost_usd: 0 });
    m.calls++;
    m.cost_usd = Number((m.cost_usd + e.cost_usd).toFixed(6));
    cost += e.cost_usd;
    if (isUsable(e)) work += workTokens(e.tokens);
    else {
      unusable++;
      wasted += e.cost_usd;
    }
    for (const k of Object.keys(tokens) as (keyof Tokens)[]) tokens[k] += e.tokens[k] ?? 0;
  }
  return {
    scope,
    ...(first ? { since: first } : {}),
    delegations: runs,
    by_tool,
    by_model,
    failed,
    unusable,
    wasted_usd: Number(wasted.toFixed(6)),
    opencode: { cost_usd: Number(cost.toFixed(6)), tokens },
    est_claude_work_tokens: work,
    est_claude_overhead_tokens: overhead,
    est_claude_tokens_saved: work - overhead,
    log: logPath(),
    method:
      "Estimates. Work = OpenCode's input + output + reasoning tokens, plus a tenth of its cached input: roughly what Claude would have spent doing the task itself. " +
      "Only runs that produced something usable (an answer, or an edit whose check passed) count as work; the rest count as overhead only. " +
      "Overhead = Claude's cost of the hand-off: about 150 tokens per tool call, plus the brief, the results and the diff to review at 4 characters per token. " +
      "Saved = work minus overhead. It doesn't count Claude redoing work itself afterward, so treat it as an upper bound.",
  };
}
