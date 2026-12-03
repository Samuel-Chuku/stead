// A position's history, newest first, from three sources: the chain explorer (Blockscout: the
// position's own transactions and the tokens sent to or from it), the contract (the position's
// rescues), and this browser's record of the steps run on this page (their NEAR transactions).
import { formatUnits, type Address } from "viem";
import { chainByKey, knownSymbol, type ChainKey } from "../../../stewards/src/chains";
import type { Net } from "./logic";
import { steadView } from "./net";
import { BORROW_NET } from "./logic";

export type HistRow = { at: number; text: string; href?: string; hrefLabel?: string; from: "chain" | "contract" | "browser"; rescue?: { id: number; running: boolean; watch: string } };

const ENDED = new Set(["bought_back", "settled", "failed"]);
/** Where to watch a rescue on the board: an ended one replays from the feed's recording; a running
 *  testnet one is followed live (mainnet rescues are recorded once they end). */
export function rescueWatchHref(net: Net, contract: string, id: number, state: string): string {
  if (net === "mainnet") return `?replay=mainnet-${id}#/live`;
  if (!ENDED.has(state)) return "?live=#/live";
  return `?replay=${contract === "steadfi.testnet" ? "steadfi" : contract.split(".")[0]}:${id}#/live`;
}

const BLOCKSCOUT: Partial<Record<ChainKey, string>> = { base: "base.blockscout.com", "base-sepolia": "base-sepolia.blockscout.com", ethereum: "eth.blockscout.com" };
const METHOD: Record<string, string> = {
  depositETH: "Supplied ETH to Aave (through the gateway)",
  supply: "Supplied WETH to Aave",
  borrow: "Borrowed USDC from Aave",
  repay: "Repaid USDC to Aave",
  withdrawETH: "Withdrew collateral as ETH to the home address",
  withdraw: "Withdrew collateral to the home address",
  approve: "Approved a token to Aave",
};
const fmt = (v: bigint, d: number) => {
  const [w, f = ""] = formatUnits(v, d).split(".");
  return f ? `${w}.${f.slice(0, 6).replace(/0+$/, "") || "0"}` : w;
};

async function json(url: string): Promise<any | null> {
  try {
    const r = await fetch(url, { headers: { accept: "application/json" } });
    return r.ok ? await r.json() : null;
  } catch {
    return null;
  }
}

