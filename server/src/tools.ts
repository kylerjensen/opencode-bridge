// The two delegation tools, independent of MCP so they can be tested directly.
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { randomBytes } from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { EventCollector, NO_KEY_HELP, effectiveKey, ensureOpencode, explainError, logHints, prepareConfig, runOpencode, type RunResult, type Tokens } from "./opencode.js";
import { gitRoot, maxTaskMs, checkRepo, resolveModels, PolicyError, isFreeModel, type Tier } from "./policy.js";
import { covers, liveCatalog, lookup } from "./catalog.js";
import { RUNG_NAMES, giveUp, orderModels, recordRun, startRung, type Access, type FreeRung } from "./health.js";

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
  if (r.limited) return `OpenCode reported a usage or rate limit: ${r.limited}`;
  if (r.stalled)
    return r.retryError
      ? `The model didn't start answering: opencode kept retrying. ${explainError(r.retryError)}`
      : "The model didn't start answering.";
  if (r.timedOut)
    return r.retryError && !r.text
      ? `OpenCode timed out while retrying. ${explainError(r.retryError)}`
      : "OpenCode timed out before finishing.";
  if (r.errors.length) return explainError(r.errors.join("; "));
  if (r.exitCode !== 0) return `opencode exited with code ${r.exitCode}.`;
  return undefined;
}

// ---------------------------------------------------------------- progress and fallback

export type Effort = "low" | "medium" | "high" | "max";

/** Live state of a running call, for oc_result to report while it waits. */
export interface Progress {
  phase: string;
  model?: string;
  attempt?: number;
  collector?: EventCollector;
  attemptStartedAt?: number;
}

export interface Attempt {
  model: string;
  /** For a free model: whether this try went out without a key or with the user's. */
  access?: "keyless" | "key";
  outcome: "ok" | "error" | "stalled" | "timeout" | "limited" | "skipped";
  seconds: number;
  error?: string;
}

const STALL_MS = () => Number(process.env.OC_STALL_SECONDS ?? 180) * 1000;

/**
 * Checks a model chain against OpenCode's live lists: models OpenCode no longer offers are
 * skipped up front instead of failing one by one. A model the caller named is kept as asked.
 * When every free model in the chain is gone, other free models on the live list are added.
 */
async function liveChain(models: string[], explicit: boolean): Promise<{ models: string[]; skipped: Attempt[] }> {
  const catalog = await liveCatalog();
  if (!catalog) return { models, skipped: [] };
  const kept: string[] = [];
  const skipped: Attempt[] = [];
  models.forEach((m, i) => {
    if ((explicit && i === 0) || !covers(catalog, m) || lookup(catalog, m)) kept.push(m);
    else skipped.push({ model: m, outcome: "skipped", seconds: 0, error: "OpenCode doesn't list this model now" });
  });
  if (isFreeModel(models[0]) && !kept.some(isFreeModel)) {
    const extra = [...catalog.opencode.values()].filter((m) => m.free && m.tools).map((m) => `opencode/${m.id}`);
    kept.unshift(...extra.slice(0, 4));
  }
  return { models: kept.length ? kept : models, skipped };
}

/** Worth trying another model: the model was slow, overloaded or unavailable, not the request or the account. */
export function retryable(r: RunResult): boolean {
  if (r.stalled) return true;
  // Out of time without a single answer is the model's fault too, not the task's.
  if (r.timedOut && r.tokens.output === 0) return true;
  if (r.timedOut) return false;
  const msg = r.errors.join(" ");
  if (/\b(401|403)\b|unauthori[sz]ed|invalid api key|forbidden|quota|insufficient|balance|billing|limit reached|usage limit/i.test(msg)) {
    return false;
  }
  if (r.errors.length) {
    return /\b(429|500|502|503|504|529)\b|rate.?limit|overload|unavailable|capacity|timed? ?out|upstream|no endpoints|not (found|supported)|unknown model|model.*(disabled|deprecated)|connection (reset|refused)|ECONN|socket hang up/i.test(msg);
  }
  return r.exitCode !== 0;
}

