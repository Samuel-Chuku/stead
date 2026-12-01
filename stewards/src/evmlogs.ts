// An address's ERC-20 transfers read straight from a chain's RPCs (Transfer logs), for chains whose
// Blockscout API refuses non-browser requests (Base mainnet answers 403 to every script). Same records
// as chainread.evmTransfers: a mint into the address (an aToken minted by a supply on its behalf)
// carries its transaction's sender, so a top-up is tied to the wallet that made it.
import { createPublicClient, fallback, http, parseAbi, parseAbiItem, type Address, type PublicClient } from "viem";
import { chainById } from "./chains.js";
import { TOKENS } from "./chains.js";
import type { EvmTransfer } from "./rescuelog.js";

const TRANSFER = parseAbiItem("event Transfer(address indexed from, address indexed to, uint256 value)");
const DECIMALS = parseAbi(["function decimals() view returns (uint8)"]);
const RESERVE = parseAbi(["function getReserveData(address) view returns ((uint256,uint128,uint128,uint128,uint128,uint128,uint40,uint16,address,address,address,address,uint128,uint128,uint128))"]);
/** Blocks per log query. Free RPCs refuse a Transfer query with no token address, and cap the range
 *  (publicnode: 50,000 with addresses), so the query names the tokens a position can hold. */
const CHUNK = 10_000n;
/** Aave's Pool per chain, for the aToken and debt-token addresses of each known token. */
// each chain's Aave Pool (as the contract's market records it): its aTokens are where a top-up shows up
// (a gateway supply mints aWETH to the position; no WETH moves to it)
export const POOLS: Record<number, Address> = {
  8453: "0xA238Dd80C259a72e81d7e4664a9801593F98d1c5",
  84532: "0x8bab6d1b75f19e9ed9fce8b9bd338844ff79ae27",
  42161: "0x794a61358d6845594f94dc1db02a252b5b4814ad",
  421614: "0xbfc91d59fdaa134a4ed45f7b584caf96d7792eff",
};
/** RPCs that serve log queries on free plans, tried before the chain's general list. */
const LOG_RPCS: Record<number, string[]> = { 8453: ["https://base-rpc.publicnode.com"] };

const clients = new Map<number, PublicClient>();
function client(chainId: number): PublicClient {
  let c = clients.get(chainId);
  if (!c) {
    const info = chainById(chainId);
    if (!info?.rpcs.length) throw new Error(`no RPC for chain ${chainId}`);
    const urls = [...(LOG_RPCS[chainId] ?? []), ...info.rpcs.filter((u) => !(LOG_RPCS[chainId] ?? []).includes(u))];
    c = createPublicClient({ transport: fallback(urls.map((u) => http(u, { timeout: 15_000, retryCount: 2 }))) }) as PublicClient;
    clients.set(chainId, c);
  }
  return c;
}

