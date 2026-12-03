// Prices for moving one of the steward's holdings to where a rescue needs it: NEAR Intents (1Click) quotes
// for an exact amount out. Dry quotes (nothing is deposited) for planning; the mover asks a live one just
// before it sends. Quotes are cached 30 s; each has a 15 s timeout; a failed one means "no route now".
import type { Asset } from "./treasury.js";
import type { Venue } from "./venue.js";

export const ONECLICK = process.env.ONECLICK_API || "https://1click.chaindefuser.com/v0";

export interface Quote {
  from: string; // asset key of the source
  to: string; // asset key delivered
  amountIn: bigint; // what the source sends (includes 1Click's slippage room; the unused part is refunded)
  amountOut: bigint;
  amountInUsd: number;
  amountOutUsd: number;
  costBps: number; // (in − out) / out, in USD, fees and slippage room included
  seconds: number; // 1Click's own delivery estimate
  depositAddress?: string; // live quotes only
  deadline?: string;
}

export type QuoteResult = { ok: true; quote: Quote } | { ok: false; why: string };

export interface QuoteRequest {
  from: Asset;
  to: Asset;
  amountOut: bigint;
  recipient: string; // the steward's own home (EVM) or NEAR account
  refundTo: string; // the steward's own address on the source side
  live?: boolean; // false: dry (nothing can be deposited)
  /** Where to ask (default: 1Click with the mainnet ids). */
  venue?: Venue;
}

const cache = new Map<string, { at: number; r: QuoteResult }>();
const CACHE_MS = 30_000;

export async function quote(req: QuoteRequest, fetchFn: typeof fetch = fetch, now = Date.now()): Promise<QuoteResult> {
  const api = req.venue?.api ?? ONECLICK;
  const fromId = req.venue ? req.venue.idOf(req.from) : req.from.oneClick;
  const toId = req.venue ? req.venue.idOf(req.to) : req.to.oneClick;
  if (!fromId || !toId) return { ok: false, why: `no route on ${req.venue?.label ?? "1Click"} for ${!fromId ? req.from.key : req.to.key}` };
  const key = `${api}|${fromId}|${toId}|${req.amountOut}|${req.recipient}|${req.refundTo}|${req.live ? "live" : "dry"}`;
  const hit = cache.get(key);
  if (!req.live && hit && now - hit.at < CACHE_MS) return hit.r;
  const body = {
    dry: !req.live,
    swapType: "EXACT_OUTPUT",
    slippageTolerance: 100,
    originAsset: fromId,
    depositType: "ORIGIN_CHAIN",
    destinationAsset: toId,
    amount: req.amountOut.toString(),
    refundTo: req.refundTo.toLowerCase(),
    refundType: "ORIGIN_CHAIN",
    recipient: req.recipient.toLowerCase(),
    recipientType: "DESTINATION_CHAIN",
    deadline: new Date(now + 30 * 60_000).toISOString(),
  };
  let r: QuoteResult;
  try {
    const res = await fetchFn(`${api}/quote`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body), signal: AbortSignal.timeout(15_000) });
    const j = (await res.json()) as { quote?: Record<string, string | number>; message?: string };
    if (!res.ok || !j.quote) r = { ok: false, why: `${req.venue?.label ?? "1Click"} ${res.status}: ${j.message ?? "no quote"}` };
    else {
      const q = j.quote;
      const inUsd = Number(q.amountInUsd), outUsd = Number(q.amountOutUsd);
      r = {
        ok: true,
        quote: {
          from: req.from.key,
          to: req.to.key,
          amountIn: BigInt(q.amountIn),
          amountOut: BigInt(q.amountOut ?? req.amountOut),
          amountInUsd: inUsd,
          amountOutUsd: outUsd,
          costBps: outUsd > 0 ? ((inUsd - outUsd) / outUsd) * 10_000 : 0,
          seconds: Number(q.timeEstimate) || 60,
          depositAddress: q.depositAddress ? String(q.depositAddress) : undefined,
          deadline: q.deadline ? String(q.deadline) : undefined,
        },
      };
    }
  } catch (e) {
    r = { ok: false, why: `${req.venue?.label ?? "1Click"} unreachable: ${(e as Error).message.slice(0, 80)}` };
  }
  if (!req.live) cache.set(key, { at: now, r });
  return r;
}

/** Many quotes at once (one per candidate source). */
export const quoteAll = (reqs: QuoteRequest[], fetchFn: typeof fetch = fetch) => Promise.all(reqs.map((q) => quote(q, fetchFn)));
