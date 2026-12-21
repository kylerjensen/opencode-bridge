// Locating, installing and running the opencode CLI, and parsing its JSON events.
import { spawn, execFile } from "node:child_process";
import { promisify } from "node:util";
import { createInterface } from "node:readline";
import { constants as fsConstants } from "node:fs";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

const execFileP = promisify(execFile);

/** opencode version the bridge installs when none is on PATH. Bump deliberately. */
export const OPENCODE_VERSION = "2.6.6";
/** npm package of the opencode 2.x CLI. */
export const OPENCODE_PACKAGE = "@opencode/cli";
/** Oldest opencode major version the bridge drives (2.x: no --dir, effort as model#variant). */
const MIN_MAJOR = 2;

export interface Tokens {
  input: number;
  output: number;
  reasoning: number;
  cacheRead: number;
  cacheWrite: number;
}

export interface RunResult {
  ok: boolean;
  /** All text the model produced, in order. */
  text: string;
  /** The last text part: usually the final answer or summary. */
  finalText: string;
  sessionID?: string;
  tokens: Tokens;
  cost: number;
  /** Count of tool calls by tool name. */
  tools: Record<string, number>;
  errors: string[];
  timedOut: boolean;
  /** The run was stopped because no event arrived within stallMs. */
  stalled: boolean;
  /** The run was stopped because opencode's log reported a usage or rate limit: the line that said so. */
  limited?: string;
  /** The last reason opencode gave for retrying a provider call, if it retried. */
  retryError?: string;
  exitCode: number | null;
  stderrTail: string;
}

const num = (v: unknown): number => (typeof v === "number" && Number.isFinite(v) ? v : 0);

function errorMessage(err: unknown): string {
  if (!err || typeof err !== "object") return String(err ?? "unknown error");
  // 1.x: { name, data: { message } }. 2.x: { type, message }.
  const e = err as { name?: string; type?: string; message?: string; data?: { message?: string } };
  return e.data?.message ?? e.message ?? e.name ?? e.type ?? JSON.stringify(err);
}

/** Collects `opencode run --format json` events, one JSON object per line. */
export class EventCollector {
  private parts = new Map<string, string>();
  private order: string[] = [];
  private anon = 0;
  sessionID?: string;
  tokens: Tokens = { input: 0, output: 0, reasoning: 0, cacheRead: 0, cacheWrite: 0 };
  cost = 0;
  tools: Record<string, number> = {};
  errors: string[] = [];
  /** Model steps started so far, and the last tool used: for progress reports while a run is going. */
  steps = 0;
  /** Steps the model has finished: proof that it is answering. */
  stepsFinished = 0;
  lastTool?: string;
  /** Milliseconds from the start of the run to the model's first finished step: how fast it answers. */
  firstStepMs?: number;
  private startedAt = Date.now();
  /** The type opencode gave the last error, such as "provider.free-limit". */
  lastErrorType?: string;
  /** Times opencode retried a failing provider call, and the last reason it gave. */
  retries = 0;
  lastRetryError?: string;

  /** Handles one line; returns the event type, or undefined for a line that isn't an event. */
  handle(line: string): string | undefined {
    const trimmed = line.trim();
    if (!trimmed.startsWith("{")) return undefined;
    let ev: any;
    try {
      ev = JSON.parse(trimmed);
    } catch {
      return undefined;
    }
    if (typeof ev.sessionID === "string") this.sessionID = ev.sessionID;
    const part = ev.part ?? {};
    switch (ev.type) {
      case "text": {
        // Text arrives as deltas that share a part id.
        const id = typeof part.id === "string" ? part.id : `anon-${this.anon++}`;
        if (!this.parts.has(id)) this.order.push(id);
        this.parts.set(id, (this.parts.get(id) ?? "") + (typeof part.text === "string" ? part.text : ""));
        break;
      }
      case "step_start":
        this.steps++;
        break;
      case "tool_use": {
        const name = typeof part.tool === "string" ? part.tool : "unknown";
        this.tools[name] = (this.tools[name] ?? 0) + 1;
        this.lastTool = name;
        break;
      }
      case "step_finish": {
        this.stepsFinished++;
        this.firstStepMs ??= Date.now() - this.startedAt;
        this.cost += num(part.cost);
        const t = part.tokens ?? {};
        this.tokens.input += num(t.input);
        this.tokens.output += num(t.output);
        this.tokens.reasoning += num(t.reasoning);
        this.tokens.cacheRead += num(t.cache?.read);
        this.tokens.cacheWrite += num(t.cache?.write);
        break;
      }
      case "error":
        this.errors.push(errorMessage(ev.error));
        if (typeof ev.error?.type === "string") this.lastErrorType = ev.error.type;
        break;
      case "retry":
        // 2.x: opencode is retrying a failed provider call on its own.
        this.retries++;
        this.lastRetryError = errorMessage(ev.error);
        break;
      default:
        break;
    }
    return typeof ev.type === "string" ? ev.type : undefined;
  }

