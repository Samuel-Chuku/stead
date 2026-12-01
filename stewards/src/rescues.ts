// Live rescues without re-reading history: rescue ids only grow, and a bought-back, settled or
// failed rescue never changes again, so each reader pages from the oldest rescue still live.
import { view } from "./near.js";
import type { Rescue } from "./types.js";

export const FINAL = ["bought_back", "settled", "failed"];
const PAGE = 50;

export class RescueCursor {
  /** The oldest rescue id that may still change (everything below it is final). */
  from = 0;

  /** Every rescue from the cursor on (live ones and any final ones above the oldest live). */
  async read(): Promise<Rescue[]> {
    const out: Rescue[] = [];
    for (let from = this.from; ; ) {
      const page = await view<Rescue[]>("get_rescues", { from, limit: PAGE }); // ids ≥ from
      out.push(...page);
      if (page.length < PAGE) break;
      from = page[page.length - 1].id + 1;
    }
    const live = out.filter((r) => !FINAL.includes(r.state));
    // nothing live: start after the newest one seen; else at the oldest live one
    this.from = live.length ? Math.min(...live.map((r) => r.id)) : out.length ? Math.max(...out.map((r) => r.id)) + 1 : this.from;
    return out;
  }
}

/** The wait before the next poll: the base interval, doubled per failure in a row, ≤ 1 min. */
export function pollDelay(baseMs: number, failures: number): number {
  return failures > 0 ? Math.min(60_000, baseMs * 2 ** Math.min(failures, 6)) : baseMs;
}

/** A shared rescue list older than this is not used: the steward reads NEAR itself. */
export const FEED_MAX_AGE_MS = 20_000;

/** The feed's rescue list if it is for this contract, well formed and fresh; else null. */
export function usableFeedList(body: unknown, contract: string, nowMs: number): Rescue[] | null {
  const b = body as { contract?: string; atMs?: number; rescues?: unknown } | null;
  if (!b || b.contract !== contract || typeof b.atMs !== "number" || !Array.isArray(b.rescues)) return null;
  if (nowMs - b.atMs > FEED_MAX_AGE_MS || b.atMs > nowMs + 5_000) return null;
  return b.rescues as Rescue[];
}

/** The rescues a steward acts on: the live feed's shared list when it is fresh (one read of our own
 *  server instead of every steward asking NEAR), else NEAR through the steward's own cursor. The
 *  contract still checks every bid, top-up and settlement step, so a wrong list can only cost a
 *  missed or refused action, never funds. */
export class SharedRescues {
  readonly cursor = new RescueCursor();
  /** Reads served by the feed and by NEAR since the last report. */
  stats = { feed: 0, near: 0 };
  constructor(readonly contract: string, readonly feedUrl?: string, private fetcher: typeof fetch = fetch) {}

  async read(): Promise<Rescue[]> {
    if (this.feedUrl) {
      try {
        const r = await this.fetcher(`${this.feedUrl.replace(/\/+$/, "")}/rescues/${this.contract}.json`, { signal: AbortSignal.timeout(3_000) });
        const list = r.ok ? usableFeedList(await r.json(), this.contract, Date.now()) : null;
        if (list) {
          this.stats.feed++;
          return list;
        }
      } catch {
        /* the feed is down or slow: NEAR below */
      }
    }
    this.stats.near++;
    return this.cursor.read();
  }
}
