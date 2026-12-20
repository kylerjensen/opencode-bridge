// Per-repo opt-in, model tiers and the free-model guard.
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import fs from "node:fs/promises";
import path from "node:path";

const execFileP = promisify(execFile);

export type Tier = "free" | "flash" | "code" | "pro";

export interface RepoConfig {
  enabled?: boolean;
  allow_free_models?: boolean;
  max_task_minutes?: number;
  tiers?: Partial<Record<Tier, string>>;
  fallbacks?: Partial<Record<Tier, string[]>>;
}

export const CONFIG_FILE = ".opencode-bridge.json";

const DEFAULT_TIERS: Record<Tier, string> = {
  free: "opencode/deepseek-v4.1-flash-free",
  flash: "opencode-go/glm-5.3-flash",
  code: "opencode-go/glm-5.3",
  pro: "opencode-go/kimi-k3.1-pro",
};

export class PolicyError extends Error {}

export async function gitRoot(dir: string): Promise<string | undefined> {
  try {
    const { stdout } = await execFileP("git", ["-C", dir, "rev-parse", "--show-toplevel"]);
    return stdout.trim() || undefined;
  } catch {
    return undefined;
  }
}

export async function readRepoConfig(root: string): Promise<RepoConfig | undefined> {
  try {
    return JSON.parse(await fs.readFile(path.join(root, CONFIG_FILE), "utf8")) as RepoConfig;
  } catch (err: any) {
    if (err?.code === "ENOENT") return undefined;
    throw new PolicyError(`${path.join(root, CONFIG_FILE)} is not valid JSON: ${err?.message ?? err}`);
  }
}

const strictMode = () => ["1", "true"].includes((process.env.OC_BRIDGE_REQUIRE_OPTIN ?? "").toLowerCase());

/**
 * Delegation works in any repo by default. A repo opts out with {"enabled": false} in
 * `.opencode-bridge.json`. In strict mode (the plugin's "require_repo_optin" setting, or
 * OC_BRIDGE_REQUIRE_OPTIN=1) a repo must opt in with {"enabled": true}. Returns the repo's config.
 */
export async function checkRepo(root: string): Promise<RepoConfig> {
  const cfg = await readRepoConfig(root);
  if (cfg?.enabled === false) {
    throw new PolicyError(`Delegation is turned off for ${root} by its ${CONFIG_FILE} ("enabled": false).`);
  }
  if (strictMode() && cfg?.enabled !== true) {
    throw new PolicyError(
      `Delegation needs an opt-in for ${root}, because the plugin's "require_repo_optin" setting is on. ` +
        `To allow it, add ${CONFIG_FILE} at the repo root with {"enabled": true} (the user decides this, not Claude).`,
    );
  }
  return cfg ?? {};
}

export function isFreeModel(model: string): boolean {
  return model.startsWith("opencode/") || /-free$/.test(model) || /contributor/.test(model);
}

/** Models to fall back to, in order, when a tier's model is slow or unavailable. */
/**
 * Models to fall back to, in order, when a tier's model is slow or unavailable. Each chain is
 * checked against OpenCode's live lists before use, so a retired model is skipped.
 * Free models first list the ones whose providers say they keep no data or don't train on it.
 */
const DEFAULT_FALLBACKS: Record<Tier, string[]> = {
  free: [
    "opencode/hy4-flash-free",
    "opencode/mimo-v2.6-flash-free",
    "opencode/nemotron-3.5-lightning-free",
    "opencode/iceman-free",
    "opencode-go/glm-5.3-flash",
  ],
  flash: ["opencode-go/deepseek-v4.1-flash", "opencode-go/qwen3.8-flash"],
  code: ["opencode-go/deepseek-v4-pro", "opencode-go/qwen3.8-max"],
  pro: ["opencode-go/deepseek-v4-pro", "opencode-go/qwen4-max"],
};

/** Free models are allowed unless a repo or OC_ALLOW_FREE_MODELS=0 turns them off. Claude asks the user first. */
function freeAllowed(repo?: RepoConfig): boolean {
  if (repo?.allow_free_models !== undefined) return repo.allow_free_models;
  return !["0", "false", "off"].includes(String(process.env.OC_ALLOW_FREE_MODELS ?? "").toLowerCase());
}

/**
 * The model to try first, then the ones to fall back to. An explicit model or the tier's model
 * goes first; fallbacks come from the repo's config, OC_FALLBACK_<TIER>, or the defaults.
 * A paid first model never falls back to a free one, because the user agreed to free models only when asked.
 */
export function resolveModels(opts: { model?: string; tier?: Tier; repo?: RepoConfig; fallback?: boolean }): string[] {
  const tier = opts.tier ?? "code";
  const first = resolveModel(opts);
  if (opts.fallback === false || process.env.OC_FALLBACK === "off") return [first];
  const env = process.env[`OC_FALLBACK_${tier.toUpperCase()}`];
  const list = opts.repo?.fallbacks?.[tier] ?? (env !== undefined ? env.split(",").map((m) => m.trim()).filter(Boolean) : DEFAULT_FALLBACKS[tier]);
  const defaultFirst = opts.repo?.tiers?.[tier] ?? process.env[`OC_MODEL_${tier.toUpperCase()}`] ?? DEFAULT_TIERS[tier];
  const chain = [first, ...(first !== defaultFirst ? [defaultFirst] : []), ...list];
  return [...new Set(chain)].filter((m, i) => i === 0 || !isFreeModel(m) || isFreeModel(first));
}

export function resolveModel(opts: { model?: string; tier?: Tier; repo?: RepoConfig }): string {
  const tier = opts.tier ?? "code";
  const envTier = process.env[`OC_MODEL_${tier.toUpperCase()}`];
  const model = opts.model ?? opts.repo?.tiers?.[tier] ?? envTier ?? DEFAULT_TIERS[tier];
  if (isFreeModel(model) && !freeAllowed(opts.repo)) {
    throw new PolicyError(
      `${model} is a free model, and free models may keep or train on prompts. ` +
        `Free models are turned off here by ${CONFIG_FILE} ("allow_free_models": false) or OC_ALLOW_FREE_MODELS. Use a paid tier.`,
    );
  }
  return model;
}

export function maxTaskMs(repo?: RepoConfig): number {
  const minutes = repo?.max_task_minutes ?? Number(process.env.OC_MAX_TASK_MINUTES ?? 15);
  return Math.max(1, Math.min(minutes, 60)) * 60_000;
}
