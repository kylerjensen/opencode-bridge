// MCP server: lets Claude Code hand work to cheaper OpenCode models.
import { McpServer } from "@modelcontextprotocol/server";
import { StdioServerTransport } from "@modelcontextprotocol/server/stdio";
import * as z from "zod";
import { ocAsk, ocCode, type Progress } from "./tools.js";
import { PolicyError } from "./policy.js";
import { apiKey, ensureOpencode, proxyKeyLikely, OPENCODE_VERSION } from "./opencode.js";
import { record, runSavings, stats } from "./usage.js";
import { routeHealth } from "./health.js";
import { getJob, runningResult, startJob, waitFor, waitSeconds, type Job } from "./jobs.js";

const server = new McpServer({ name: "opencode-bridge", version: "0.3.3" });

const tier = z
  .enum(["free", "flash", "code", "pro"])
  .optional()
  .describe(
    "Model tier: free (no cost at all, the first choice once the user agrees), flash (cheapest paid, bulk reading), code (default for coding), pro (harder reasoning). " +
      "WARNING for free: free models may keep or train on prompts, files and code. Before the first free call in a session, tell the user that and ask if it's okay. " +
      "Once they agree, prefer free for every task it can handle; it falls back to other free models, then to flash. " +
      "Never pick free for an employer's or client's code unless the user says so.",
  );

const effort = z
  .enum(["low", "medium", "high", "max"])
  .optional()
  .describe("Reasoning effort; default the model's own. Lower is faster and cheaper");

const fallback = z
  .boolean()
  .optional()
  .describe("Retry with the tier's next model if one is slow or unavailable (default true)");

function asResult(output: object) {
  const failed = "status" in output && (output.status === "error" || output.status === "timeout");
  return {
    // Compact JSON: every character here is Claude input.
    content: [{ type: "text" as const, text: JSON.stringify(output) }],
    structuredContent: output as Record<string, unknown>,
    ...(failed ? { isError: true } : {}),
  };
}

function asError(err: unknown) {
  const message = err instanceof PolicyError ? err.message : `oc tool failed: ${(err as Error)?.message ?? err}`;
  return { content: [{ type: "text" as const, text: message }], isError: true };
}

const wait_s = z
  .number()
  .int()
  .min(0)
  .max(300)
  .optional()
  .describe("Seconds to wait before returning status 'running' with a job_id (default 45, under the client's tool timeout)");

/** Run a tool call as a job and wait for it a while, so slow runs never hit the client's timeout. */
async function respond(kind: "oc_ask" | "oc_code", args: object, run: (progress: Progress) => Promise<object>, wait?: number) {
  const brief_chars = JSON.stringify(args).length;
  const job: Job = startJob(kind, async (progress) => {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const out = (await run(progress)) as any;
    const event = {
      type: "run" as const,
      tool: kind,
      job_id: job.id,
      status: String(out.status),
      model: String(out.model),
      tokens: out.tokens,
      cost_usd: Number(out.cost_usd ?? 0),
      brief_chars,
      result_chars: JSON.stringify(out).length,
      review_chars: Number(out.diff_chars ?? 0),
      usable:
        out.status === "ok" &&
        (kind === "oc_ask" || out.mode === "plan" || ((out.files_changed?.length ?? 0) > 0 && out.verify?.passed !== false)),
    };
    await record(event);
    return { ...out, savings: runSavings(event) };
  });
  return (await waitFor(job, waitSeconds(wait))) ? finished(job) : asResult(runningResult(job));
}

function finished(job: Job) {
  return job.error !== undefined ? asError(job.error) : asResult({ ...job.result, job_id: job.id });
}

server.registerTool(
  "oc_ask",
  {
    title: "Ask an OpenCode model",
    description:
      "Send a self-contained question to a cheap OpenCode model with no tools and get its answer back. " +
      "Use for summarizing or comparing attached files, classifying items, drafting text, or a quick second opinion. " +
      "The model sees only the prompt and attached files, so include all context it needs. " +
      "Files from a repo whose .opencode-bridge.json sets enabled:false are refused.",
    inputSchema: z.object({
      prompt: z.string().min(1).describe("The full question or instruction, self-contained"),
      tier,
      model: z.string().optional().describe("Exact provider/model id; overrides tier. Free models (opencode/*, *-free) carry the same warning as the free tier"),
      files: z.array(z.string()).optional().describe("Paths of files to attach, relative to the working directory"),
      timeout_s: z.number().int().min(10).max(900).optional().describe("Default 300, shared by fallback tries"),
      effort,
      fallback,
      wait_s,
    }),
    annotations: { readOnlyHint: true, openWorldHint: true },
  },
  async ({ wait_s, ...args }) => respond("oc_ask", args, (p) => ocAsk(args, undefined, p), wait_s),
);

