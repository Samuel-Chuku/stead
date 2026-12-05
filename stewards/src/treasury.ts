// A steward's treasury: what it holds, token by token, on every chain Stead serves and on NEAR. Every
// EVM holding sits at its home address (the same address on every chain); NEAR holdings at its own NEAR
// account. Only the tokens listed here are counted or moved; each has its NEAR Intents (1Click) id,
// checked by a test against 1Click's own token list.
import { parseAbi, type Address } from "viem";

export type TreasuryChain = "ethereum" | "base" | "arbitrum" | "near" | "sepolia" | "base-sepolia" | "arbitrum-sepolia";
export type Sym = "ETH" | "WETH" | "USDC" | "USDT" | "wNEAR";
/** `chain:SYMBOL`, e.g. `arbitrum:ETH`. */
export type AssetKey = `${TreasuryChain}:${Sym}`;

export interface Asset {
  key: AssetKey;
  chain: TreasuryChain;
  symbol: Sym;
  /** native coin of an EVM chain, an ERC-20, or a NEAR (NEP-141) token */
  kind: "native" | "erc20" | "nep141";
  /** ERC-20 address or NEP-141 contract; none for a native coin */
  token?: string;
  decimals: number;
  /** 1Click asset id. On a testnet: the mainnet id it is priced as (dry quotes only; nothing moves). */
  oneClick: string;
  testnet: boolean;
  /** Testnets only: the asset's id on Tidepool, a community-run NEAR Intents testnet (1Click-compatible),
   *  where it has a route there. Checked live 2026-12-03 against Tidepool's token list. */
  tidepool?: string;
}

const a = (chain: TreasuryChain, symbol: Sym, kind: Asset["kind"], token: string | undefined, decimals: number, oneClick: string, testnet = false, tidepool?: string): Asset => ({ key: `${chain}:${symbol}`, chain, symbol, kind, token, decimals, oneClick, testnet, ...(tidepool ? { tidepool } : {}) });

/** Mainnet: the tokens a steward holds and moves (1Click ids from its token list, 2026-11-28). */
export const MAINNET_ASSETS: readonly Asset[] = [
  a("ethereum", "ETH", "native", undefined, 18, "nep141:eth.omft.near"),
  a("ethereum", "WETH", "erc20", "0xc02aaa39b223fe8d0a0e5c4f27ead9083c756cc2", 18, "nep141:eth-0xc02aaa39b223fe8d0a0e5c4f27ead9083c756cc2.omft.near"),
  a("ethereum", "USDC", "erc20", "0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48", 6, "nep141:eth-0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48.omft.near"),
  a("base", "ETH", "native", undefined, 18, "nep141:base.omft.near"),
  a("base", "WETH", "erc20", "0x4200000000000000000000000000000000000006", 18, "nep141:base-0x4200000000000000000000000000000000000006.omft.near"),
  a("base", "USDC", "erc20", "0x833589fcd6edb6e08f4c7c32d4f71b54bda02913", 6, "nep141:base-0x833589fcd6edb6e08f4c7c32d4f71b54bda02913.omft.near"),
  a("arbitrum", "ETH", "native", undefined, 18, "nep141:arb.omft.near"),
  a("arbitrum", "WETH", "erc20", "0x82af49447d8a07e3bd95bd0d56f35241523fbab1", 18, "nep141:arb-0x82af49447d8a07e3bd95bd0d56f35241523fbab1.omft.near"),
  a("arbitrum", "USDC", "erc20", "0xaf88d065e77c8cc2239327c5edb3a432268e5831", 6, "nep141:arb-0xaf88d065e77c8cc2239327c5edb3a432268e5831.omft.near"),
  a("near", "USDC", "nep141", "17208628f84f5d6ad33f0da3bbbeb27ffcb398eac501a31bd6ad2011e36133a1", 6, "nep141:17208628f84f5d6ad33f0da3bbbeb27ffcb398eac501a31bd6ad2011e36133a1"),
  a("near", "USDT", "nep141", "usdt.tether-token.near", 6, "nep141:usdt.tether-token.near"),
  a("near", "wNEAR", "nep141", "wrap.near", 24, "nep141:wrap.near"),
];

/** Testnets: the same shapes on Sepolia, Base Sepolia and Arbitrum Sepolia (Aave's test tokens), priced
 *  as their mainnet twins in dry quotes. NEAR Intents has no testnet: nothing on a testnet is ever moved
 *  through it. */
export const TESTNET_ASSETS: readonly Asset[] = [
  a("sepolia", "ETH", "native", undefined, 18, "nep141:eth.omft.near", true, "nep141:eth.tp-omft.testnet"),
  a("sepolia", "WETH", "erc20", "0xc558dbdd856501fcd9aaf1e62eae57a9f0629a3c", 18, "nep141:eth-0xc02aaa39b223fe8d0a0e5c4f27ead9083c756cc2.omft.near", true),
  a("sepolia", "USDC", "erc20", "0x94a9d9ac8a22534e3faca9f4e7f2e2cf85d5e4c8", 6, "nep141:eth-0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48.omft.near", true),
  a("base-sepolia", "ETH", "native", undefined, 18, "nep141:base.omft.near", true, "nep141:base.tp-omft.testnet"),
  a("base-sepolia", "WETH", "erc20", "0x4200000000000000000000000000000000000006", 18, "nep141:base-0x4200000000000000000000000000000000000006.omft.near", true),
  a("base-sepolia", "USDC", "erc20", "0xba50cd2a20f6da35d788639e581bca8d0b5d4d5f", 6, "nep141:base-0x833589fcd6edb6e08f4c7c32d4f71b54bda02913.omft.near", true),
  a("arbitrum-sepolia", "ETH", "native", undefined, 18, "nep141:arb.omft.near", true, "nep141:arb.tp-omft.testnet"),
  a("arbitrum-sepolia", "WETH", "erc20", "0x1df462e2712496373a347f8ad10802a5e95f053d", 18, "nep141:arb-0x82af49447d8a07e3bd95bd0d56f35241523fbab1.omft.near", true),
  a("arbitrum-sepolia", "USDC", "erc20", "0x75faf114eafb1bdbe2f0316df893fd58ce46aa4d", 6, "nep141:arb-0xaf88d065e77c8cc2239327c5edb3a432268e5831.omft.near", true),
];

