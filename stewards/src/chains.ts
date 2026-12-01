// One registry of the chains Stead knows: names, ids, explorers, public RPCs and NEAR Intents (1Click)
// codes. Shared by the bots, the evidence builder and the site, so a link or a label can never point
// at the wrong chain. Every EVM chain id, explorer and 1Click code here is checked by a test against
// the 1Click token list fixture and the chain's own RPC answer.

export type ChainKey =
  | "near" | "near-testnet"
  | "ethereum" | "sepolia" | "base" | "base-sepolia" | "arbitrum" | "arbitrum-sepolia" | "optimism"
  | "bsc" | "polygon" | "avalanche" | "gnosis" | "fork";

export interface ChainInfo {
  key: ChainKey;
  name: string;
  /** EVM chain id; null for NEAR. */
  id: number | null;
  testnet: boolean;
  /** Native gas coin symbol. */
  native: string;
  /** Block explorer: label and host (https://host/tx/<hash>, /address/<a>, /block/<n>). NEAR: /txns/<hash>. */
  explorer: { label: string; host: string } | null;
  /** Public RPCs, tested 2026-11-28 (reads only; never a key). */
  rpcs: string[];
  /** The chain's name in NEAR Intents' 1Click token list (`blockchain`), if 1Click serves it. */
  oneClick: string | null;
  /** The icon in web/src/icons.ts. */
  icon: "near" | "ethereum" | "base" | "arbitrum" | "optimism" | "bsc" | "polygon" | "avalanche" | "gnosis";
}

export const CHAINS: readonly ChainInfo[] = [
  { key: "near", name: "NEAR", id: null, testnet: false, native: "NEAR", explorer: { label: "NearBlocks", host: "nearblocks.io" }, rpcs: ["https://rpc.mainnet.fastnear.com"], oneClick: "near", icon: "near" },
  { key: "near-testnet", name: "NEAR testnet", id: null, testnet: true, native: "NEAR", explorer: { label: "NearBlocks", host: "testnet.nearblocks.io" }, rpcs: ["https://test.rpc.fastnear.com"], oneClick: null, icon: "near" },
  { key: "ethereum", name: "Ethereum", id: 1, testnet: false, native: "ETH", explorer: { label: "Etherscan", host: "etherscan.io" }, rpcs: ["https://ethereum-rpc.publicnode.com", "https://eth.drpc.org"], oneClick: "eth", icon: "ethereum" },
  { key: "sepolia", name: "Sepolia", id: 11155111, testnet: true, native: "ETH", explorer: { label: "Etherscan", host: "sepolia.etherscan.io" }, rpcs: ["https://ethereum-sepolia-rpc.publicnode.com"], oneClick: null, icon: "ethereum" },
  { key: "base", name: "Base", id: 8453, testnet: false, native: "ETH", explorer: { label: "Basescan", host: "basescan.org" }, rpcs: ["https://mainnet.base.org", "https://base.gateway.tenderly.co", "https://base.drpc.org"], oneClick: "base", icon: "base" },
  { key: "base-sepolia", name: "Base Sepolia", id: 84532, testnet: true, native: "ETH", explorer: { label: "Basescan", host: "sepolia.basescan.org" }, rpcs: ["https://sepolia.base.org", "https://base-sepolia-rpc.publicnode.com"], oneClick: null, icon: "base" },
  { key: "arbitrum", name: "Arbitrum", id: 42161, testnet: false, native: "ETH", explorer: { label: "Arbiscan", host: "arbiscan.io" }, rpcs: ["https://arb1.arbitrum.io/rpc", "https://arbitrum-one-rpc.publicnode.com"], oneClick: "arb", icon: "arbitrum" },
  { key: "arbitrum-sepolia", name: "Arbitrum Sepolia", id: 421614, testnet: true, native: "ETH", explorer: { label: "Arbiscan", host: "sepolia.arbiscan.io" }, rpcs: ["https://sepolia-rollup.arbitrum.io/rpc", "https://arbitrum-sepolia-rpc.publicnode.com"], oneClick: null, icon: "arbitrum" },
  { key: "optimism", name: "Optimism", id: 10, testnet: false, native: "ETH", explorer: { label: "Optimistic Etherscan", host: "optimistic.etherscan.io" }, rpcs: ["https://mainnet.optimism.io", "https://optimism-rpc.publicnode.com"], oneClick: "op", icon: "optimism" },
  { key: "bsc", name: "BNB Chain", id: 56, testnet: false, native: "BNB", explorer: { label: "BscScan", host: "bscscan.com" }, rpcs: ["https://bsc-rpc.publicnode.com", "https://bsc-dataseed.bnbchain.org"], oneClick: "bsc", icon: "bsc" },
  { key: "polygon", name: "Polygon", id: 137, testnet: false, native: "POL", explorer: { label: "Polygonscan", host: "polygonscan.com" }, rpcs: ["https://polygon-bor-rpc.publicnode.com", "https://polygon-rpc.com"], oneClick: "pol", icon: "polygon" },
  { key: "avalanche", name: "Avalanche", id: 43114, testnet: false, native: "AVAX", explorer: { label: "Snowtrace", host: "snowtrace.io" }, rpcs: ["https://avalanche-c-chain-rpc.publicnode.com", "https://api.avax.network/ext/bc/C/rpc"], oneClick: "avax", icon: "avalanche" },
  { key: "gnosis", name: "Gnosis", id: 100, testnet: false, native: "xDAI", explorer: { label: "Gnosisscan", host: "gnosisscan.io" }, rpcs: ["https://gnosis-rpc.publicnode.com", "https://rpc.gnosischain.com"], oneClick: "gnosis", icon: "gnosis" },
  { key: "fork", name: "local fork", id: 31337, testnet: true, native: "ETH", explorer: null, rpcs: [], oneClick: null, icon: "ethereum" },
];