  get texts(): string[] {
    return this.order.map((id) => this.parts.get(id) ?? "").filter((t) => t.trim().length > 0);
  }
}

async function isExecutable(p: string): Promise<boolean> {
  try {
    await fs.access(p, fsConstants.X_OK);
    return true;
  } catch {
    return false;
  }
}

async function findOnPath(name: string): Promise<string | undefined> {
  for (const dir of (process.env.PATH ?? "").split(path.delimiter)) {
    if (!dir) continue;
    const candidate = path.join(dir, name);
    if (await isExecutable(candidate)) return candidate;
  }
  return undefined;
}

export function dataDir(): string {
  return process.env.CLAUDE_PLUGIN_DATA || path.join(os.homedir(), ".cache", "opencode-bridge");
}

let resolving: Promise<string> | undefined;

/** Major version of an opencode binary, or undefined if it won't say. */
async function majorVersion(bin: string): Promise<number | undefined> {
  try {
    const { stdout } = await execFileP(bin, ["--version"], { timeout: 15_000 });
    const m = stdout.match(/(\d+)\.\d+\.\d+/);
    return m ? Number(m[1]) : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Finds an opencode binary: OC_BRIDGE_OPENCODE_BIN, then a 2.x `opencode` on PATH, then a copy
 * of @opencode/cli the bridge installs from npm into its data directory on first use.
 */
export function ensureOpencode(log: (msg: string) => void = () => {}): Promise<string> {
  resolving ??= (async () => {
    const explicit = process.env.OC_BRIDGE_OPENCODE_BIN;
    if (explicit) return explicit;
    const onPath = await findOnPath("opencode");
    if (onPath && ((await majorVersion(onPath)) ?? 0) >= MIN_MAJOR) return onPath;
    const prefix = path.join(dataDir(), `opencode-${OPENCODE_VERSION}`);
    const bin = path.join(prefix, "node_modules", ".bin", "opencode");
    if (await isExecutable(bin)) return bin;
    log(`Installing ${OPENCODE_PACKAGE}@${OPENCODE_VERSION} into ${prefix}`);
    await fs.mkdir(prefix, { recursive: true });
    await execFileP(
      "npm",
      ["install", "--prefix", prefix, "--no-audit", "--no-fund", "--no-save", `${OPENCODE_PACKAGE}@${OPENCODE_VERSION}`],
      { timeout: 300_000, maxBuffer: 10 * 1024 * 1024 },
    );
    if (!(await isExecutable(bin))) throw new Error(`opencode install finished but ${bin} is missing`);
    return bin;
  })();
  // Let a failed install be retried on the next call.
  resolving.catch(() => {
    resolving = undefined;
  });
  return resolving;
}

/** opencode config the bridge runs with. Coding defaults plus a no-tools "ask" agent. */
export const BASE_CONFIG: Record<string, any> = {
  $schema: "https://opencode.ai/config.json",
  autoupdate: false,
  share: "disabled",
  permission: {
    edit: "allow",
    webfetch: "deny",
    websearch: "deny",
    external_directory: "deny",
    bash: {
      "*": "allow",
      "git push*": "deny",
      "git remote*": "deny",
      "curl *": "deny",
      "wget *": "deny",
      "ssh *": "deny",
      "scp *": "deny",
      "sudo *": "deny",
      "rm -rf /*": "deny",
    },
  },
  agent: {
    ask: {
      description: "Answer a question with no tools",
      mode: "primary",
      prompt:
        "Answer the question directly and concisely. Do not use tools. If asked for JSON, return only valid JSON with no code fences.",
      // `read` stays on although the agent is told not to use tools: OpenCode's free models refuse a
      // request that carries no tools at all ("Free usage limit reached"). The scratch directory
      // it runs in is empty and reads outside it are denied, so there is nothing to read.
      tools: {
        write: false, edit: false, bash: false, grep: false, glob: false, list: false,
        webfetch: false, websearch: false, skill: false, task: false, todowrite: false, todoread: false,
        // opencode 2.x names.
        shell: false, subagent: false, execute: false, question: false, browser: false,
      },
    },
  },
};

/** What to tell the user when a paid model is asked for and no key is set. */
export const NO_KEY_HELP =
  "No OpenCode API key is set, and the paid models (tiers flash, code and pro) need one. " +
  "Set the plugin's API key option (/plugin configure opencode-bridge) or the OPENCODE_API_KEY environment variable. " +
  "In a Claude Code cloud session, either set OPENCODE_API_KEY as an environment variable on the environment, " +
  "or add a network secret for opencode.ai (Bearer), which the session's proxy adds to every request. The free tier works without a key.";

/** The user's OpenCode key: the plugin's setting, else OPENCODE_API_KEY. Undefined when neither is set. */
export function apiKey(): string | undefined {
  return process.env.OC_BRIDGE_API_KEY?.trim() || process.env.OPENCODE_API_KEY?.trim() || undefined;
}

/**
 * The stand-in key sent to opencode when a network proxy adds the real one. opencode only offers a
 * paid provider that has a key, so it needs something in the slot; the proxy replaces the header.
 * Outside such a proxy it earns a 401, so it is only ever used where the proxy is likely to be there.
 */
export const PROXY_KEY = "proxy-injected";

/**
 * Whether requests to opencode.ai probably get the key added on the way out. That is a Claude Code
 * cloud session (CLAUDE_CODE_REMOTE) whose traffic goes through the agent proxy (HTTPS_PROXY), where a
 * network secret saved for opencode.ai becomes the Authorization header of every request. Whether such
 * a secret exists can't be seen from here: if it doesn't, the 401 says so. OC_BRIDGE_PROXY_KEY=1
 * forces this on, =0 off.
 */
export function proxyKeyLikely(): boolean {
  const force = process.env.OC_BRIDGE_PROXY_KEY?.trim().toLowerCase();
  if (force && ["0", "false", "off", "no"].includes(force)) return false;
  if (force && ["1", "true", "on", "yes"].includes(force)) return true;
  return process.env.CLAUDE_CODE_REMOTE === "true" && Boolean(process.env.HTTPS_PROXY || process.env.https_proxy);
}

/** The key opencode is given for paid models and keyed free tries: the user's, else the stand-in where a proxy adds the real one. */
export function effectiveKey(): string | undefined {
  return apiKey() ?? (proxyKeyLikely() ? PROXY_KEY : undefined);
}

/**
 * Writes the runtime opencode config and returns the env for opencode. With useKey and a key to
 * give (see effectiveKey), opencode gets the key for every provider. Otherwise it gets none at all,
 * and any key in the bridge's own environment is removed from the child's: that is the keyless free
 * tier, and a paid model is refused before it gets here. A made-up key is never sent outside a
 * session whose proxy replaces it, because OpenCode answers it with a 401 even on free models. The key
 * travels by environment variable (OPENCODE_API_KEY, and the config's {env:} reference) and is
 * never written to disk.
 */
export async function prepareConfig(useKey: boolean): Promise<{ env: Record<string, string>; unset: string[] }> {
  const config: Record<string, any> = structuredClone(BASE_CONFIG);
  const key = useKey ? effectiveKey() : undefined;
  const env: Record<string, string> = {};
  if (key) {
    const keyRef = { options: { apiKey: "{env:OC_BRIDGE_EFFECTIVE_KEY}" } };
    config.provider = { "opencode-go": keyRef, opencode: keyRef };
    env.OC_BRIDGE_EFFECTIVE_KEY = key;
    env.OPENCODE_API_KEY = key;
  }
  const dir = dataDir();
  await fs.mkdir(dir, { recursive: true });
  const file = path.join(dir, `opencode.${key ? "keyed" : "keyless"}.json`);
  await fs.writeFile(file, JSON.stringify(config, null, 2));
  env.OPENCODE_CONFIG = file;
  return { env, unset: key ? [] : ["OPENCODE_API_KEY", "OC_BRIDGE_API_KEY", "OC_BRIDGE_EFFECTIVE_KEY"] };
}

export interface RunOptions {
  bin: string;
  args: string[];
  cwd: string;
  env?: Record<string, string>;
  timeoutMs: number;
  /** Prompt text, sent on stdin. opencode quotes multi-word positional arguments, stdin it keeps verbatim. */
  input?: string;
  /** Pass one in to watch the run's events as they arrive. */
  collector?: EventCollector;
  /** Environment variables to remove for this run. */
  unset?: string[];
  /** Stop the run as soon as a log line matches: opencode retries limits silently for minutes. */
  abortOnLog?: RegExp;
  /**
   * Stop the run if the model hasn't finished a single step this long after it last showed life.
   * Only before its first finished step: once it's answering, a long write or test run is
   * silent on opencode's event stream, and cutting it off would throw away paid work.
   */
  stallMs?: number;
}

/** Error types that mean the account or the free tier is out of allowance, not that the request was bad. */
const LIMIT_TYPE = /limit|go-active|quota/i;

export function runOpencode(opts: RunOptions): Promise<RunResult> {
  return new Promise((resolve) => {
    const collector = opts.collector ?? new EventCollector();
    let stderr = "";
    let timedOut = false;
    let stalled = false;
    let lastEvent = Date.now();
    let settled = false;
    // opencode 2.x takes its project directory from the working directory it starts in: the
    // worktree, never the directory Claude Code happened to start in.
    const child = spawn(opts.bin, opts.args, {
      cwd: opts.cwd,
      env: (() => {
        const e: Record<string, string | undefined> = { ...process.env, ...opts.env, PWD: opts.cwd };
        for (const k of opts.unset ?? []) delete e[k];
        return e;
      })(),
      stdio: ["pipe", "pipe", "pipe"],
    });
    child.stdin.on("error", () => {});
    child.stdin.end(opts.input ?? "");
    const rl = createInterface({ input: child.stdout });
    const stop = () => {
      child.kill("SIGTERM");
      setTimeout(() => child.kill("SIGKILL"), 5000).unref();
    };
    let limited: string | undefined;
    const limitHit = (said: string) => {
      if (limited) return;
      // Keep what it says, not the links it carries.
      limited = said.replace(/\s*\(?https?:\/\/\S+/g, "").replace(/\s+/g, " ").trim().slice(0, 200);
      stop();
    };
    rl.on("line", (line) => {
      const type = collector.handle(line);
      // opencode names its refusals: provider.free-limit, provider.go-active and the like.
      if (type === "error" && collector.lastErrorType && LIMIT_TYPE.test(collector.lastErrorType)) {
        limitHit(collector.errors.at(-1) ?? collector.lastErrorType);
      }
      // A retry is opencode failing again, not the model showing life.
      if (type === "retry") {
        const said = collector.lastRetryError ?? "";
        if (opts.abortOnLog && opts.abortOnLog.test(`level=ERROR retry ${said}`)) limitHit(said);
        return;
      }
      lastEvent = Date.now();
    });
    const watchdog = opts.stallMs
      ? setInterval(() => {
          if (collector.stepsFinished === 0 && Date.now() - lastEvent > opts.stallMs!) {
            stalled = true;
            stop();
          }
        }, Math.min(1000, opts.stallMs))
      : undefined;
    let partial = "";
    child.stderr.on("data", (chunk: Buffer) => {
      const text = chunk.toString();
      stderr = (stderr + text).slice(-20000);
      if (!opts.abortOnLog || limited) return;
      const lines = (partial + text).split("\n");
      partial = lines.pop() ?? "";
      const hit = lines.find((l) => opts.abortOnLog!.test(l));
      if (hit) limitHit(hit.match(/error(?:\.\w+)*="([^"]*)/)?.[1] ?? hit);
    });
    const timer = setTimeout(() => {
      timedOut = true;
      stop();
    }, opts.timeoutMs);
    const finish = (exitCode: number | null, spawnError?: Error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (watchdog) clearInterval(watchdog);
      if (spawnError) collector.errors.push(`could not start opencode: ${spawnError.message}`);
      const texts = collector.texts;
      resolve({
        ok: !timedOut && !stalled && !limited && collector.errors.length === 0 && exitCode === 0,
        text: texts.join("\n\n"),
        finalText: texts.at(-1) ?? "",
        sessionID: collector.sessionID,
        tokens: collector.tokens,
        cost: collector.cost,
        tools: collector.tools,
        errors: collector.errors,
        timedOut: timedOut && !stalled,
        stalled,
        ...(limited ? { limited } : {}),
        ...(collector.lastRetryError ? { retryError: collector.lastRetryError } : {}),
        exitCode,
        stderrTail: stderr.trim().slice(-20000),
      });
    };
    child.on("error", (err) => finish(null, err));
    // "close" fires after stdout has ended, so every line has been handled.
    child.on("close", (code) => finish(code));
  });
}

/** Turns a raw error into a short, actionable hint. */
export function explainError(msg: string): string {
  if (/model.*not found|not ?found.*model|unknown model|ProviderModelNotFound|model.*(not available|unavailable|deprecated|disabled)/i.test(msg))
    return `OpenCode doesn't offer this model now (free models come and go). ${msg}`;
  if (/401|unauthori[sz]ed|invalid api key/i.test(msg))
    return apiKey()
      ? `OpenCode rejected the key (401). Check the plugin's API key option or OPENCODE_API_KEY. (${msg.slice(0, 200)})`
      : `OpenCode rejected the request (401). No API key is set here, and the proxy didn't add one: ` +
        `save a Bearer network secret for opencode.ai on the cloud environment, or set the plugin's API key option or OPENCODE_API_KEY. (${msg.slice(0, 200)})`;
  if (/agent proxy|tunnel|403 forbidden/i.test(msg))
    return "This session can't reach opencode.ai. In a cloud session, allow the opencode.ai domain in the environment's network settings.";
  if (/429|rate.?limit|quota|usage limit|limit reached|insufficient/i.test(msg))
    return `OpenCode's usage or rate limit was reached. Wait for it to reset, or use another model. (${msg.slice(0, 200)})`;
  return msg;
}

/** The lines of opencode's own log that explain a failure: errors, retries and HTTP statuses. Keys are masked. */
export function logHints(stderr: string, max = 5): string {
  const keep = /^(level|message|modelID|status|statusCode|error(\.\w+)*|cause|attempt|delay)$/;
  const lines = stderr
    .split("\n")
    .filter((l) => /level=(ERROR|WARN)|retry|status[=: ]+\d|\b(4\d\d|5\d\d)\b|timeout|refused|denied|forbidden|unauthori|rate.?limit|overload/i.test(l))
    .filter((l) => !/models\.dev|file picker|failed to initialize fff/i.test(l))
    .map((l) => {
      // opencode logs key=value pairs; keep the ones that say what went wrong.
      const pairs = [...l.matchAll(/(\w[\w.]*)=("(?:[^"\\]|\\.)*"|\S+)/g)].filter((m) => keep.test(m[1]));
      const text = pairs.length ? pairs.map((m) => `${m[1]}=${m[2]}`).join(" ") : l;
      return text
        .replace(/(bearer\s+|api[-_]?key["'=:\s]+|sk-)[A-Za-z0-9._-]{6,}/gi, "$1***")
        .replace(/\s+/g, " ")
        .trim()
        .slice(0, 300);
    });
  return [...new Set(lines)].slice(-max).join(" | ");
}