export const assetsFor = (network: "mainnet" | "testnet"): readonly Asset[] => (network === "mainnet" ? MAINNET_ASSETS : TESTNET_ASSETS);

/** Native coin a home always keeps on each chain for its own gas: never counted as spendable, never
 *  moved away (a move that spent it would leave the steward unable to sign there). About $3.40 on
 *  Ethereum, $0.08 on Base, $0.17 on Arbitrum at $1,700 ETH; NEAR gas is paid in NEAR, not in a token. */
export const GAS_RESERVE: Record<TreasuryChain, bigint> = {
  ethereum: 2_000_000_000_000_000n,
  sepolia: 2_000_000_000_000_000n,
  base: 50_000_000_000_000n,
  "base-sepolia": 50_000_000_000_000n,
  arbitrum: 100_000_000_000_000n,
  "arbitrum-sepolia": 100_000_000_000_000n,
  near: 0n,
};
/** After a bring from another chain fails or runs late: whether the steward already holds enough on the
 *  rescue's chain to top up anyway, in the collateral token or in ETH (through Aave's gateway, keeping
 *  the chain's gas reserve). If not, nothing is sent (a short top-up would only revert and burn gas) and
 *  the next tick tries again within the window. The same rule on mainnet and testnet. */
export function heldCoversTopup(held: { eth: bigint; token: bigint }, share: bigint, chain: TreasuryChain): boolean {
  return held.token >= share || held.eth >= share + GAS_RESERVE[chain];
}

/** What can be spent of a holding: all of a token, a native coin less the chain's gas reserve. */
export function spendable(a: Asset, units: bigint): bigint {
  if (a.kind !== "native") return units;
  const r = GAS_RESERVE[a.chain];
  return units > r ? units - r : 0n;
}
export const assetByKey = (key: string, network: "mainnet" | "testnet"): Asset | undefined => assetsFor(network).find((x) => x.key === key);
/** The asset on `chain` with this ERC-20 address (or the chain's native coin for null). */
export function assetOnChain(chain: TreasuryChain, token: string | null, network: "mainnet" | "testnet"): Asset | undefined {
  return assetsFor(network).find((x) => x.chain === chain && (token === null ? x.kind === "native" : x.token?.toLowerCase() === token.toLowerCase()));
}

/** What the steward holds: units per asset; chains that couldn't be read are listed, not zeroed. */
export interface Inventory {
  at: number;
  units: Partial<Record<AssetKey, bigint>>;
  unread: TreasuryChain[];
}

/** How the treasury reads balances (injected: tests use fakes; the bots read the chains). */
export interface TreasuryReads {
  native(chain: TreasuryChain, who: Address): Promise<bigint>;
  erc20(chain: TreasuryChain, token: Address, who: Address): Promise<bigint>;
  nep141(contract: string, account: string): Promise<bigint>;
}

/** Read every listed asset; a chain whose reads fail is marked unread (its holdings don't count). */
export async function readInventory(reads: TreasuryReads, who: { home: Address; near: string }, network: "mainnet" | "testnet", now = Date.now()): Promise<Inventory> {
  const units: Inventory["units"] = {};
  const unread = new Set<TreasuryChain>();
  const assets = assetsFor(network);
  const chains = [...new Set(assets.map((x) => x.chain))];
  await Promise.all(
    chains.map(async (chain) => {
      try {
        const got = await Promise.all(
          assets
            .filter((x) => x.chain === chain)
            .map(async (x) => [x.key, x.kind === "native" ? await reads.native(chain, who.home) : x.kind === "erc20" ? await reads.erc20(chain, x.token as Address, who.home) : await reads.nep141(x.token!, who.near)] as const),
        );
        for (const [k, v] of got) units[k] = v;
      } catch {
        unread.add(chain);
      }
    }),
  );
  return { at: now, units, unread: [...unread] };
}

export const ERC20_BALANCE = parseAbi(["function balanceOf(address) view returns (uint256)"]);
export const WETH_ABI = parseAbi(["function deposit() payable", "function withdraw(uint256)"]);

/** One line per non-zero holding, e.g. `base: 0.0135 WETH, 0.0005 ETH · near: 2.74 USDC`. */
export function describeInventory(inv: Inventory, network: "mainnet" | "testnet"): string {
  const byChain = new Map<string, string[]>();
  for (const x of assetsFor(network)) {
    const u = inv.units[x.key];
    if (!u) continue;
    const s = (Number(u) / 10 ** x.decimals).toPrecision(4).replace(/\.?0+$/, "");
    byChain.set(x.chain, [...(byChain.get(x.chain) ?? []), `${s} ${x.symbol}`]);
  }
  const parts = [...byChain].map(([c, v]) => `${c}: ${v.join(", ")}`);
  if (inv.unread.length) parts.push(`unread: ${inv.unread.join(", ")}`);
  return parts.join(" · ") || "nothing held";
}
