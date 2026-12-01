// How long each step a steward depends on actually takes: its AI call, a 1Click quote, an MPC-signed
// transaction per chain, a NEAR Intents delivery per route. The planner budgets with these (the 90th
// percentile of recent runs), so a steward knows how long it really has after winning. Kept per steward
// in a small JSON file; the last 50 samples per kind.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

export type TimingKind = "ai" | "quote" | `sign:${string}` | `deliver:${string}` | `local:${string}`;

/** Assumed until measured (ms): MPC signing ≈ 35 s on testnet since the FastNEAR fix; 1Click's own
 *  estimate covers delivery; NEAR AI answers in a few seconds. */
export const DEFAULT_MS: Record<string, number> = { ai: 8_000, quote: 2_000, sign: 40_000, deliver: 40_000, local: 40_000 };
const KEEP = 50;

export class Timings {
  private samples: Record<string, number[]> = {};
  constructor(private file?: string) {
    if (file && existsSync(file)) {
      try {
        this.samples = JSON.parse(readFileSync(file, "utf8"));
      } catch {
        this.samples = {};
      }
    }
  }
  record(kind: TimingKind, ms: number) {
    if (!Number.isFinite(ms) || ms < 0) return;
    this.samples[kind] = [...(this.samples[kind] ?? []), Math.round(ms)].slice(-KEEP);
    if (!this.file) return;
    try {
      mkdirSync(dirname(this.file), { recursive: true });
      writeFileSync(this.file, JSON.stringify(this.samples));
    } catch {
      /* timing must never stop the steward */
    }
  }
  count(kind: TimingKind): number {
    return this.samples[kind]?.length ?? 0;
  }
  /** The 90th percentile of recent samples, else the kind's default. */
  p90(kind: TimingKind): number {
    const s = [...(this.samples[kind] ?? [])].sort((x, y) => x - y);
    if (!s.length) return DEFAULT_MS[kind.split(":")[0]] ?? 40_000;
    return s[Math.min(s.length - 1, Math.ceil(s.length * 0.9) - 1)];
  }
}

/** Wait for `p` at most `ms`; past that, the caller goes on with its fallback (the late answer is ignored). */
export async function withDeadline<T>(p: Promise<T>, ms: number): Promise<{ ok: true; value: T; ms: number } | { ok: false; why: "timeout" | "error"; error?: string; ms: number }> {
  const t0 = Date.now();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<"timeout">((r) => (timer = setTimeout(() => r("timeout"), ms)));
  try {
    const v = await Promise.race([p.then((value) => ({ value })), timeout]);
    if (v === "timeout") return { ok: false, why: "timeout", ms: Date.now() - t0 };
    return { ok: true, value: v.value, ms: Date.now() - t0 };
  } catch (e) {
    return { ok: false, why: "error", error: (e as Error).message, ms: Date.now() - t0 };
  } finally {
    clearTimeout(timer);
  }
}

/** The time an AI call may take before a rescue: its measured 90th percentile, never above the hard cap
 *  (AI_AUCTION_TIMEOUT_MS, default 8 s). Past the cap the steward uses the planner's own choice. */
export function aiReserveMs(t: Timings, aiOn: boolean, capMs = Number(process.env.AI_AUCTION_TIMEOUT_MS ?? 8_000)): number {
  return aiOn ? Math.min(t.p90("ai"), capMs) : 0;
}
