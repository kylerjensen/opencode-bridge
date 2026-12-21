// Which routes work, and how fast. A route is a model reached keyless or with the user's key.
// The bridge remembers how each one did, steers later calls away from routes that fail, hit a limit
// or answer slowly, and tries them again once their cooldown is over. The memory lives as long as the
// server process (one Claude Code session), because limits and outages pass within minutes.

export type Access = "keyless" | "key";

/** Where free models are tried: 0 keyless, 1 with the user's key, 2 not at all (both are refused for now). */
export type FreeRung = 0 | 1 | 2;
export const RUNG_NAMES: readonly Access[] = ["keyless", "key"];

/** Base cooldown. It doubles with each failure in a row, up to ten minutes. 0 turns the memory off. */
const baseMs = () => Number(process.env.OC_COOLDOWN_SECONDS ?? 60) * 1000;
/** Slower than this to the model's first finished step marks a route slow. */
const slowMs = () => Number(process.env.OC_SLOW_SECONDS ?? 45) * 1000;
const backoff = (streak: number) => Math.min(baseMs() * 2 ** Math.max(0, streak - 1), Math.max(10 * 60_000, baseMs()));

interface Route {
  ok: number;
  failed: number;
  limited: number;
  /** Failures in a row, reset by a success. */
  streak: number;
  blockedUntil: number;
  slowUntil: number;
  avgFirstStepMs?: number;
  lastError?: string;
}

const routes = new Map<string, Route>();
const id = (model: string, access: Access) => `${model}|${access}`;

function routeOf(model: string, access: Access): Route {
  const k = id(model, access);
  let r = routes.get(k);
  if (!r) routes.set(k, (r = { ok: 0, failed: 0, limited: 0, streak: 0, blockedUntil: 0, slowUntil: 0 }));
  return r;
}

// Free access is limited as a whole (by account or network), not per model, so its cooldowns are kept per way in.
const ways: Record<Access, { streak: number; until: number }> = {
  keyless: { streak: 0, until: 0 },
  key: { streak: 0, until: 0 },
};

/** Where to start on the free models: keyless unless it is cooling down, then the key, then nowhere. */
export function startRung(hasKey: boolean): FreeRung {
  const now = Date.now();
  if (ways.keyless.until <= now) return 0;
  return hasKey && ways.key.until <= now ? 1 : 2;
}

/** A free try on `rung` was refused for a limit. Returns the rung to go to next. */
export function giveUp(rung: FreeRung, hasKey: boolean): FreeRung {
  if (rung === 2) return 2;
  const way = ways[RUNG_NAMES[rung]];
  way.streak++;
  way.until = Date.now() + backoff(way.streak);
  return rung === 0 && hasKey && ways.key.until <= Date.now() ? 1 : 2;
}

/**
 * Notes how a try went. "limited" on a free model counts against the way in (see giveUp), not the
 * model; any other failure puts the route on cooldown, and a slow success demotes it for a while.
 */
export function recordRun(model: string, access: Access, free: boolean, outcome: "ok" | "failed" | "limited", detail: { firstStepMs?: number; error?: string } = {}): void {
  const r = routeOf(model, access);
  const now = Date.now();
  if (outcome === "ok") {
    r.ok++;
    r.streak = 0;
    r.blockedUntil = 0;
    if (free) ways[access].streak = 0;
    if (detail.firstStepMs !== undefined) {
      r.avgFirstStepMs = r.avgFirstStepMs === undefined ? detail.firstStepMs : 0.7 * r.avgFirstStepMs + 0.3 * detail.firstStepMs;
      r.slowUntil = detail.firstStepMs > slowMs() ? now + baseMs() : 0;
    }
    return;
  }
  if (outcome === "limited") r.limited++;
  else r.failed++;
  if (outcome === "limited" && free) return;
  r.streak++;
  r.blockedUntil = now + backoff(r.streak);
  if (detail.error) r.lastError = detail.error.slice(0, 160);
}

/**
 * Puts the routes that are working and fast first. Models keep their given order unless their route
 * is cooling down (last) or slow (just before that). With keepFirst the first model, which the caller
 * named, stays where it is.
 */
export function orderModels(models: string[], accessFor: (model: string) => Access, keepFirst: boolean): string[] {
  const now = Date.now();
  const rank = (m: string) => {
    const r = routes.get(id(m, accessFor(m)));
    return r ? (r.blockedUntil > now ? 2 : 0) + (r.slowUntil > now ? 1 : 0) : 0;
  };
  const head = keepFirst ? models.slice(0, 1) : [];
  const rest = models
    .slice(head.length)
    .map((m, i) => ({ m, i }))
    .sort((a, b) => rank(a.m) - rank(b.m) || a.i - b.i)
    .map((x) => x.m);
  return [...head, ...rest];
}

/** What the bridge knows about each route so far, for oc_stats. */
export function routeHealth() {
  const now = Date.now();
  const secs = (ms: number) => Math.ceil(ms / 1000);
  return {
    free_access: Object.fromEntries(
      (Object.keys(ways) as Access[]).map((a) => [a, ways[a].until > now ? `limited, tried again in ${secs(ways[a].until - now)}s` : "ok"]),
    ),
    routes: [...routes].map(([k, r]) => {
      const [model, access] = k.split("|");
      return {
        model,
        access,
        ok: r.ok,
        failed: r.failed,
        limited: r.limited,
        avg_first_step_s: r.avgFirstStepMs === undefined ? null : Math.round(r.avgFirstStepMs / 100) / 10,
        state: r.blockedUntil > now ? `cooling down for ${secs(r.blockedUntil - now)}s` : r.slowUntil > now ? "slow" : "ok",
        ...(r.lastError ? { last_error: r.lastError } : {}),
      };
    }),
  };
}
