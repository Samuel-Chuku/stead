// Everything chain-specific a keeper or steward needs for one market: the chain, an EVM client over
// that chain's own nodes (the RPC plan), its Aave addresses, its gas profile. One process can hold a
// context per market and serve several chains; the one-market mode (STEAD_EVM + STEAD_MARKET_ID) is
// simply the context of the configured chain (`defaultChain`).
import { createPublicClient, defineChain, fallback, http, type Address, type Chain, type PublicClient, type Transport } from "viem";
import { AAVE_BOOK, aaveBookFor, cfg, evmNodesFor, type AaveBookName, type EvmKind } from "./config.js";
import { pub as defaultPub, fork as defaultViemChain, poolAbi, erc20Abi } from "./fork.js";
import { parseAbi } from "viem";

export interface ChainContext {
  evm: EvmKind;
  chainId: number;
  /** The market this context serves on its contract. */
  marketId: number;
  /** A real public chain (blocks arrive on their own; RPC answers can lag), not the local copy. */
  realChain: boolean;
  realFunds: boolean;
  book: AaveBookName;
  aave: { pool: Address; oracle: Address; wethGateway?: Address; faucet?: Address };
  pub: PublicClient;
  chain: Chain;
  transport: () => Transport;
}

const REAL = new Set<EvmKind>(["ethereum", "base", "arbitrum"]);

/** The context of the chain this process was started for (one-market mode). */
export const defaultChain: ChainContext = {
  evm: cfg.evm,
  chainId: cfg.chainId,
  marketId: cfg.marketId,
  realChain: cfg.realChain,
  realFunds: REAL.has(cfg.evm),
  book: AAVE_BOOK,
  aave: { pool: cfg.aave.pool, oracle: cfg.aave.oracle, wethGateway: cfg.aave.wethGateway, faucet: cfg.aave.faucet },
  pub: defaultPub,
  chain: defaultViemChain,
  transport: () => transportOf(cfg.forkRpc, cfg.evmFallback),
};

const transportOf = (main: string, fb: string[]): Transport => (fb.length ? fallback([main, ...fb.filter((u) => u !== main)].map((u) => http(u))) : http(main));

/** A market's context on its own chain (multi-market mode). Ethereum and Sepolia use their own books. */
export function chainContext(evm: Exclude<EvmKind, "fork">, chainId: number, marketId: number): ChainContext {
  const nodes = evmNodesFor(evm);
  const chain = defineChain({ id: chainId, name: evm, nativeCurrency: { name: "ETH", symbol: "ETH", decimals: 18 }, rpcUrls: { default: { http: [nodes.main] } } });
  const transport = () => transportOf(nodes.main, nodes.fallback);
  const book = evm as AaveBookName;
  const a = aaveBookFor(book);
  return {
    evm,
    chainId,
    marketId,
    realChain: true,
    realFunds: REAL.has(evm),
    book,
    aave: { pool: a.pool, oracle: a.oracle, wethGateway: a.wethGateway, faucet: a.faucet },
    pub: createPublicClient({ chain, transport: transport() }) as PublicClient,
    chain,
    transport,
  };
}

const oracleAbi = parseAbi(["function getAssetPrice(address) view returns (uint256)"]);
const U128_MAX = 2n ** 128n - 1n;

/** Aave's account data for `user` on this chain. */
export async function accountDataOn(c: ChainContext, user: Address) {
  const [col, debt, , lt, , hf] = (await c.pub.readContract({ address: c.aave.pool, abi: poolAbi, functionName: "getUserAccountData", args: [user] })) as readonly bigint[];
  return { collateralBase: col, debtBase: debt, ltBps: lt, hfWad: hf > U128_MAX ? U128_MAX : hf };
}
/** Aave oracle price of `asset` on this chain (8 decimals). */
export async function priceOn(c: ChainContext, asset: Address): Promise<bigint> {
  return (await c.pub.readContract({ address: c.aave.oracle, abi: oracleAbi, functionName: "getAssetPrice", args: [asset] })) as bigint;
}
/** A token balance on this chain. */
export async function balanceOn(c: ChainContext, token: Address, who: Address): Promise<bigint> {
  return (await c.pub.readContract({ address: token, abi: erc20Abi, functionName: "balanceOf", args: [who] })) as bigint;
}

/** The context as the shared EVM helpers take it (writes, faucet mints, wallets on this chain). */
export const onOf = (c: ChainContext) => ({ pub: c.pub, chain: c.chain, transport: c.transport, evm: c.evm, faucet: c.aave.faucet });