/** Runs opencode with each model in turn until one works or the failure isn't the model's fault. */
async function runWithFallback(opts: {
  models: string[];
  args: (model: string) => string[];
  cwd: string;
  input: string;
  budgetMs: number;
  progress?: Progress;
  /** Undo a failed attempt's partial work before the next model starts. */
  beforeRetry?: () => Promise<void>;
  /** Models the live check left out, reported with the tries. */
  skipped?: Attempt[];
  /** How long a model may go without finishing its first step before the next one is tried. */
  stallMs?: number;
  /** The caller named the first model: keep it first however its route has been doing. */
  keepFirst?: boolean;
}): Promise<{ r: RunResult; model: string; attempts: Attempt[] }> {
  const bin = await ensureOpencode();
  const deadline = Date.now() + opts.budgetMs;
  const attempts: Attempt[] = [...(opts.skipped ?? [])];
  const total: Tokens = { input: 0, output: 0, reasoning: 0, cacheRead: 0, cacheWrite: 0 };
  let cost = 0;
  let r: RunResult | undefined;
  let model = opts.models[0];
  let ran = false;
  // Free models: keyless first, then with the key if keyless is refused, then on to the paid models.
  let rung: FreeRung = startRung(Boolean(effectiveKey()));
  // Routes that failed, hit a limit or answered slowly lately go last, and come back after a cooldown.
  const accessFor = (m: string): Access => (isFreeModel(m) && rung < 2 ? RUNG_NAMES[rung] : "key");
  const chain = orderModels(opts.models, accessFor, Boolean(opts.keepFirst));
  for (let i = 0; i < chain.length; i++) {
    const free = isFreeModel(chain[i]);
    if (free && rung === 2) {
      attempts.push({ model: chain[i], outcome: "skipped", seconds: 0, error: `OpenCode's free models refused this session for a usage or rate limit, ${effectiveKey() ? "keyless and with the key" : "keyless, and no key is set to try"}` });
      continue;
    }
    // Paid models can't run without a key, and sending a made-up one only earns a 401, except where a proxy adds the real one.
    if (!free && !effectiveKey()) {
      attempts.push({ model: chain[i], outcome: "skipped", seconds: 0, error: "No OpenCode API key is set" });
      continue;
    }
    model = chain[i];
    const useKey = !free || rung === 1;
    if (ran) await opts.beforeRetry?.();
    ran = true;
    const collector = new EventCollector();
    if (opts.progress) {
      Object.assign(opts.progress, { phase: "running", model, attempt: i + 1, collector, attemptStartedAt: Date.now() });
    }
    const started = Date.now();
    const remaining = Math.max(1000, deadline - started);
    const { env, unset } = await prepareConfig(useKey);
    // Leave the later models room: a silent model gets at most half the remaining time.
    const stallMs = Math.min(opts.stallMs ?? STALL_MS(), Math.max(10_000, remaining / 2));
    r = await runOpencode({
      bin,
      // --standalone: a private opencode server per call, which also puts its logs on stderr.
      // --archived: keep scripted sessions out of the user's own session list.
      args: [...opts.args(model), "--standalone", "--archived", "--print-logs", "--log-level", "info"],
      cwd: opts.cwd,
      env,
      unset,
      input: opts.input,
      timeoutMs: remaining,
      collector,
      stallMs,
      abortOnLog: LIMIT_LOG,
    });
    for (const k of Object.keys(total) as (keyof Tokens)[]) total[k] += r.tokens[k];
    cost += r.cost;
    const err = failure(r);
    // Retry only a model that failed before doing any work. One that already read, wrote or ran
    // things keeps its work: starting over on another model would pay for it all again.
    const didWork = collector.stepsFinished > 0 && Object.keys(collector.tools).length > 0;
    const access: Access = free ? RUNG_NAMES[rung as 0 | 1] : "key";
    if (!err) recordRun(model, access, free, "ok", { firstStepMs: collector.firstStepMs });
    else if (r.limited) recordRun(model, access, free, "limited", { error: err });
    else if (!didWork) recordRun(model, access, free, "failed", { error: err });
    const hints = err && !r.limited ? logHints(r.stderrTail) : "";
    attempts.push({
      model,
      ...(free ? { access } : {}),
      outcome: r.limited ? "limited" : r.stalled ? "stalled" : r.timedOut ? "timeout" : err ? "error" : "ok",
      seconds: Math.round((Date.now() - started) / 1000),
      ...(err ? { error: hints ? `${err} opencode log: ${hints}` : err } : {}),
    });
    if (!err) break;
    if (didWork || Date.now() >= deadline - 5000) break;
    if (r.limited) {
      // A paid plan's limit covers every model on it, so another paid model won't help.
      if (!free) break;
      // A refused free try moves down the ladder, and the same model gets its next try there.
      rung = giveUp(rung, Boolean(effectiveKey()));
      if (rung < 2) chain.splice(i, 0, chain[i]);
      continue;
    }
    if (!retryable(r)) break;
  }
  // Every model was a paid one and there was no key to run it with.
  if (!r) throw new PolicyError(NO_KEY_HELP);
  return { r: { ...r, tokens: total, cost }, model, attempts };
}

