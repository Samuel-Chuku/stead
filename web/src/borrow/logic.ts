// The NEAR-only borrower screen's rules, with no DOM, wallet or network: what a funding asks for, the
// NEAR Intents (1Click) quote it sends, the funding record and its states, address checks, and the
// home address's own transactions (built here, signed by MPC through the user's NEAR wallet, checked
// against the home address before they can be sent). Tested offline in stewards/tests/borrowlogic.test.ts.
import { getAddress, encodeFunctionData, parseAbi, keccak256, serializeTransaction, recoverTransactionAddress, type Address, type Hex, type TransactionSerializableEIP1559 } from "viem";
import { evmSignature, type MpcSignature } from "../../../stewards/src/mpccore";
import { chainByKey, type ChainKey } from "../../../stewards/src/chains";

export type Net = "testnet" | "mainnet";

/** Where the screen's calls go on each network. */
export const BORROW_NET: Record<Net, { contract: string; mpc: string; nearRpc: string; nearExplorer: string; intents: boolean }> = {
  testnet: { contract: "multi.steadfi.testnet", mpc: "v1.signer-prod.testnet", nearRpc: "https://test.rpc.fastnear.com", nearExplorer: "https://testnet.nearblocks.io/txns/", intents: false },
  mainnet: { contract: "app.usestead.near", mpc: "v1.signer", nearRpc: "https://rpc.mainnet.fastnear.com", nearExplorer: "https://nearblocks.io/txns/", intents: true },
};

/** ETH kept at the position for its own gas (the contract-signed transactions pay from it), by chain. */
export function gasReserveWei(chain: ChainKey): bigint {
  return chain === "ethereum" ? 3_000_000_000_000_000n : 2_000_000_000_000_000n; // 0.003 / 0.002 ETH
}
/** What a funding asks to arrive at the position: the collateral plus the gas reserve (both shown). */
export function fundingNeed(collateralWei: bigint, chain: ChainKey): { collateral: bigint; gas: bigint; total: bigint } {
  if (collateralWei <= 0n) throw new Error("enter an amount above zero");
  const gas = gasReserveWei(chain);
  return { collateral: collateralWei, gas, total: collateralWei + gas };
}

/** The lowest health a borrow from this screen may aim for (the trigger is 1.15). */
export const MIN_BORROW_HF = 1.2;
/** The form may go past the 1.15 trigger, to 1.12 (still above early settlement at 1.10), so a borrower
 *  can choose to be rescued; the page warns under 1.15. On mainnet the contract's borrower allow-list
 *  and $150 cap bound who can, and how much. */
export const PAST_TRIGGER_MIN_HF = 1.12;
export const minBorrowHf = (_net: Net) => PAST_TRIGGER_MIN_HF;
/** Debt units to borrow so the health lands at `targetHf` (Aave base units: 8 decimals of USD). */
export function borrowForHf(collateralBase: bigint, debtBase: bigint, ltBps: number, targetHf: number, debtPriceBase: bigint, debtDecimals: number, minHf = MIN_BORROW_HF): bigint {
  if (!(targetHf >= minHf)) throw new Error(`aim for a health of ${minHf} or more`);
  const wantDebt = (collateralBase * BigInt(ltBps) * 1000n) / BigInt(Math.round(targetHf * 1000)) / 10_000n;
  if (wantDebt <= debtBase) throw new Error("the position is already at or under that health");
  // 0.1 % under so the health lands just above the target
  return ((wantDebt - debtBase) * 999n * 10n ** BigInt(debtDecimals)) / 1000n / debtPriceBase;
}

/** What a buy-back must send: every open claim's owed units, less what the position already holds. */
export function buybackSend(claims: { owed_units: string; status: string }[], alreadyAtPosition: bigint): { owed: bigint; send: bigint } {
  const owed = claims.filter((c) => c.status === "open").reduce((a, c) => a + BigInt(c.owed_units), 0n);
  return { owed, send: owed > alreadyAtPosition ? owed - alreadyAtPosition : 0n };
}

// ───────────── NEAR Intents (1Click) ─────────────

