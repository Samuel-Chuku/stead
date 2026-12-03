// One-line, timestamped, labelled output. Every line in the local fork demo carries the trust label.
// Multi-market mode serves several chains: the label names the NEAR network; each market's start line
// names its chain and says when its funds are real. Settings come from the environment or the settings
// file (a swarm steward keeps them all in .env.swarm).
import { setting } from "./config.js";
const STEAD_EVM = setting("STEAD_EVM");
const STEAD_MARKETS = setting("STEAD_MARKETS");
export const DEMO_LABEL = STEAD_MARKETS
  ? `[every market of ${setting("NEAR_CONTRACT_ID") ?? "the contract"} (NEAR ${setting("NEAR_NETWORK") === "mainnet" ? "MAINNET, real funds on mainnet chains" : "testnet"}): Aave readings verified on OutLayer (TEE); nonces and settlement repays still from the TEMPORARY reporter]`
  : STEAD_EVM === "sepolia"
  ? "[Sepolia testnet: Aave readings verified on OutLayer (TEE); nonces and settlement repays still from the TEMPORARY reporter]"
  : STEAD_EVM === "ethereum"
    ? "[Ethereum MAINNET, real funds, capped: Aave readings verified on OutLayer (TEE); nonces and settlement repays still from the TEMPORARY reporter]"
    : STEAD_EVM === "base"
      ? "[Base MAINNET, real funds, capped: Aave readings verified on OutLayer (TEE); nonces and settlement repays still from the TEMPORARY reporter]"
      : STEAD_EVM === "base-sepolia"
        ? "[Base Sepolia testnet: Aave readings verified on OutLayer (TEE); nonces and settlement repays still from the TEMPORARY reporter]"
      : STEAD_EVM === "arbitrum"
        ? "[Arbitrum MAINNET, real funds, capped: Aave readings verified on OutLayer (TEE); nonces and settlement repays still from the TEMPORARY reporter]"
      : STEAD_EVM === "arbitrum-sepolia"
        ? "[Arbitrum Sepolia testnet: Aave readings verified on OutLayer (TEE); nonces and settlement repays still from the TEMPORARY reporter]"
        : "[unverified demo mode: local fork, TEMPORARY reporter]";

const t0 = Date.now();
const stamp = () => `+${((Date.now() - t0) / 1000).toFixed(1).padStart(6)}s`;

export function log(who: string, msg: string) {
  console.log(`${stamp()} ${who.padEnd(8)} ${msg}`);
}

export const short = (h: string) => (h.length > 20 ? `${h.slice(0, 10)}…${h.slice(-6)}` : h);
export const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
export const fmt = (units: bigint, dec = 18, dp = 4) => (Number(units) / 10 ** dec).toFixed(dp);
