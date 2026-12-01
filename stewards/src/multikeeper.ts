// One keeper process for every market of a contract (STEAD_MARKETS=all, or a list like 0,1). Each market
// gets its own Keeper on its own chain (chain.ts); one pass ticks them one after another, so their NEAR
// transactions never race for the key's nonce. A market whose chain keeps failing backs off on its own:
// the others are still served in the same pass. New markets are picked up within 10 minutes.
import { pollDelay } from "./rescues.js";

export interface Tickable {
  tick(): Promise<void>;
  loadGas?(): Promise<void>;
}
export type MarketRow = { id: number; chainId: number };

/** Which markets to serve: "all" (or unset) → every market; else a comma list of ids. */
export function selectMarkets(all: MarketRow[], spec: string | undefined): MarketRow[] {
  if (!spec || spec.trim() === "all") return all;
  const want = new Set(spec.split(",").map((x) => Number(x.trim())).filter((x) => Number.isInteger(x) && x >= 0));
  return all.filter((m) => want.has(m.id));
}

/** Every market on the contract, read until the first id that doesn't exist. */
export async function listMarkets(getMarket: (id: number) => Promise<{ chain_id: number } | null>, max = 64): Promise<MarketRow[]> {
  const out: MarketRow[] = [];
  for (let id = 0; id < max; id++) {
    const m = await getMarket(id);
    if (!m) break;
    out.push({ id, chainId: m.chain_id });
  }
  return out;
}

export class MultiKeeper {
  private failures = new Map<number, number>();
  private resumeAt = new Map<number, number>();
  constructor(
    public keepers: Map<number, Tickable>,
    private intervalMs: number,
    private onError: (marketId: number, e: Error, failures: number) => void = () => {},
  ) {}

  /** One pass: every market not backing off ticks once, in market order. */
  async pass(now = Date.now()): Promise<void> {
    for (const [id, k] of [...this.keepers.entries()].sort((a, b) => a[0] - b[0])) {
      if ((this.resumeAt.get(id) ?? 0) > now) continue;
      try {
        await k.tick();
        this.failures.delete(id);
        this.resumeAt.delete(id);
      } catch (e) {
        const n = (this.failures.get(id) ?? 0) + 1;
        this.failures.set(id, n);
        this.resumeAt.set(id, Date.now() + pollDelay(this.intervalMs, n));
        this.onError(id, e as Error, n);
      }
    }
  }

  /** The market's failures in a row (0 when healthy). */
  failing(id: number): number {
    return this.failures.get(id) ?? 0;
  }
}