/** A source asset a user can fund from (1Click asset id). NEAR-side ones are sent from the NEAR wallet. */
export type SourceAsset = { chain: ChainKey; symbol: string; assetId: string; decimals: number; token: string | null };
export const SOURCE_ASSETS: SourceAsset[] = [
  { chain: "near", symbol: "NEAR", assetId: "nep141:wrap.near", decimals: 24, token: null },
  { chain: "near", symbol: "USDC", assetId: "nep141:17208628f84f5d6ad33f0da3bbbeb27ffcb398eac501a31bd6ad2011e36133a1", decimals: 6, token: "17208628f84f5d6ad33f0da3bbbeb27ffcb398eac501a31bd6ad2011e36133a1" },
  { chain: "near", symbol: "ETH", assetId: "nep141:eth.bridge.near", decimals: 18, token: "eth.bridge.near" },
  { chain: "near", symbol: "USDT", assetId: "nep141:usdt.tether-token.near", decimals: 6, token: "usdt.tether-token.near" },
  { chain: "ethereum", symbol: "ETH", assetId: "nep141:eth.omft.near", decimals: 18, token: null },
  { chain: "ethereum", symbol: "USDC", assetId: "nep141:eth-0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48.omft.near", decimals: 6, token: "0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48" },
  { chain: "base", symbol: "ETH", assetId: "nep141:base.omft.near", decimals: 18, token: null },
  { chain: "base", symbol: "USDC", assetId: "nep141:base-0x833589fcd6edb6e08f4c7c32d4f71b54bda02913.omft.near", decimals: 6, token: "0x833589fcd6edb6e08f4c7c32d4f71b54bda02913" },
  { chain: "arbitrum", symbol: "ETH", assetId: "nep141:arb.omft.near", decimals: 18, token: null },
  { chain: "arbitrum", symbol: "USDC", assetId: "nep141:arb-0xaf88d065e77c8cc2239327c5edb3a432268e5831.omft.near", decimals: 6, token: "0xaf88d065e77c8cc2239327c5edb3a432268e5831" },
  { chain: "optimism", symbol: "ETH", assetId: "nep245:v2_1.omni.hot.tg:10_11111111111111111111", decimals: 18, token: null },
  { chain: "optimism", symbol: "USDC", assetId: "nep245:v2_1.omni.hot.tg:10_A2ewyUyDp6qsue1jqZsGypkCxRJ", decimals: 6, token: "0x0b2c639c533813f4aa9d7837caf62653d097ff85" },
  { chain: "bsc", symbol: "BNB", assetId: "nep141:bnb.omdep.near", decimals: 18, token: null },
  { chain: "bsc", symbol: "USDT", assetId: "nep141:bnb-0x55d398326f99059ff775485246999027b3197955.omdep.near", decimals: 18, token: "0x55d398326f99059ff775485246999027b3197955" },
  { chain: "polygon", symbol: "POL", assetId: "nep141:pol.omdep.near", decimals: 18, token: null },
  { chain: "polygon", symbol: "USDC", assetId: "nep141:pol-0x3c499c542cef5e3811e1192ce70d8cc03d5c3359.omdep.near", decimals: 6, token: "0x3c499c542cef5e3811e1192ce70d8cc03d5c3359" },
  { chain: "avalanche", symbol: "AVAX", assetId: "nep141:avax.omdep.near", decimals: 18, token: null },
  { chain: "avalanche", symbol: "USDC", assetId: "nep141:avax-0xb97ef9ef8734c71904d8002f8b6bc66dd9c48a6e.omdep.near", decimals: 6, token: "0xb97ef9ef8734c71904d8002f8b6bc66dd9c48a6e" },
  { chain: "gnosis", symbol: "USDC", assetId: "nep141:gnosis-0x2a22f9c3b484c3629090feed35f17ff8f88f76f0.omft.near", decimals: 6, token: "0x2a22f9c3b484c3629090feed35f17ff8f88f76f0" },
];
/** What 1Click delivers to a position: native ETH where the market has Aave's gateway (Base), else WETH (Ethereum). */
export const DESTINATION_ASSET: Partial<Record<ChainKey, { gateway: string; weth: string }>> = {
  base: { gateway: "nep141:base.omft.near", weth: "nep141:base-0x4200000000000000000000000000000000000006.omft.near" },
  ethereum: { gateway: "nep141:eth.omft.near", weth: "nep141:eth-0xc02aaa39b223fe8d0a0e5c4f27ead9083c756cc2.omft.near" },
};

