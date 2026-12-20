// Long OpenCode runs outlive a client's tool-call timeout (Claude Code cloud sessions cut calls at
// about 60s), so each call runs as a job: the tool waits a while, then hands back a job id to poll.
import { randomBytes } from "node:crypto";

export interface Job {
  id: string;
  kind: string;
  startedAt: number;
  done: boolean;
  result?: object;
  error?: unknown;
  promise: Promise<void>;
}

const jobs = new Map<string, Job>();
const KEEP_MS = 60 * 60 * 1000;

/** Seconds a call waits for its job before returning "running"; stays under the client's limit. */
export function waitSeconds(requested?: number): number {
  const fallback = Number(process.env.OC_BRIDGE_WAIT_S ?? 45);
  return Math.max(0, Math.min(requested ?? fallback, 300));
}

export function startJob(kind: string, run: () => Promise<object>): Job {
  const job: Job = { id: `job_${randomBytes(6).toString("hex")}`, kind, startedAt: Date.now(), done: false, promise: Promise.resolve() };
  job.promise = run().then(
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

export function runningResult(job: Job) {
  const elapsed = Math.round((Date.now() - job.startedAt) / 1000);
  return {
    status: "running",
    job_id: job.id,
    kind: job.kind,
    elapsed_s: elapsed,
    next_steps: [`Still working after ${elapsed}s. Call oc_result with job_id "${job.id}" to wait for the result.`],
  };
}