/** The position's transactions and token transfers, from Blockscout (null when it can't be reached). */
export async function chainHistory(chain: ChainKey, position: Address, home: Address | null): Promise<HistRow[] | null> {
  const host = BLOCKSCOUT[chain];
  if (!host) return null;
  const c = chainByKey(chain)!;
  const txUrl = (h: string) => `https://${c.explorer!.host}/tx/${h}`;
  const [txs, tts] = await Promise.all([json(`https://${host}/api/v2/addresses/${position}/transactions`), json(`https://${host}/api/v2/addresses/${position}/token-transfers`)]);
  if (!txs && !tts) return null;
  const me = position.toLowerCase();
  const rows: HistRow[] = [];
  const seen = new Set<string>();
  for (const t of txs?.items ?? []) {
    const at = Date.parse(t.timestamp);
    const from = String(t.from?.hash ?? "").toLowerCase();
    const method = String(t.method ?? "");
    let text: string;
    if (from !== me) text = BigInt(t.value ?? "0") > 0n ? `Received ${fmt(BigInt(t.value), 18)} ETH` : "Incoming transaction";
    else if (method === "transfer") continue; // shown below with its token and amount
    else if (!method && BigInt(t.value ?? "0") > 0n) text = `Sent ${fmt(BigInt(t.value), 18)} leftover gas ETH to the home address`;
    else text = METHOD[method] ?? (method ? `Called ${method}` : "Transaction");
    if (t.status && t.status !== "ok") text += " (reverted)";
    seen.add(t.hash);
    rows.push({ at, text, href: txUrl(t.hash), hrefLabel: c.explorer!.label, from: "chain" });
  }
  for (const t of tts?.items ?? []) {
    const at = Date.parse(t.timestamp);
    const fromA = String(t.from?.hash ?? "").toLowerCase(), toA = String(t.to?.hash ?? "").toLowerCase();
    const sym = knownSymbol(t.token?.address_hash ?? t.token?.address ?? "") ?? t.token?.symbol ?? "token";
    const v = fmt(BigInt(t.total?.value ?? "0"), Number(t.total?.decimals ?? t.token?.decimals ?? 18));
    if ((sym.startsWith("a") && sym !== "aave") || /^(variable|stable)Debt/.test(sym)) continue; // Aave's aToken and debt-token mints/burns mirror the supply, borrow, repay and withdraw rows
    const isHome = (a: string) => home && a === home.toLowerCase();
    let text: string;
    const method = String(t.method ?? "");
    if (fromA === me && method === "repay") text = `Paid ${v} ${sym} to Aave (repay)`;
    else if (toA === me && method === "borrow") text = `Received ${v} ${sym} from Aave (borrow)`;
    else if (toA === me && /^withdraw/.test(method)) text = `Received ${v} ${sym} from Aave (withdrawal)`;
    else if (toA === me) text = `Received ${v} ${sym}${isHome(fromA) ? " from the home address" : ""}`;
    else if (fromA === me) text = `Sent ${v} ${sym}${isHome(toA) ? " to the home address" : ""}`;
    else continue;
    rows.push({ at, text, href: txUrl(t.transaction_hash ?? t.tx_hash), hrefLabel: c.explorer!.label, from: "chain" });
  }
  return rows;
}

/** The position's rescues, from the contract (each one: when it opened, who topped up, how it ended). */
export async function rescueHistory(net: Net, positionId: number): Promise<HistRow[]> {
  const rows: HistRow[] = [];
  for (let from = 0; from < 2000; from += 50) {
    const page = await steadView<any[]>(net, "get_rescues", { from, limit: 50 }).catch(() => null);
    if (!page?.length) break;
    for (const r of page.filter((x) => x.position_id === positionId)) {
      const who = (r.members ?? []).map((m: any) => `${String(m.steward).split(".")[0]} ${m.premium_bps} bps`).join(", ");
      const end = { bought_back: "bought back", settled: "settled", failed: "ended without a top-up", open: "claims open", auction: "auction running", top_up_pending: "top-up pending", settling: "settling" }[String(r.state)] ?? String(r.state);
      const state = String(r.state);
      rows.push({ at: Number(BigInt(r.opened_at) / 1_000_000n), text: `Rescue #${r.id}: ${who ? `topped up by ${who}, ` : ""}${end}`, from: "contract", rescue: { id: Number(r.id), running: !ENDED.has(state), watch: rescueWatchHref(net, BORROW_NET[net].contract, Number(r.id), state) } });
    }
    if (page.length < 50) break;
  }
  return rows;
}

// this browser's record of the steps run here (each with its NEAR transaction)
const KEY = "stead.borrow.log.v1";
type LogRow = { net: Net; positionId: number; at: number; text: string; href?: string };
export function logStep(net: Net, positionId: number, text: string, href?: string) {
  try {
    const all: LogRow[] = JSON.parse(localStorage.getItem(KEY) ?? "[]");
    all.push({ net, positionId, at: Date.now(), text, href });
    localStorage.setItem(KEY, JSON.stringify(all.slice(-300)));
  } catch {
    /* private mode: the chain history still shows */
  }
}
export function browserHistory(net: Net, positionId: number): HistRow[] {
  try {
    return (JSON.parse(localStorage.getItem(KEY) ?? "[]") as LogRow[]).filter((r) => r.net === net && r.positionId === positionId).map((r) => ({ at: r.at, text: r.text, href: r.href, hrefLabel: "NearBlocks", from: "browser" as const }));
  } catch {
    return [];
  }
}