export const QUOTE_SLIPPAGE_BPS = 100;
export const QUOTE_DEADLINE_MS = 20 * 60_000;
/** The 1Click quote: exactly `amountOut` of the destination asset to `recipient`, refunds to the user's own address. */
export function quoteRequest(o: { source: SourceAsset; destinationAssetId: string; amountOut: bigint; recipient: string; refundTo: string; now: number; dry: boolean }) {
  if (o.amountOut <= 0n) throw new Error("nothing to deliver");
  if (!/^0x[0-9a-fA-F]{40}$/.test(o.recipient)) throw new Error("the recipient must be an EVM address");
  if (!o.refundTo) throw new Error("a refund address is required");
  return {
    dry: o.dry,
    swapType: "EXACT_OUTPUT",
    slippageTolerance: QUOTE_SLIPPAGE_BPS,
    originAsset: o.source.assetId,
    depositType: "ORIGIN_CHAIN",
    destinationAsset: o.destinationAssetId,
    amount: o.amountOut.toString(),
    refundTo: o.refundTo,
    refundType: "ORIGIN_CHAIN",
    recipient: o.recipient,
    recipientType: "DESTINATION_CHAIN",
    deadline: new Date(o.now + QUOTE_DEADLINE_MS).toISOString(),
  };
}

/** 1Click's status for a deposit address → the modal's step. "delivered" still needs the balance read on chain. */
export type FundStep = "quote" | "deposit" | "waiting" | "processing" | "delivered" | "arrived" | "refunded" | "failed" | "incomplete" | "expired";
export function stepOf(status: string): FundStep {
  switch (status) {
    case "PENDING_DEPOSIT": return "deposit";
    case "KNOWN_DEPOSIT_TX": return "waiting";
    case "PROCESSING": return "processing";
    case "SUCCESS": return "delivered";
    case "REFUNDED": return "refunded";
    case "FAILED": return "failed";
    case "INCOMPLETE_DEPOSIT": return "incomplete";
    default: return "waiting";
  }
}
export const FINAL_STEPS: FundStep[] = ["arrived", "refunded", "failed", "expired"];

/** One funding, recorded in the browser before anything is sent (re-checked from 1Click by its deposit address). */
export type FundingRecord = {
  id: string; // the deposit address (or "transfer:<position>" for a plain transfer)
  net: Net;
  positionId: number;
  destChain: ChainKey;
  destination: string; // the position (or home) address
  expectOut: string; // wei that must arrive
  balanceBefore: string; // the destination's balance when the funding started
  source: SourceAsset | null; // null: a plain transfer
  depositAddress: string | null;
  amountIn: string | null;
  deadline: string | null;
  sentTx: string | null; // the user's deposit transaction
  step: FundStep;
  createdAt: number;
};
/** May the user still send to this deposit address? Once, and never after the deadline. */
export function canSend(r: FundingRecord, now: number): { ok: boolean; why?: string } {
  if (r.sentTx) return { ok: false, why: "already sent: this deposit address is used once" };
  if (r.deadline && now > Date.parse(r.deadline)) return { ok: false, why: "the quote has expired: ask for a new one" };
  return { ok: true };
}
/** The record after a 1Click status or an on-chain balance check. "arrived" only with the balance on chain. */
export function advance(r: FundingRecord, ev: { status?: string; balanceNow?: bigint; now: number }): FundingRecord {
  if (FINAL_STEPS.includes(r.step)) return r;
  let step = ev.status ? stepOf(ev.status) : r.step;
  const grew = ev.balanceNow !== undefined && ev.balanceNow - BigInt(r.balanceBefore) >= BigInt(r.expectOut);
  if (grew) step = "arrived";
  else if (step === "arrived") step = "delivered"; // never "arrived" on a word alone
  if ((step === "deposit" || step === "quote") && !r.sentTx && r.deadline && ev.now > Date.parse(r.deadline)) step = "expired";
  return { ...r, step };
}
export const FUNDING_KEY = "stead.fundings.v1";
export function loadFundings(raw: string | null): FundingRecord[] {
  try {
    const v = JSON.parse(raw ?? "[]");
    return Array.isArray(v) ? v.filter((x) => x && typeof x.id === "string") : [];
  } catch {
    return [];
  }
}
/** The one funding in flight for a position, if any (a second "Fund" reopens it). */
export const inFlight = (all: FundingRecord[], net: Net, positionId: number) => all.find((r) => r.net === net && r.positionId === positionId && !FINAL_STEPS.includes(r.step));