server.registerTool(
  "oc_code",
  {
    title: "Delegate a coding task to OpenCode",
    description:
      "Run a coding task with a cheap OpenCode model in a fresh git worktree on a new branch, never in the user's checkout. " +
      "Pass dir as an absolute path to the repo you are working in, since this server's working directory may differ from yours. " +
      "In a folder that isn't a git repo it works on a copy and returns a patch to apply. " +
      "Runs often take minutes: a call returns status 'running' with a job_id after wait_s, and oc_result waits for the rest. " +
      "mode 'edit' makes and commits changes and returns the branch, changed files and a diffstat; review with git diff before merging. " +
      "mode 'plan' only investigates and returns a plan. " +
      "Write the task like a ticket: goal, files involved, constraints. Pass the test command as verify: the bridge runs it and reports pass or fail, so you needn't read the whole diff. " +
      "If a model is slow or unavailable it retries with the tier's next model. " +
      "The worktree starts from HEAD, so commit first if the task depends on uncommitted work. " +
      "Refused in a repo whose .opencode-bridge.json sets enabled:false.",
    inputSchema: z.object({
      task: z.string().min(1).describe("Self-contained task description with acceptance criteria"),
      dir: z.string().optional().describe("Absolute path of the repo or folder to work in (recommended); default this server's working directory, or the one repo inside it"),
      mode: z.enum(["edit", "plan"]).optional().describe("edit (default) or plan"),
      tier,
      model: z.string().optional().describe("Exact provider/model id; overrides tier. Free models (opencode/*, *-free) carry the same warning as the free tier"),
      timeout_s: z.number().int().min(30).max(3600).optional().describe("Capped by max_task_minutes (default 15 min)"),
      branch: z.string().optional().describe("Continue on a branch an earlier oc_code call returned"),
      session_id: z.string().optional().describe("Continue the OpenCode session an earlier call returned"),
      verify: z.string().optional().describe("Shell command to run after the edit, such as the tests; the result reports pass or fail and the output's tail"),
      verify_timeout_s: z.number().int().min(10).max(3600).optional().describe("Default 300"),
      effort,
      fallback,
      wait_s,
    }),
    annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: true },
  },
  async ({ wait_s, ...args }) => respond("oc_code", args, (p) => ocCode(args, undefined, p), wait_s),
);

server.registerTool(
  "oc_result",
  {
    title: "Wait for a running OpenCode job",
    description:
      "Wait for an oc_code or oc_ask call that returned status 'running', and get its result. " +
      "Returns status 'running' with its progress if it is still going after wait_s; call again with the same job_id. " +
      "Pass wait_s 0 to check progress without waiting.",
    inputSchema: z.object({
      job_id: z.string().min(1).describe("The job_id a running oc_code or oc_ask call returned"),
      wait_s,
    }),
    annotations: { readOnlyHint: true, openWorldHint: false },
  },
  async ({ job_id, wait_s }) => {
    const job = getJob(job_id);
    if (!job) {
      return asError(new PolicyError(
        `No job ${job_id}. It finished over an hour ago or the server restarted; an oc_code run's work is still on its branch or snapshot.`,
      ));
    }
    const out = (await waitFor(job, waitSeconds(wait_s))) ? finished(job) : asResult(runningResult(job));
    await record({ type: "poll", job_id, result_chars: out.content[0].text.length });
    return out;
  },
);

server.registerTool(
  "oc_stats",
  {
    title: "Show OpenCode Bridge savings",
    description:
      "Totals for delegations so far: what they cost on OpenCode, and an estimate of the Claude tokens they saved after the cost of handing off. " +
      "Also shows which model and key routes have been working and how fast, and which are cooling down after failures. " +
      "scope 'session' covers this Claude Code session, 'all' everything in this machine's log.",
    inputSchema: z.object({
      scope: z.enum(["session", "all"]).optional().describe("Default 'session'"),
      since_days: z.number().positive().optional().describe("Only count the last this many days"),
    }),
    annotations: { readOnlyHint: true, openWorldHint: false },
  },
  async ({ scope, since_days }) => asResult({ ...(await stats(scope ?? "session", since_days)), ...routeHealth() }),
);

async function main() {
  await server.connect(new StdioServerTransport());
  if (!apiKey()) {
    console.error(
      proxyKeyLikely()
        ? "[opencode-bridge] no OpenCode API key set: relying on a network secret for opencode.ai, which the session's proxy adds to requests. Without one only the free tier will work."
        : "[opencode-bridge] no OpenCode API key set: only the free tier will work. Set the plugin's API key option or OPENCODE_API_KEY.",
    );
  }
  // Warm up: find or install opencode in the background so the first call is fast.
  ensureOpencode((m) => console.error(`[opencode-bridge] ${m}`)).then(
    (bin) => console.error(`[opencode-bridge] using ${bin} (pinned install version ${OPENCODE_VERSION})`),
    (err) => console.error(`[opencode-bridge] opencode not ready yet: ${err?.message ?? err}`),
  );
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
