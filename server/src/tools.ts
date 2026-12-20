// The two delegation tools, independent of MCP so they can be tested directly.
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { randomBytes } from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { ensureOpencode, explainError, prepareConfig, runOpencode, type RunResult, type Tokens } from "./opencode.js";
import { gitRoot, maxTaskMs, checkRepo, resolveModel, PolicyError, type Tier } from "./policy.js";

const execFileP = promisify(execFile);
const MAX_CHARS = () => Number(process.env.OC_MAX_RESULT_CHARS ?? 6000);

function clip(text: string, max = MAX_CHARS()): string {
  return text.length <= max ? text : `${text.slice(0, max)}\n…[clipped ${text.length - max} chars]`;
}

async function git(cwd: string, args: string[]): Promise<string> {
  const { stdout } = await execFileP("git", args, { cwd, maxBuffer: 20 * 1024 * 1024 });
  return stdout;
}

export interface Usage {
  model: string;
  session_id?: string;
  tokens: Tokens;
  cost_usd: number;
}

function usage(model: string, r: RunResult): Usage {
  return { model, session_id: r.sessionID, tokens: r.tokens, cost_usd: Number(r.cost.toFixed(6)) };
}

function failure(r: RunResult): string | undefined {
  if (r.timedOut) return "OpenCode timed out before finishing.";
  if (r.errors.length) return explainError(r.errors.join("; "));
  if (r.exitCode !== 0) return `opencode exited with code ${r.exitCode}. ${r.stderrTail}`.trim();
  return undefined;
}

// ---------------------------------------------------------------- oc_ask

export interface AskInput {
  prompt: string;
  tier?: Tier;
  model?: string;
  files?: string[];
  timeout_s?: number;
}

export interface AskOutput extends Usage {
  status: "ok" | "error";
  answer: string;
  error?: string;
}

export async function ocAsk(input: AskInput, cwd = process.cwd()): Promise<AskOutput> {
  const files = (input.files ?? []).map((f) => path.resolve(cwd, f));
  // Respect a repo's opt-out (or, in strict mode, its missing opt-in) before its files leave the session.
  const roots = new Set<string>();
  for (const f of files) {
    await fs.access(f);
    const root = await gitRoot(path.dirname(f));
    if (root) roots.add(root);
  }
  let repoCfg;
  for (const root of roots) repoCfg = await checkRepo(root);
  const model = resolveModel({ model: input.model, tier: input.tier ?? "flash", repo: repoCfg });

  const bin = await ensureOpencode();
  const { env } = await prepareConfig();
  // Run in an empty directory so no project instructions leak into a plain question.
  const scratch = await fs.mkdtemp(path.join(os.tmpdir(), "oc-ask-"));
  try {
    const args = ["run", "--format", "json", "--agent", "ask", "-m", model, "--title", "oc_ask"];
    for (const f of files) args.push("-f", f);
    const r = await runOpencode({ bin, args, cwd: scratch, env, input: input.prompt, timeoutMs: (input.timeout_s ?? 180) * 1000 });
    const err = failure(r);
    return {
      status: err ? "error" : "ok",
      answer: clip(r.text),
      ...(err ? { error: err } : {}),
      ...usage(model, r),
    };
  } finally {
    await fs.rm(scratch, { recursive: true, force: true });
  }
}

// ---------------------------------------------------------------- oc_code

export interface CodeInput {
  task: string;
  dir?: string;
  mode?: "edit" | "plan";
  tier?: Tier;
  model?: string;
  timeout_s?: number;
  /** Continue on the branch an earlier oc_code call returned. */
  branch?: string;
  session_id?: string;
}

export interface FileChange {
  status: string;
  path: string;
}

export interface CodeOutput extends Usage {
  status: "ok" | "no_changes" | "error" | "timeout";
  mode: "edit" | "plan";
  summary: string;
  branch?: string;
  worktree?: string;
  base?: string;
  files_changed: FileChange[];
  diffstat: string;
  tools_used: Record<string, number>;
  warnings: string[];
  next_steps?: string[];
  error?: string;
}

function stamp(): string {
  const d = new Date();
  const p = (n: number) => String(n).padStart(2, "0");
  return `${d.getUTCFullYear()}${p(d.getUTCMonth() + 1)}${p(d.getUTCDate())}-${p(d.getUTCHours())}${p(d.getUTCMinutes())}${p(d.getUTCSeconds())}`;
}

async function findWorktree(root: string, branch: string): Promise<string | undefined> {
  const out = await git(root, ["worktree", "list", "--porcelain"]);
  let current: string | undefined;
  for (const line of out.split("\n")) {
    if (line.startsWith("worktree ")) current = line.slice(9);
    if (line === `branch refs/heads/${branch}`) return current;
  }
  return undefined;
}