// ───────────── addresses ─────────────

/** A withdrawal address: 0x + 40 hex; mixed case must carry a valid EIP-55 checksum; never the zero address. */
export function checkAddress(input: string): { ok: true; address: Address } | { ok: false; why: string } {
  const a = input.trim();
  if (!/^0x[0-9a-fA-F]{40}$/.test(a)) return { ok: false, why: "an address is 0x and 40 hexadecimal characters" };
  if (/^0x0{40}$/i.test(a)) return { ok: false, why: "that is the zero address" };
  const sum = getAddress(a.toLowerCase());
  const body = a.slice(2);
  if (/[A-F]/.test(body) && /[a-f]/.test(body) && a !== sum) return { ok: false, why: "the capitals don't match the address's checksum: check it was copied whole" };
  return { ok: true, address: sum };
}

// ───────────── home address transactions (MPC-signed) ─────────────

const erc20 = parseAbi(["function transfer(address,uint256) returns (bool)", "function deposit() payable"]);
export type HomeTxKind = { kind: "native"; to: Address; value: bigint } | { kind: "erc20"; token: Address; to: Address; amount: bigint } | { kind: "wrap"; weth: Address; value: bigint };
/** The EIP-1559 transaction for a home-address action. */
export function homeTx(k: HomeTxKind, o: { chainId: number; nonce: number; gas: bigint; maxFeePerGas: bigint; maxPriorityFeePerGas: bigint }): TransactionSerializableEIP1559 {
  const base = { type: "eip1559" as const, chainId: o.chainId, nonce: o.nonce, gas: o.gas, maxFeePerGas: o.maxFeePerGas, maxPriorityFeePerGas: o.maxPriorityFeePerGas };
  if (k.kind === "native") return { ...base, to: k.to, value: k.value, data: "0x" };
  if (k.kind === "wrap") return { ...base, to: k.weth, value: k.value, data: encodeFunctionData({ abi: erc20, functionName: "deposit" }) };
  return { ...base, to: k.token, value: 0n, data: encodeFunctionData({ abi: erc20, functionName: "transfer", args: [k.to, k.amount] }) };
}
/** The 32-byte payload the MPC network signs for a transaction. */
export const payloadOf = (tx: TransactionSerializableEIP1559): Hex => keccak256(serializeTransaction(tx));
/** The signed transaction, refused unless the MPC signature recovers to the home address. */
export async function signedHomeTx(tx: TransactionSerializableEIP1559, sig: MpcSignature, home: Address): Promise<Hex> {
  const signed = serializeTransaction(tx, evmSignature(sig));
  const from = await recoverTransactionAddress({ serializedTransaction: signed as never });
  if (from.toLowerCase() !== home.toLowerCase()) throw new Error(`the signature belongs to ${from}, not your home address ${home}: not sent`);
  return signed;
}
/** Sending all of the native coin: what's left after this transaction's own gas (and an L1-fee margin on OP-stack chains). */
export function sendAllNative(balance: bigint, gas: bigint, maxFeePerGas: bigint, chain: ChainKey): bigint {
  const l1 = chain === "base" || chain === "optimism" || chain === "base-sepolia" ? 2_000_000_000_000n : 0n; // 0.000002 ETH
  const keep = gas * maxFeePerGas + l1;
  return balance > keep ? balance - keep : 0n;
}
/** The chain's explorer link for an EVM transaction (or "" without one). */
export function evmTxLink(chain: ChainKey, hash: string): string {
  const c = chainByKey(chain);
  return c?.explorer ? `https://${c.explorer.host}/tx/${hash}` : "";
}

