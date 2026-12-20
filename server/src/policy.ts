// Per-repo opt-in, model tiers and the free-model guard.
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import fs from "node:fs/promises";
import path from "node:path";

const execFileP = promisify(execFile);

export type Tier = "flash" | "code" | "pro";

export interface RepoConfig {
  enabled?: boolean;
  allow_free_models?: boolean;
  max_task_minutes?: number;
  tiers?: Partial<Record<Tier, string>>;
}

export const CONFIG_FILE = ".opencode-bridge.json";

const DEFAULT_TIERS: Record<Tier, string> = {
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

export function resolveModel(opts: { model?: string; tier?: Tier; repo?: RepoConfig }): string {
  const tier = opts.tier ?? "code";
  const envTier = process.env[`OC_MODEL_${tier.toUpperCase()}`];
  const model = opts.model ?? opts.repo?.tiers?.[tier] ?? envTier ?? DEFAULT_TIERS[tier];
  const allowFree = opts.repo?.allow_free_models === true || process.env.OC_ALLOW_FREE_MODELS === "1";
  if (isFreeModel(model) && !allowFree) {
    throw new PolicyError(
      `${model} is a free model, and free models may keep or train on prompts. ` +
        `Use a Go model, or set "allow_free_models": true in ${CONFIG_FILE} (the user decides this).`,
    );
  }
  return model;
}

export function maxTaskMs(repo?: RepoConfig): number {
  const minutes = repo?.max_task_minutes ?? Number(process.env.OC_MAX_TASK_MINUTES ?? 15);
  return Math.max(1, Math.min(minutes, 60)) * 60_000;
}