export const chainByKey = (k: string): ChainInfo | undefined => CHAINS.find((c) => c.key === k);
export const chainById = (id: number): ChainInfo | undefined => CHAINS.find((c) => c.id === id);
/** The display name for an EVM chain id ("chain 1234" for one Stead doesn't know). */
export const chainName = (id: number): string => chainById(id)?.name ?? `chain ${id}`;

/** Explorer links; null where the chain has no explorer (the local fork). */
export function txUrl(c: ChainInfo, hash: string): string | null {
  if (!c.explorer) return null;
  return c.id === null ? `https://${c.explorer.host}/txns/${hash}` : `https://${c.explorer.host}/tx/${hash}`;
}
export function addressUrl(c: ChainInfo, address: string): string | null {
  return c.explorer ? `https://${c.explorer.host}/address/${address}` : null;
}
export function blockUrl(c: ChainInfo, n: number): string | null {
  return c.explorer && c.id !== null ? `https://${c.explorer.host}/block/${n}` : null;
}
/** host → explorer label, for every explorer above (evidence links are only ever to these). */
export const EXPLORER_HOSTS: Record<string, string> = Object.fromEntries(CHAINS.filter((c) => c.explorer).map((c) => [c.explorer!.host, c.explorer!.label]));

/** The EVM chains a user can fund a position from through NEAR Intents (mainnet only; 1Click has no testnet). */
export const FUNDING_SOURCES: readonly ChainKey[] = ["near", "ethereum", "base", "arbitrum", "optimism", "bsc", "polygon", "avalanche", "gnosis"];

/** Tokens Stead's markets use, by chain (addresses verified against each chain's Aave Pool reserves list). */
export interface KnownToken { chain: ChainKey; address: string; symbol: string; decimals: number }
export const TOKENS: readonly KnownToken[] = [
  { chain: "ethereum", address: "0xc02aaa39b223fe8d0a0e5c4f27ead9083c756cc2", symbol: "WETH", decimals: 18 },
  { chain: "ethereum", address: "0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48", symbol: "USDC", decimals: 6 },
  { chain: "base", address: "0x4200000000000000000000000000000000000006", symbol: "WETH", decimals: 18 },
  { chain: "base", address: "0x833589fcd6edb6e08f4c7c32d4f71b54bda02913", symbol: "USDC", decimals: 6 },
  { chain: "base-sepolia", address: "0x4200000000000000000000000000000000000006", symbol: "WETH", decimals: 18 },
  { chain: "base-sepolia", address: "0xba50cd2a20f6da35d788639e581bca8d0b5d4d5f", symbol: "USDC", decimals: 6 },
  { chain: "sepolia", address: "0xc558dbdd856501fcd9aaf1e62eae57a9f0629a3c", symbol: "WETH", decimals: 18 },
  { chain: "sepolia", address: "0x94a9d9ac8a22534e3faca9f4e7f2e2cf85d5e4c8", symbol: "USDC", decimals: 6 },
  { chain: "sepolia", address: "0xf8fb3713d459d7c1018bd0a49d19b4c44290ebe5", symbol: "LINK", decimals: 18 },
  { chain: "sepolia", address: "0xff34b3d4aee8ddcd6f9afffb6fe49bd371b8a357", symbol: "DAI", decimals: 18 },
  { chain: "sepolia", address: "0x29f2d40b0605204364af54ec677bd022da425d03", symbol: "WBTC", decimals: 8 },
  // read from the tokens on chain, 2026-12-01 (Arbitrum's public Blockscout refuses scripts)
  { chain: "arbitrum", address: "0x82af49447d8a07e3bd95bd0d56f35241523fbab1", symbol: "WETH", decimals: 18 },
  { chain: "arbitrum", address: "0xaf88d065e77c8cc2239327c5edb3a432268e5831", symbol: "USDC", decimals: 6 },
  { chain: "arbitrum-sepolia", address: "0x1df462e2712496373a347f8ad10802a5e95f053d", symbol: "WETH", decimals: 18 },
  { chain: "arbitrum-sepolia", address: "0x75faf114eafb1bdbe2f0316df893fd58ce46aa4d", symbol: "USDC", decimals: 6 },
];
/** A known token's symbol by address (any chain; Base and Base Sepolia share WETH's address and symbol). */
export const knownSymbol = (address: string): string | undefined => TOKENS.find((t) => t.address === address.toLowerCase())?.symbol;
