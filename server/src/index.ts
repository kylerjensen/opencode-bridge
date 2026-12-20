// MCP server: lets Claude Code hand work to cheaper OpenCode models.
import { McpServer } from "@modelcontextprotocol/server";
import { StdioServerTransport } from "@modelcontextprotocol/server/stdio";
import * as z from "zod";
import { ocAsk, ocCode } from "./tools.js";
import { PolicyError } from "./policy.js";
import { ensureOpencode, OPENCODE_VERSION } from "./opencode.js";

const server = new McpServer({ name: "opencode-bridge", version: "0.1.2" });

const tier = z
  .enum(["flash", "code", "pro"])
  .optional()
  .describe("Model tier: flash (cheapest, bulk reading), code (default for coding), pro (harder reasoning)");

function asResult(output: object) {
  const failed = "status" in output && (output.status === "error" || output.status === "timeout");
  return {
    content: [{ type: "text" as const, text: JSON.stringify(output, null, 2) }],
    structuredContent: output as Record<string, unknown>,
    ...(failed ? { isError: true } : {}),
  };
}

function asError(err: unknown) {
  const message = err instanceof PolicyError ? err.message : `oc tool failed: ${(err as Error)?.message ?? err}`;
  return { content: [{ type: "text" as const, text: message }], isError: true };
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
      model: z.string().optional().describe("Exact provider/model id; overrides tier"),
      files: z.array(z.string()).optional().describe("Paths of files to attach, relative to the working directory"),
      timeout_s: z.number().int().min(10).max(900).optional().describe("Default 180"),
    }),
    annotations: { readOnlyHint: true, openWorldHint: true },
  },
  async (args) => {
    try {
      return asResult(await ocAsk(args));
    } catch (err) {
      return asError(err);
    }
  },
);

server.registerTool(
  "oc_code",
  {
    title: "Delegate a coding task to OpenCode",
    description:
      "Run a coding task with a cheap OpenCode model in a fresh git worktree on a new branch, never in the user's checkout. " +
      "mode 'edit' makes and commits changes and returns the branch, changed files and a diffstat; review with git diff before merging. " +
      "mode 'plan' only investigates and returns a plan. " +
      "Write the task like a ticket: goal, files involved, constraints, how to verify (test command). " +
      "The worktree starts from HEAD, so commit first if the task depends on uncommitted work. " +
      "Refused in a repo whose .opencode-bridge.json sets enabled:false.",
    inputSchema: z.object({
      task: z.string().min(1).describe("Self-contained task description with acceptance criteria"),
      dir: z.string().optional().describe("Directory inside the repo to work in; default the current directory"),
      mode: z.enum(["edit", "plan"]).optional().describe("edit (default) or plan"),
      tier,
      model: z.string().optional().describe("Exact provider/model id; overrides tier"),
      timeout_s: z.number().int().min(30).max(3600).optional().describe("Capped by max_task_minutes (default 15 min)"),
      branch: z.string().optional().describe("Continue on a branch an earlier oc_code call returned"),
      session_id: z.string().optional().describe("Continue the OpenCode session an earlier call returned"),
    }),
    annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: true },
  },
  async (args) => {
    try {
      return asResult(await ocCode(args));
    } catch (err) {
      return asError(err);
    }
  },
);

async function main() {
  await server.connect(new StdioServerTransport());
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