export async function ocCode(input: CodeInput, cwd = process.cwd()): Promise<CodeOutput> {
  const mode = input.mode ?? "edit";
  const dir = path.resolve(cwd, input.dir ?? ".");
  const root = await gitRoot(dir);
  if (!root) throw new PolicyError(`${dir} is not inside a git repository; oc_code works in a git worktree.`);
  const repoCfg = await checkRepo(root);
  const model = resolveModel({ model: input.model, tier: input.tier ?? "code", repo: repoCfg });
  const warnings: string[] = [];

  // Work happens in a separate worktree, so the user's checkout is never touched.
  let worktree: string;
  let branch: string;
  let base: string;
  let created = false;
  if (input.branch) {
    const found = await findWorktree(root, input.branch);
    if (!found) throw new PolicyError(`No worktree found for branch ${input.branch}.`);
    worktree = found;
    branch = input.branch;
    // Review range covers every oc_code commit on the branch, not just this follow-up.
    base = (await git(root, ["merge-base", "HEAD", branch])).trim();
  } else {
    base = (await git(root, ["rev-parse", "HEAD"])).trim();
    if ((await git(root, ["status", "--porcelain"])).trim()) {
      warnings.push("The worktree starts from HEAD, so uncommitted changes in your checkout aren't included.");
    }
    branch = `oc/${stamp()}-${randomBytes(2).toString("hex")}`;
    const parent = path.join(os.tmpdir(), "oc-bridge-worktrees");
    await fs.mkdir(parent, { recursive: true });
    worktree = path.join(parent, `${path.basename(root)}-${branch.slice(3)}`);
    await git(root, ["worktree", "add", "-b", branch, worktree, base]);
    created = true;
  }
  // Keep the same relative directory inside the worktree.
  const workDir = path.join(worktree, path.relative(root, dir));

  const bin = await ensureOpencode();
  const { env } = await prepareConfig();
  const args = ["run", "--format", "json", "--auto", "--agent", mode === "plan" ? "plan" : "build", "-m", model];
  args.push("--title", `oc_code: ${input.task.split("\n")[0].slice(0, 60)}`);
  if (input.session_id) args.push("--session", input.session_id);
  const timeoutMs = Math.min((input.timeout_s ?? Infinity) * 1000, maxTaskMs(repoCfg));
  const r = await runOpencode({ bin, args, cwd: workDir, env, input: input.task, timeoutMs });
  const err = failure(r);

  // Plan mode is read-only: report the plan, then throw the worktree away.
  if (mode === "plan") {
    if (created) {
      await git(root, ["worktree", "remove", "--force", worktree]).catch(() => {});
      await git(root, ["branch", "-D", branch]).catch(() => {});
    }
    return {
      status: r.timedOut ? "timeout" : err ? "error" : "ok",
      mode,
      summary: clip(r.text),
      files_changed: [],
      diffstat: "",
      tools_used: r.tools,
      warnings,
      ...(err ? { error: err } : {}),
      ...usage(model, r),
    };
  }

  // Commit whatever OpenCode changed, even after a failure, so nothing is lost.
  await git(worktree, ["add", "-A"]);
  const dirty = (await git(worktree, ["diff", "--cached", "--name-only"])).trim().length > 0;
  if (dirty) {
    await git(worktree, [
      "-c", "user.name=OpenCode via oc_code",
      "-c", "user.email=oc-bridge@localhost",
      "commit", "--no-verify", "-q", "-m", `oc_code: ${input.task.split("\n")[0].slice(0, 72)}`,
    ]);
  }
  const range = `${base}..${branch}`;
  const nameStatus = (await git(root, ["diff", "--name-status", range])).trim();
  const files_changed = nameStatus
    ? nameStatus.split("\n").map((l) => {
        const [status, ...rest] = l.split("\t");
        return { status, path: rest.join(" -> ") };
      })
    : [];
  const diffstat = clip((await git(root, ["diff", "--stat", range])).trim(), 3000);

  const status: CodeOutput["status"] = r.timedOut ? "timeout" : err ? "error" : files_changed.length ? "ok" : "no_changes";
  return {
    status,
    mode,
    summary: clip(r.finalText || r.text),
    branch,
    worktree,
    base,
    files_changed,
    diffstat,
    tools_used: r.tools,
    warnings,
    next_steps: [
      `Review: git diff ${range}`,
      `Accept: git merge --squash ${branch} (then commit), or git cherry-pick ${range}`,
      `Follow up: call oc_code again with branch "${branch}" and session_id "${r.sessionID ?? ""}"`,
      `Discard: git worktree remove --force ${worktree} && git branch -D ${branch}`,
    ],
    ...(err ? { error: err } : {}),
    ...usage(model, r),
  };
}