/** A log line saying opencode hit a usage or rate limit, which it otherwise retries silently. */
const LIMIT_LOG = /(?=.*(level=(ERROR|WARN)|retry|status[=: ]*429))(?=.*(free[^\n]{0,40}limit|usage limit|rate.?limit|too many requests|\b429\b|quota))/i;

/** opencode 2.x takes the reasoning effort as a model variant: provider/model#variant. */
export function withEffort(model: string, effort?: Effort): string {
  return effort && effort !== "medium" ? `${model}#${effort}` : model;
}

// ---------------------------------------------------------------- oc_ask

export interface AskInput {
  prompt: string;
  tier?: Tier;
  model?: string;
  files?: string[];
  timeout_s?: number;
  effort?: Effort;
  fallback?: boolean;
}

export interface AskOutput extends Usage {
  status: "ok" | "error";
  answer: string;
  attempts: Attempt[];
  error?: string;
}

export async function ocAsk(input: AskInput, cwd = process.cwd(), progress?: Progress): Promise<AskOutput> {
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
  const chain = await liveChain(
    resolveModels({ model: input.model, tier: input.tier ?? "flash", repo: repoCfg, fallback: input.fallback }),
    Boolean(input.model),
  );
  const models = chain.models;

  // Run in an empty directory so no project instructions leak into a plain question.
  const scratch = await fs.mkdtemp(path.join(os.tmpdir(), "oc-ask-"));
  try {
    const { r, model, attempts } = await runWithFallback({
      models,
      args: (m) => {
        const args = ["run", "--format", "json", "--agent", "ask", "-m", withEffort(m, input.effort), "--title", "oc_ask"];
        for (const f of files) args.push("-f", f);
        return args;
      },
      cwd: scratch,
      input: input.prompt,
      budgetMs: (input.timeout_s ?? 300) * 1000,
      // A plain question should start answering within a minute.
      stallMs: Number(process.env.OC_ASK_STALL_SECONDS ?? 60) * 1000,
      progress,
      skipped: chain.skipped,
      keepFirst: Boolean(input.model),
    });
    const err = failure(r);
    return {
      status: err ? "error" : "ok",
      answer: clip(r.text),
      attempts,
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
  effort?: Effort;
  fallback?: boolean;
  /** Command the bridge runs after the edit, such as the test suite, to report pass or fail. */
  verify?: string;
  verify_timeout_s?: number;
}

export interface VerifyResult {
  command: string;
  passed: boolean;
  exit_code: number | null;
  seconds: number;
  output_tail: string;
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
  attempts?: Attempt[];
  verify?: VerifyResult;
  /** Size of the change for review, used by savings tracking. */
  diff_chars?: number;
  /** Patch file to apply, when oc_code worked on a copy of a plain folder. */
  patch?: string;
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

const SNAPSHOT_SKIP = new Set([
  ".git", "node_modules", ".cache", ".npm", ".pnpm-store", ".yarn", ".venv", "venv", "__pycache__",
  ".next", ".nuxt", "dist", "build", "target", ".gradle", ".terraform", ".tox", ".mypy_cache", ".pytest_cache",
]);
const SNAPSHOT_MAX_FILES = () => Number(process.env.OC_SNAPSHOT_MAX_FILES ?? 5000);
const SNAPSHOT_MAX_BYTES = () => Number(process.env.OC_SNAPSHOT_MAX_MB ?? 200) * 1024 * 1024;
const SNAPSHOT_PREFIX = "snapshot/";

/** Git repos directly under dir, for sessions that start one level above their checkout. */
async function childRepos(dir: string): Promise<string[]> {
  const entries = await fs.readdir(dir, { withFileTypes: true }).catch(() => []);
  const found: string[] = [];
  for (const e of entries) {
    if (!e.isDirectory() || e.name.startsWith(".")) continue;
    const child = path.join(dir, e.name);
    if (await fs.stat(path.join(child, ".git")).then(() => true, () => false)) found.push(child);
  }
  return found.sort();
}

/** Copy a plain folder into a throwaway git repo, so OpenCode never edits the original. */
async function makeSnapshot(dir: string): Promise<{ snap: string; base: string; skipped: string[] }> {
  let files = 0;
  let bytes = 0;
  const skipped = new Set<string>();
  const walk = async (d: string): Promise<void> => {
    for (const e of await fs.readdir(d, { withFileTypes: true })) {
      if (e.isDirectory()) {
        if (SNAPSHOT_SKIP.has(e.name)) { skipped.add(e.name); continue; }
        await walk(path.join(d, e.name));
      } else if (e.isFile()) {
        files++;
        bytes += (await fs.stat(path.join(d, e.name))).size;
        if (files > SNAPSHOT_MAX_FILES() || bytes > SNAPSHOT_MAX_BYTES()) {
          throw new PolicyError(
            `${dir} is too big to copy for oc_code (over ${SNAPSHOT_MAX_FILES()} files or ${SNAPSHOT_MAX_BYTES() / 1024 / 1024} MB). Pass dir for the project folder.`,
          );
        }
      }
    }
  };
  await walk(dir);
  const parent = path.join(os.tmpdir(), "oc-bridge-snapshots");
  await fs.mkdir(parent, { recursive: true });
  const snap = path.join(parent, `${path.basename(dir) || "root"}-${stamp()}-${randomBytes(2).toString("hex")}`);
  await fs.cp(dir, snap, {
    recursive: true,
    verbatimSymlinks: true,
    filter: (src) => !SNAPSHOT_SKIP.has(path.basename(src)) || src === dir,
  });
  await git(snap, ["init", "-q"]);
  await git(snap, ["add", "-A"]);
  await git(snap, [...COMMITTER, "commit", "--allow-empty", "--no-verify", "-q", "-m", "oc_code snapshot"]);
  await fs.writeFile(path.join(snap, ".git", "oc-bridge-source"), dir);
  return { snap, base: (await git(snap, ["rev-parse", "HEAD"])).trim(), skipped: [...skipped] };
}

const COMMITTER = ["-c", "user.name=OpenCode via oc_code", "-c", "user.email=oc-bridge@localhost"];

/**
 * Files a model's own test or build run leaves behind, which no task asks to commit. They stay
 * out of oc_code's commits even in a repo with no .gitignore for them.
 */
export const BUILD_OUTPUT = [
  "**/__pycache__/**", "**/*.pyc", "**/*.pyo", "**/.pytest_cache/**", "**/.mypy_cache/**",
  "**/.ruff_cache/**", "**/.tox/**", "**/*.egg-info/**", "**/.coverage", "**/htmlcov/**",
  "**/node_modules/**", "**/.DS_Store", "**/.gradle/**", "**/.next/**", "**/target/debug/**",
];
const glob = (p: string) => `:(glob)${p}`;

/** Stages everything but build output; returns the new build-output files it left out. */
async function stageWork(dir: string): Promise<string[]> {
  await git(dir, ["add", "-A", "--", ".", ...BUILD_OUTPUT.map((p) => `:(exclude,glob)${p}`)]);
  const left = (await git(dir, ["ls-files", "-o", "--exclude-standard", "--", ...BUILD_OUTPUT.map(glob)])).trim();
  return left ? left.split("\n") : [];
}

/** Told to every oc_code run: cheap models like to tidy up things nobody asked about. */
const SCOPE_RULE =
  "Change only what this task asks for. Don't add, fix or refactor anything else, even if it looks wrong or missing: " +
  "mention it in your final summary instead. Don't commit or leave behind build output such as __pycache__ or test caches.";

export async function ocCode(input: CodeInput, cwd = process.cwd(), progress?: Progress): Promise<CodeOutput> {
  const mode = input.mode ?? "edit";
  const warnings: string[] = [];
  let dir = path.resolve(cwd, input.dir ?? ".");
  let root = await gitRoot(dir);

  // A follow-up on a snapshot goes back to that snapshot, wherever the server started.
  const snapshotFollowUp = input.branch?.startsWith(SNAPSHOT_PREFIX);
  if (!root && !input.dir && !snapshotFollowUp) {
    const repos = await childRepos(dir);
    if (repos.length === 1) {
      dir = root = repos[0];
      warnings.push(`${cwd} isn't a git repo, so oc_code used the one repo inside it, ${root}.`);
    } else if (repos.length > 1) {
      throw new PolicyError(`${dir} isn't a git repo but holds several (${repos.map((r) => path.basename(r)).join(", ")}). Pass dir to pick one.`);
    }
  }

  // Where OpenCode works: a git worktree for a repo, or a snapshot copy for a plain folder.
  let workRoot: string; // the worktree or snapshot root
  let branch: string;
  let base: string;
  let created = false;
  let snapshotOf: string | undefined;

  if (snapshotFollowUp) {
    workRoot = path.join(os.tmpdir(), "oc-bridge-snapshots", input.branch!.slice(SNAPSHOT_PREFIX.length));
    const source = await fs.readFile(path.join(workRoot, ".git", "oc-bridge-source"), "utf8").catch(() => undefined);
    if (!source) throw new PolicyError(`No snapshot found for ${input.branch}.`);
    snapshotOf = source;
    dir = source;
    branch = input.branch!;
    base = (await git(workRoot, ["rev-list", "--max-parents=0", "HEAD"])).trim().split("\n")[0];
  } else if (!root) {
    if (dir === path.parse(dir).root || dir === os.homedir()) {
      throw new PolicyError(`${dir} isn't a project folder or a git repo. Pass dir for the folder to work in.`);
    }
    snapshotOf = dir;
    const s = await makeSnapshot(dir);
    workRoot = s.snap;
    base = s.base;
    branch = SNAPSHOT_PREFIX + path.basename(s.snap);
    created = true;
    warnings.push(`${dir} isn't a git repo, so OpenCode worked on a copy. Your files are unchanged until you apply the patch.`);
    if (s.skipped.length) warnings.push(`The copy left out ${s.skipped.join(", ")}.`);
  } else if (input.branch) {
    const found = await findWorktree(root, input.branch);
    if (!found) throw new PolicyError(`No worktree found for branch ${input.branch}.`);
    workRoot = found;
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
    workRoot = path.join(parent, `${path.basename(root)}-${branch.slice(3)}`);
    await git(root, ["worktree", "add", "-b", branch, workRoot, base]);
    created = true;
  }

  const repoCfg = await checkRepo(snapshotOf ?? root!);
  const chain = await liveChain(
    resolveModels({ model: input.model, tier: input.tier ?? "code", repo: repoCfg, fallback: input.fallback }),
    Boolean(input.model),
  );
  const models = chain.models;
  const startHead = (await git(workRoot, ["rev-parse", "HEAD"])).trim();
  // Keep the same relative directory inside the worktree.
  const workDir = snapshotOf ? workRoot : path.join(workRoot, path.relative(root!, dir));

  const discard = async () => {
    if (!created) return;
    if (snapshotOf) {
      await fs.rm(workRoot, { recursive: true, force: true });
    } else {
      await git(root!, ["worktree", "remove", "--force", workRoot]).catch(() => {});
      await git(root!, ["branch", "-D", branch]).catch(() => {});
    }
  };

  let r: RunResult;
  let model: string;
  let attempts: Attempt[];
  const task =
    (input.verify ? `${input.task}\n\nWhen you're done, this command must pass: ${input.verify}` : input.task) +
    `\n\n${SCOPE_RULE}`;
  try {
    ({ r, model, attempts } = await runWithFallback({
      models,
      args: (m) => {
        const args = ["run", "--format", "json", "--auto", "--agent", mode === "plan" ? "plan" : "build", "-m", withEffort(m, input.effort)];
        args.push("--title", `oc_code: ${input.task.split("\n")[0].slice(0, 60)}`);
        if (input.session_id) args.push("--session", input.session_id);
        return args;
      },
      cwd: workDir,
      input: task,
      budgetMs: Math.min((input.timeout_s ?? Infinity) * 1000, maxTaskMs(repoCfg)),
      progress,
      skipped: chain.skipped,
      keepFirst: Boolean(input.model),
      // A model that failed before doing work may still have left a stray file: start the next one clean.
      beforeRetry: async () => {
        await git(workRoot, ["reset", "-q", "--hard", startHead]);
        await git(workRoot, ["clean", "-fdq"]);
      },
    }));
  } catch (e) {
    await discard();
    throw e;
  }
  const err = failure(r);

  // Plan mode is read-only: report the plan, then throw the worktree away.
  if (mode === "plan") {
    await discard();
    return {
      status: r.timedOut ? "timeout" : err ? "error" : "ok",
      mode,
      summary: clip(r.text),
      files_changed: [],
      diffstat: "",
      tools_used: r.tools,
      attempts,
      warnings,
      ...(err ? { error: err } : {}),
      ...usage(model, r),
    };
  }

  // Commit whatever OpenCode changed, even after a failure, so nothing is lost.
  if (progress) progress.phase = "committing";
  const leftOut = await stageWork(workRoot);
  if (leftOut.length) {
    const shown = leftOut.slice(0, 3).join(", ") + (leftOut.length > 3 ? ` and ${leftOut.length - 3} more` : "");
    warnings.push(`Left ${leftOut.length} build-output file(s) out of the commit: ${shown}.`);
  }
  const dirty = (await git(workRoot, ["diff", "--cached", "--name-only"])).trim().length > 0;
  if (dirty) {
    await git(workRoot, [...COMMITTER, "commit", "--no-verify", "-q", "-m", `oc_code: ${input.task.split("\n")[0].slice(0, 72)}`]);
  }
  const range = `${base}..HEAD`;
  const nameStatus = (await git(workRoot, ["diff", "--name-status", range])).trim();
  const files_changed = nameStatus
    ? nameStatus.split("\n").map((l) => {
        const [status, ...rest] = l.split("\t");
        return { status, path: rest.join(" -> ") };
      })
    : [];
  const diffstat = clip((await git(workRoot, ["diff", "--stat", range])).trim(), 3000);
  const diff_chars = files_changed.length ? (await git(workRoot, ["diff", range])).length : 0;
  const status: CodeOutput["status"] = r.timedOut ? "timeout" : err ? "error" : files_changed.length ? "ok" : "no_changes";

  // Run the check here, so Claude gets pass or fail instead of reading the whole change to judge it.
  let verify: VerifyResult | undefined;
  if (input.verify && files_changed.length) {
    if (progress) progress.phase = "verifying";
    verify = await runVerify(input.verify, workDir, Math.min((input.verify_timeout_s ?? 300) * 1000, maxTaskMs(repoCfg)));
  }

  let next_steps: string[];
  let patch: string | undefined;
  if (snapshotOf) {
    patch = `${workRoot}.patch`;
    await fs.writeFile(patch, await git(workRoot, ["diff", "--binary", range]));
    next_steps = [
      `Review: git -C ${workRoot} diff ${range}  (or read ${patch})`,
      `Accept: cd ${snapshotOf} && git apply ${patch}`,
      `Follow up: call oc_code again with branch "${branch}" and session_id "${r.sessionID ?? ""}"`,
      `Discard: rm -rf ${workRoot} ${patch}`,
    ];
  } else {
    const fullRange = `${base}..${branch}`;
    next_steps = [
      `Review: git diff ${fullRange}`,
      `Accept: git merge --squash ${branch} (then commit), or git cherry-pick ${fullRange}`,
      `Follow up: call oc_code again with branch "${branch}" and session_id "${r.sessionID ?? ""}"`,
      `Discard: git worktree remove --force ${workRoot} && git branch -D ${branch}`,
    ];
  }

  return {
    status,
    mode,
    summary: clip(r.finalText || r.text),
    branch,
    worktree: workRoot,
    base,
    ...(patch ? { patch } : {}),
    files_changed,
    diffstat,
    diff_chars,
    tools_used: r.tools,
    attempts,
    ...(verify ? { verify } : {}),
    warnings,
    next_steps,
    ...(err ? { error: err } : {}),
    ...usage(model, r),
  };
}

async function runVerify(command: string, cwd: string, timeoutMs: number): Promise<VerifyResult> {
  const started = Date.now();
  const tail = (t: string) => t.slice(-1500);
  try {
    const { stdout, stderr } = await execFileP("bash", ["-c", command], { cwd, timeout: timeoutMs, maxBuffer: 20 * 1024 * 1024 });
    return { command, passed: true, exit_code: 0, seconds: Math.round((Date.now() - started) / 1000), output_tail: tail(`${stdout}${stderr}`.trim()) };
  } catch (e) {
    const err = e as { code?: number | string; stdout?: string; stderr?: string; killed?: boolean };
    const out = `${err.stdout ?? ""}${err.stderr ?? ""}`.trim();
    return {
      command,
      passed: false,
      exit_code: typeof err.code === "number" ? err.code : null,
      seconds: Math.round((Date.now() - started) / 1000),
      output_tail: tail(err.killed ? `${out}\n[stopped after ${Math.round(timeoutMs / 1000)}s]` : out),
    };
  }
}