/** The address's ERC-20 transfers since `sinceMs` (at most `maxBlocks` back), oldest first. */
export async function evmTransfersRpc(chainId: number, address: string, sinceMs: number, maxBlocks = 2_000_000n): Promise<EvmTransfer[]> {
  const c = client(chainId);
  const head = await c.getBlockNumber();
  const start = await blockAt(c, head, Math.floor(sinceMs / 1000) - 600); // ten minutes' margin
  const from = head - start > maxBlocks ? head - maxBlocks : start;
  const a = address.toLowerCase() as Address;
  const tokens = await tokensOn(c, chainId);
  const logs: { block: bigint; tx: string; token: string; from: string; to: string; value: bigint; index: number }[] = [];
  for (let lo = from; lo <= head; lo += CHUNK) {
    const hi = lo + CHUNK - 1n > head ? head : lo + CHUNK - 1n;
    const [ins, outs] = await Promise.all([
      c.getLogs({ event: TRANSFER, address: tokens, args: { to: a }, fromBlock: lo, toBlock: hi }),
      c.getLogs({ event: TRANSFER, address: tokens, args: { from: a }, fromBlock: lo, toBlock: hi }),
    ]);
    for (const l of [...ins, ...outs]) logs.push({ block: l.blockNumber!, tx: l.transactionHash!, token: l.address.toLowerCase(), from: String(l.args.from).toLowerCase(), to: String(l.args.to).toLowerCase(), value: l.args.value as bigint, index: l.logIndex! });
  }
  // block times, token decimals and mint senders, each read once
  const ts = new Map<bigint, number>();
  const dec = new Map<string, number>();
  const sender = new Map<string, string>();
  const out: EvmTransfer[] = [];
  for (const l of logs.sort((x, y) => (x.block === y.block ? x.index - y.index : x.block < y.block ? -1 : 1))) {
    if (!ts.has(l.block)) ts.set(l.block, Number((await c.getBlock({ blockNumber: l.block })).timestamp));
    if (!dec.has(l.token)) {
      const known = TOKENS.find((t) => t.address === l.token)?.decimals;
      dec.set(l.token, known ?? Number(await c.readContract({ address: l.token as Address, abi: DECIMALS, functionName: "decimals" }).catch(() => 18)));
    }
    const t = ts.get(l.block)!;
    if (t * 1000 < sinceMs) continue;
    const rec: EvmTransfer = { block: Number(l.block), ts: t, tx: l.tx, token: l.token, from: l.from, to: l.to, value: l.value.toString(), decimals: dec.get(l.token)! };
    if (/^0x0{40}$/.test(l.from) && l.to === a) {
      if (!sender.has(l.tx)) sender.set(l.tx, (await c.getTransaction({ hash: l.tx as `0x${string}` })).from.toLowerCase());
      rec.sender = sender.get(l.tx);
    }
    out.push(rec);
  }
  return out;
}

/** The first block at or after `ts` (a binary search on block times: block intervals change, as Base's did). */
async function blockAt(c: PublicClient, head: bigint, ts: number): Promise<bigint> {
  let lo = 0n, hi = head;
  for (let i = 0; i < 64 && lo < hi; i++) {
    const mid = (lo + hi) / 2n;
    if (Number((await c.getBlock({ blockNumber: mid })).timestamp) < ts) lo = mid + 1n;
    else hi = mid;
  }
  return lo;
}

/** The chain's known tokens plus, where its Aave Pool is known, each one's aToken and debt tokens. */
const tokenLists = new Map<number, Address[]>();
async function tokensOn(c: PublicClient, chainId: number): Promise<Address[]> {
  const hit = tokenLists.get(chainId);
  if (hit) return hit;
  const base = TOKENS.filter((t) => chainById(chainId)?.key === t.chain).map((t) => t.address.toLowerCase() as Address);
  const out = new Set<Address>(base);
  const pool = POOLS[chainId];
  if (pool)
    for (const t of base) {
      const r = (await c.readContract({ address: pool, abi: RESERVE, functionName: "getReserveData", args: [t] })) as readonly unknown[];
      for (const x of [r[8], r[9], r[10]]) if (typeof x === "string" && !/^0x0{40}$/i.test(x)) out.add(x.toLowerCase() as Address);
    }
  const list = [...out];
  tokenLists.set(chainId, list);
  return list;
}

/** The position's transfers on its own chain: that chain's Blockscout, else its RPCs (Base mainnet). */
export async function transfersOnChain(rd: import("./chainread.js").Reader, chainId: number, address: string, sinceMs: number, maxPages?: number): Promise<EvmTransfer[]> {
  const { BLOCKSCOUT_BY_CHAIN, evmTransfers } = await import("./chainread.js");
  const host = BLOCKSCOUT_BY_CHAIN[chainId];
  if (host && chainId !== 8453) {
    try {
      return await evmTransfers({ ...rd, blockscout: host }, address, sinceMs, maxPages);
    } catch {
      /* the explorer is down or refusing: read the chain itself */
    }
  }
  return evmTransfersRpc(chainId, address, sinceMs);
}

/** A token's symbol read from the token itself on its chain (chains whose explorer refuses scripts). */
export async function tokenSymbolRpc(chainId: number, token: string): Promise<string> {
  return (await client(chainId).readContract({ address: token as Address, abi: parseAbi(["function symbol() view returns (string)"]), functionName: "symbol" })) as string;
}
