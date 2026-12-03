// The mover against the real world: the steward's home signs through NEAR's MPC network on each EVM
// chain (as its own NEAR account), NEAR tokens move from its NEAR account, and the venue takes the
// deposits: 1Click on mainnet, Tidepool on testnet when the steward is set to use it.
// The move log (logs/moves-<steward>.jsonl) is the idempotency record and the daily spend ledger.
import { appendFileSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { Address } from "viem";
import { REPO, cfg } from "./config.js";
import { call, viewAt, TGAS } from "./near.js";
import { erc20Abi, mpcHomeWallet, write } from "./fork.js";
import { onOf } from "./chain.js";
import { assetByKey, WETH_ABI, type Asset, type AssetKey, type TreasuryChain } from "./treasury.js";
import { quote } from "./quoter.js";
import { venueFor, type Venue } from "./venue.js";
import { ctxOf, realReads } from "./treasuryio.js";
import type { MoveDeps, MoveRecord, Who } from "./mover.js";

const STORAGE_YOCTO = 1_250_000_000_000_000_000_000n; // a NEP-141 token's storage minimum

export function moveLog(steward: string) {
  const file = join(REPO, "stewards", "logs", `moves-${steward}.jsonl`);
  const recs = new Map<string, MoveRecord>();
  if (existsSync(file))
    for (const line of readFileSync(file, "utf8").split("\n"))
      try {
        const r = JSON.parse(line) as MoveRecord;
        recs.set(r.key, r);
      } catch {
        /* a torn last line */
      }
  return {
    get: (k: string) => recs.get(k),
    all: () => [...recs.values()],
    put(r: MoveRecord) {
      recs.set(r.key, r);
      mkdirSync(join(REPO, "stewards", "logs"), { recursive: true });
      appendFileSync(file, JSON.stringify(r) + "\n");
    },
    /** USD deposited today (UTC), once per move, refunds included (conservative). */
    spentToday(now = Date.now()) {
      const day = new Date(now).toISOString().slice(0, 10);
      return [...recs.values()].filter((r) => r.depositTx && r.at.slice(0, 10) === day).reduce((s, r) => s + (r.usd ?? 0), 0);
    },
  };
}

type EvmChain = Exclude<TreasuryChain, "near">;

export function realMoveDeps(who: Who, venue: Venue | null = venueFor(cfg.nearNetwork === "mainnet" ? "mainnet" : "testnet")): MoveDeps {
  const network = cfg.nearNetwork === "mainnet" ? "mainnet" : "testnet";
  const api = venue?.api ?? "";
  const log = moveLog(who.name);
  const home = (chain: TreasuryChain) => {
    const c = ctxOf(chain as EvmChain);
    return { w: mpcHomeWallet(who.near, who.home, onOf(c)), c };
  };
  return {
    liveQuote: (q) => quote({ ...q, live: true, venue: venue ?? undefined }),
    unwrap: async (chain, units) => {
      const { w, c } = home(chain);
      const weth = assetByKey(`${chain}:WETH` as AssetKey, network)!.token as Address;
      return write(w, weth, WETH_ABI, "withdraw", [units], undefined, undefined, onOf(c));
    },
    sendNative: async (chain, to, units) => {
      const { w, c } = home(chain);
      const h = await w.sendTransaction({ to, value: units, account: w.account!, chain: c.chain });
      const r = await c.pub.waitForTransactionReceipt({ hash: h });
      if (r.status !== "success") throw new Error(`deposit reverted (${h})`);
      return h;
    },
    sendErc20: async (chain, token, to, units) => {
      const { w, c } = home(chain);
      return write(w, token, erc20Abi, "transfer", [to, units], undefined, undefined, onOf(c));
    },
    sendNep141: async (contract, to, units) => {
      const reg = await viewAt<unknown>(contract, "storage_balance_of", { account_id: to }).catch(() => null);
      if (!reg) await call(who.near, "storage_deposit", { account_id: to, registration_only: true }, { contract, deposit: STORAGE_YOCTO, gas: 30n * TGAS });
      return (await call(who.near, "ft_transfer", { receiver_id: to, amount: units.toString(), memo: "stead steward capital" }, { contract, deposit: 1n, gas: 30n * TGAS })).hash;
    },
    submit: async (depositAddress, txHash) => {
      await fetch(`${api}/deposit/submit`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ txHash, depositAddress, ...(depositAddress.startsWith("0x") ? {} : { nearSenderAccount: who.near }) }), signal: AbortSignal.timeout(10_000) });
    },
    status: async (depositAddress) => {
      const r = await fetch(`${api}/status?depositAddress=${depositAddress}`, { signal: AbortSignal.timeout(10_000) });
      const j = (await r.json()) as { status?: string; swapDetails?: { destinationChainTxHashes?: { hash: string }[] } };
      return { status: j.status ?? "UNKNOWN", txs: (j.swapDetails?.destinationChainTxHashes ?? []).map((t) => t.hash) };
    },
    held: async (k: AssetKey) => {
      const a = assetByKey(k, network) as Asset;
      if (a.chain === "near") return realReads.nep141(a.token!, who.near);
      return a.kind === "native" ? realReads.native(a.chain, who.home) : realReads.erc20(a.chain, a.token as Address, who.home);
    },
    log,
    spentTodayUsd: () => log.spentToday(),
    addSpentUsd: () => undefined, // the move log already counts a deposited move
    sleep: (ms) => new Promise((ok) => setTimeout(ok, ms)),
    now: () => Date.now(),
    network,
    venue: venue?.name ?? null,
  };
}
