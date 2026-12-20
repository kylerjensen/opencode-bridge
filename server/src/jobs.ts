// Long OpenCode runs outlive a client's tool-call timeout (Claude Code cloud sessions cut calls at
// about 60s), so each call runs as a job: the tool waits a while, then hands back a job id to poll.
import { randomBytes } from "node:crypto";
import type { Progress } from "./tools.js";

export interface Job {
  id: string;
  kind: string;
  startedAt: number;
  done: boolean;
  result?: object;
  error?: unknown;
  promise: Promise<void>;
  progress: Progress;
}

const jobs = new Map<string, Job>();
const KEEP_MS = 60 * 60 * 1000;

/** Seconds a call waits for its job before returning "running"; stays under the client's limit. */
export function waitSeconds(requested?: number): number {
  const fallback = Number(process.env.OC_BRIDGE_WAIT_S ?? 45);
  return Math.max(0, Math.min(requested ?? fallback, 300));
}

export function startJob(kind: string, run: (progress: Progress) => Promise<object>): Job {
  const job: Job = {
    id: `job_${randomBytes(6).toString("hex")}`,
    kind,
    startedAt: Date.now(),
    done: false,
    promise: Promise.resolve(),
    progress: { phase: "starting" },
  };
  job.promise = run(job.progress).then(
    (r) => { job.result = r; },
    (e) => { job.error = e; },
  ).finally(() => {
    job.done = true;
    setTimeout(() => jobs.delete(job.id), KEEP_MS).unref();
  });
  jobs.set(job.id, job);
  return job;
}

export function getJob(id: string): Job | undefined {
  return jobs.get(id);
}

/** Wait up to `seconds` for the job; true once it has finished. */
export async function waitFor(job: Job, seconds: number): Promise<boolean> {
  if (job.done) return true;
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<void>((res) => { timer = setTimeout(res, seconds * 1000); });
  await Promise.race([job.promise, timeout]);
  clearTimeout(timer);
  return job.done;
}

/** What a running job has done so far: phase, model, steps, tools, tokens and its latest message. */
export function progressReport(job: Job) {
  const p = job.progress;
  const c = p.collector;
  const last = c?.texts.at(-1)?.trim();
  return {
    phase: p.phase,
    ...(p.model ? { model: p.model, attempt: p.attempt } : {}),
    ...(c
      ? {
          steps: c.steps,
          tool_calls: Object.values(c.tools).reduce((a, b) => a + b, 0),
          ...(c.lastTool ? { last_tool: c.lastTool } : {}),
          tokens_so_far: c.tokens.input + c.tokens.output + c.tokens.reasoning,
          cost_usd_so_far: Number(c.cost.toFixed(6)),
          ...(last ? { latest_message: last.length > 300 ? `…${last.slice(-300)}` : last } : {}),
        }
      : {}),
  };
}

export function runningResult(job: Job) {
  const elapsed = Math.round((Date.now() - job.startedAt) / 1000);
  return {
    status: "running",
    job_id: job.id,
    kind: job.kind,
    elapsed_s: elapsed,
    progress: progressReport(job),
    next_steps: [`Still working after ${elapsed}s. Call oc_result with job_id "${job.id}" to wait, or with wait_s 0 to check progress.`],
  };
}
