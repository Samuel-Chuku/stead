// Gas limits for the transactions the contract signs for a position, per chain. Base, Ethereum and
// the testnets use measured limits with margin. Arbitrum counts each transaction's L1 posting cost
// in its gas units (about 1,100 gas for a transfer at today's L1 fees, growing with them), so its
// limits carry a fixed allowance on top. The contract caps every limit at the market's
// gas_limit_cap, and only gas used is paid.

/** The measured limit per position transaction (Base, Ethereum, the testnets). */
export const POSITION_GAS: Record<string, bigint> = {
  deposit_eth: 300_000n,
  approve: 90_000n,
  supply: 320_000n,
  borrow: 400_000n,
  transfer_debt: 90_000n,
  transfer: 90_000n,
  repay: 300_000n,
  approve_gateway: 90_000n,
  withdraw_eth: 450_000n,
  withdraw: 350_000n,
  sweep_eth: 21_000n,
};

/** Arbitrum One and Arbitrum Sepolia: L1 cost folded into gas units. */
export const L1_IN_GAS_CHAINS = new Set([42161, 421614]);
/** Added to every limit there: room for the L1 part to grow about 100 times from 2026-11-30's level. */
export const ARBITRUM_L1_ALLOWANCE = 150_000n;

/** The gas limit for one position transaction on a chain, never above the market's cap. */
export function positionGasLimit(name: string, chainId: number, cap?: bigint): bigint {
  const base = POSITION_GAS[name];
  if (base === undefined) throw new Error(`no gas limit for ${name}`);
  const lim = L1_IN_GAS_CHAINS.has(chainId) ? base + ARBITRUM_L1_ALLOWANCE : base;
  return cap !== undefined && lim > cap ? cap : lim;
}

/** Testnets whose markets use Aave's test tokens: their transfers cost far more than a real token's
 *  (Sepolia test DAI measured ~142k gas), so a token transfer there gets a wide limit. */
export const AAVE_TEST_TOKEN_CHAINS = new Set([11155111, 84532, 421614]);
const TOKEN_TRANSFER_GAS = 70_000n;
const TEST_TOKEN_TRANSFER_GAS = 250_000n;
const tokenTransferGas = (chainId: number | null | undefined) => (chainId != null && AAVE_TEST_TOKEN_CHAINS.has(chainId) ? TEST_TOKEN_TRANSFER_GAS : TOKEN_TRANSFER_GAS);

/** A payout's ERC-20 transfer (a real token: 30–50k gas, more to an address that never held it, with
 *  margin; Aave's test tokens: far more); on Arbitrum plus the L1 allowance. */
export function payoutTransferGas(chainId: number): bigint {
  const base = tokenTransferGas(chainId);
  return L1_IN_GAS_CHAINS.has(chainId) ? base + ARBITRUM_L1_ALLOWANCE : base;
}

/** A transfer from a home address (the account's own, MPC-signed): ETH or an ERC-20, per chain key
 *  or id. ETH 21,000; a token 70,000 (Aave's test tokens 250,000); plus the L1 allowance on Arbitrum. */
export function homeTransferGas(kind: "native" | "erc20", chainId: number | null | undefined): bigint {
  const base = kind === "native" ? 21_000n : tokenTransferGas(chainId);
  return chainId != null && L1_IN_GAS_CHAINS.has(chainId) ? base + ARBITRUM_L1_ALLOWANCE : base;
}
