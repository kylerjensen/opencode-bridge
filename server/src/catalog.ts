// OpenCode's live model lists. Free models come and go every few weeks and Go models get
// retired, so the tiers are checked against what OpenCode offers today, not a list frozen
// into this plugin or opencode's bundled catalog.
import { execFile } from "node:child_process";
import { promisify } from "node:util";

const execFileP = promisify(execFile);

export interface LiveModel {
  id: string;
  free: boolean;
  tools: boolean;
  /** Go only: whether the model trains on requests, and whether it keeps no data. */
  training?: boolean;
  zdr?: boolean;
}

export interface Catalog {
  opencode: Map<string, LiveModel>;
  go: Map<string, LiveModel>;
}

const LISTS = {
  opencode: "https://opencode.ai/inference/v1/models",
  go: "https://opencode.ai/inference/go/v1/models",
};
const TTL_MS = 10 * 60_000;

let cached: { at: number; value: Catalog | undefined } | undefined;
let pending: Promise<Catalog | undefined> | undefined;

/** Uses curl, which honors the session's proxy settings the way opencode does. */
async function fetchList(url: string): Promise<Map<string, LiveModel> | undefined> {
  if (process.env.OC_LIVE_CATALOG_URL_BASE) url = url.replace("https://opencode.ai", process.env.OC_LIVE_CATALOG_URL_BASE);
  const args = ["-sS", "--fail", "--max-time", "8", url];
  try {
    const { stdout } = await execFileP("curl", args, { maxBuffer: 20 * 1024 * 1024 });
    const body = JSON.parse(stdout) as { data?: any[] };
    if (!Array.isArray(body.data)) return undefined;
    const out = new Map<string, LiveModel>();
    for (const m of body.data) {
      if (typeof m?.id !== "string") continue;
      if (m.type && m.type !== "chat") continue;
      const input = m.cost?.text?.input?.price;
      const output = m.cost?.text?.output?.price;
      out.set(m.id, {
        id: m.id,
        free: input === 0 && output === 0,
        tools: m.capabilities?.tools?.supported !== false,
        ...(m.go ? { training: m.go.training === true, zdr: m.go.zdr === true } : {}),
      });
    }
    return out.size ? out : undefined;
  } catch {
    return undefined;
  }
}

/** The live lists, or undefined when they can't be read (offline, blocked, or curl missing). */
export function liveCatalog(): Promise<Catalog | undefined> {
  if (process.env.OC_LIVE_CATALOG === "off") return Promise.resolve(undefined);
  if (cached && Date.now() - cached.at < TTL_MS) return Promise.resolve(cached.value);
  pending ??= (async () => {
    // Sent without our key, the lists show every public model. (A cloud proxy may still add one.)
    const [opencode, go] = await Promise.all([fetchList(LISTS.opencode), fetchList(LISTS.go)]);
    const value = opencode || go ? { opencode: opencode ?? new Map(), go: go ?? new Map() } : undefined;
    cached = { at: Date.now(), value };
    pending = undefined;
    return value;
  })();
  return pending;
}

/** Drops cached lists (tests). */
export function resetCatalog(): void {
  cached = undefined;
  pending = undefined;
}

export function lookup(catalog: Catalog, model: string): LiveModel | undefined {
  const [provider, ...rest] = model.split("/");
  const id = rest.join("/");
  if (provider === "opencode") return catalog.opencode.get(id);
  if (provider === "opencode-go") return catalog.go.get(id);
  return undefined;
}

/** Whether the live lists cover this provider at all; other providers can't be checked. */
export function covers(catalog: Catalog, model: string): boolean {
  const provider = model.split("/")[0];
  return (provider === "opencode" && catalog.opencode.size > 0) || (provider === "opencode-go" && catalog.go.size > 0);
}