/** Health after borrowing `addUnits` more of the debt asset (debt price in Aave base units, 1e8 = $1). */
export function hfAfterBorrow(collateralBase: bigint, debtBase: bigint, ltBps: number, addUnits: bigint, debtPriceBase: bigint, debtDecimals: number): number | null {
  const add = (addUnits * debtPriceBase) / 10n ** BigInt(debtDecimals);
  const debt = debtBase + add;
  if (debt === 0n) return null;
  return Number((collateralBase * BigInt(ltBps)) / 10_000n) / Number(debt);
}
/** The most this screen lets you borrow: what keeps the health at MIN_BORROW_HF (0 when already there). */
export function maxBorrow(collateralBase: bigint, debtBase: bigint, ltBps: number, debtPriceBase: bigint, debtDecimals: number, minHf = MIN_BORROW_HF): bigint {
  try {
    return borrowForHf(collateralBase, debtBase, ltBps, minHf, debtPriceBase, debtDecimals, minHf);
  } catch {
    return 0n;
  }
}

/** Health after withdrawing `units` of collateral (`unitPriceBase`: Aave base units per whole token, 1e8 = $1). */
export function hfAfterWithdraw(collateralBase: bigint, debtBase: bigint, ltBps: number, units: bigint, unitPriceBase: bigint, decimals: number): number | null {
  if (debtBase === 0n) return null;
  const out = (units * unitPriceBase) / 10n ** BigInt(decimals);
  const left = collateralBase > out ? collateralBase - out : 0n;
  return Number((left * BigInt(ltBps)) / 10_000n) / Number(debtBase);
}
/** The most collateral this screen lets you withdraw: all of it without debt, else what keeps health at MIN_BORROW_HF. */
export function maxWithdraw(collateralBase: bigint, debtBase: bigint, ltBps: number, held: bigint, unitPriceBase: bigint, decimals: number, minHf = MIN_BORROW_HF): bigint {
  if (debtBase === 0n) return held;
  const keepBase = (debtBase * BigInt(Math.round(minHf * 1000)) * 10_000n) / 1000n / BigInt(ltBps);
  if (collateralBase <= keepBase || unitPriceBase === 0n) return 0n;
  const units = ((collateralBase - keepBase) * 10n ** BigInt(decimals)) / unitPriceBase;
  const capped = units > held ? held : units;
  return (capped * 999n) / 1000n; // 0.1 % margin: the price moves between reading and signing
}

/** Debt units owed now, rounded up, plus a small margin for the interest that accrues before the repay
 *  lands (0.01 %, at least one unit). `debtBase` in Aave base units; USDC priced at $1 (1e8). */
export function debtUnitsWithMargin(debtBase: bigint, debtPriceBase: bigint, decimals: number): bigint {
  const units = (debtBase * 10n ** BigInt(decimals) + debtPriceBase - 1n) / debtPriceBase;
  const margin = units / 10_000n > 0n ? units / 10_000n : 1n;
  return units + margin;
}
/** What a repay sends from the home address: the shortfall at the position, capped by the home balance.
 *  `ok` is false (with the missing amount) when the home address can't cover a full repay. */
export function repayPlan(wantUnits: bigint, heldAtPosition: bigint, homeUnits: bigint): { send: bigint; ok: boolean; missing: bigint } {
  const short = wantUnits > heldAtPosition ? wantUnits - heldAtPosition : 0n;
  if (short <= homeUnits) return { send: short, ok: true, missing: 0n };
  return { send: homeUnits, ok: false, missing: short - homeUnits };
}
/** Health after repaying `units` of the debt asset (null when the debt is gone). */
export function hfAfterRepay(collateralBase: bigint, debtBase: bigint, ltBps: number, units: bigint, debtPriceBase: bigint, decimals: number): number | null {
  const paid = (units * debtPriceBase) / 10n ** BigInt(decimals);
  if (paid >= debtBase) return null;
  return Number((collateralBase * BigInt(ltBps)) / 10_000n) / Number(debtBase - paid);
}

/** The exact debt (the variable-debt token's balance, in the asset's units) plus the interest margin
 *  (0.01 %, at least one unit). Never derived from the dollar figure: the oracle prices USDC near $1, not at it. */
export function debtWithMargin(debtUnits: bigint): bigint {
  if (debtUnits === 0n) return 0n;
  const margin = debtUnits / 10_000n > 0n ? debtUnits / 10_000n : 1n;
  return debtUnits + margin;
}
