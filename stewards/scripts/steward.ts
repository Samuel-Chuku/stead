// Long-running steward bot: npm run steward -- <patient|swift|deep|pool|hedged>
//   one market (as before): STEAD_EVM=<chain> STEAD_MARKET_ID=<id>
//   every market of the contract, each on its own chain: STEAD_MARKETS=all (or a list such as 0,1)
import { STEWARDS, cfg, evmOfChain, setting, stewardAccount, type StewardName } from "../src/config.js";
import { deriveHome, mpcAccount } from "../src/mpcsign.js";
import { askTestEth, reporter } from "../src/swarmrun.js";
import { Steward } from "../src/steward.js";
import { DEMO_LABEL, log } from "../src/log.js";
import { view, viewReport } from "../src/near.js";
import { chainContext } from "../src/chain.js";
import { MultiKeeper, listMarkets, selectMarkets } from "../src/multikeeper.js";
import { describeOutcome, rebalancerFor } from "../src/rebalanceio.js";
import { treasuryChainOf } from "../src/treasuryio.js";
import { TIDEPOOL_LABEL } from "../src/venue.js";
import type { Rebalancer } from "../src/rebalance.js";
import type { TreasuryChain } from "../src/treasury.js";

// the strategy: the first argument, or STEWARD_STRATEGY (a swarm steward's .env names it)
const name = (process.argv[2] ?? setting("STEWARD_STRATEGY")) as StewardName;
if (!STEWARDS.includes(name)) throw new Error(`usage: npm run steward -- <${STEWARDS.join("|")}> (or STEWARD_STRATEGY in .env)`);
// MPC signing without a home address in .env: derive it (the same view the steward re-checks at start)
if (setting("STEWARD_SIGNER") === "mpc" && !setting(`STEWARD_${name.toUpperCase()}_HOME`) && !setting("STEWARD_HOME")) {
  const acct = setting("STEWARD_ACCOUNT") ?? stewardAccount(name);
  process.env.STEWARD_HOME = await deriveHome(acct, mpcAccount(cfg.nearNetwork as "mainnet" | "testnet"));
  log(name, `home address ${process.env.STEWARD_HOME} (derived from ${acct} by NEAR's MPC contract)`);
}
log(name, `starting ${DEMO_LABEL}`);
const busyMs = Number(setting("STEWARD_INTERVAL_MS") ?? 2000);

const DAY_MS = 86_400_000;
const markets = setting("STEAD_MARKETS");
if (!markets) {
  const s = new Steward(name);
  process.on("SIGINT", () => s.stop());
  process.on("SIGTERM", () => s.stop());
  // the status report and the daily test ETH run beside the steward's own loop
  const report = reporter(name, s.account, () => ({ strategy: name, settings: { ...s.settings }, markets: [s.x.marketId], ...(s.signer === "key" ? { wallet: s.evm.address } : {}) }));
  const timer = setInterval(report, 15_000);
  timer.unref();
  void askTestEth(name, s.account, [s.x.chainId]);
  setInterval(() => void askTestEth(name, s.account, [s.x.chainId]), DAY_MS).unref();
  report();
  await s.run(busyMs);
} else {
  let running = true;
  process.on("SIGINT", () => (running = false));
  process.on("SIGTERM", () => (running = false));
  const idleMs = Number(setting("STEWARD_IDLE_INTERVAL_MS") ?? busyMs);
  const stewards = new Map<number, Steward>();
  const multi = new MultiKeeper(stewards, busyMs, (id, e, n) => log(name, `market ${id}: pass failed${n > 1 ? ` (${n} in a row, backing off)` : ""}: ${e.message.split("\n")[0].slice(0, 160)}`));
  let registered = false;
  const refresh = async () => {
    const all = await listMarkets((id) => view<{ chain_id: number } | null>("get_market", { market_id: id }));
    for (const m of selectMarkets(all, markets)) {
      if (stewards.has(m.id)) continue;
      const evm = evmOfChain(m.chainId);
      if (!evm || evm === "fork") {
        log(name, `market ${m.id}: chain ${m.chainId} is not one the bots serve: skipped`);
        continue;
      }
      const s = new Steward(name, chainContext(evm, m.chainId, m.id));
      // one registration for the contract (a steward is registered once, for every market)
      if (!registered) {
        const st = await s.ensureRegistered();
        registered = true;
        if (st === "removed") log(name, `${s.account} was removed by the owner: no new bids on any market`);
      }
      stewards.set(m.id, s);
      log(name, `market ${m.id}: watching ${evm} (chain ${m.chainId})${s.x.realFunds ? " · REAL FUNDS" : ""} · wallet ${s.evm.address}`);
    }
  };
  for (;;) {
    try {
      await refresh();
      break;
    } catch (e) {
      log(name, `start-up failed: ${(e as Error).message}; retrying in 30 s`);
      await new Promise((r) => setTimeout(r, 30_000));
    }
  }
  let refreshedAt = Date.now(), statsAt = Date.now(), testEthAt = 0;
  const first = () => [...stewards.values()][0];
  // between rescues, keep ETH on every chain it serves (testnet, through Tidepool; off unless set)
  let rebalancer: Rebalancer | null = null;
  if (first()) {
    const chains = [...new Set([...stewards.values()].map((s) => treasuryChainOf(s.x.evm)).filter((c): c is TreasuryChain => !!c))];
    rebalancer = rebalancerFor(name, first()!.account, first()!.evm.address, chains);
  }
  const report = reporter(name, first()?.account ?? "", () => ({ strategy: name, settings: { ...(first()?.settings ?? {}) }, markets: [...stewards.keys()], ...(first()?.signer === "key" ? { wallet: first()!.evm.address } : {}), ...(rebalancer ? { moves: rebalancer.recent() } : {}) }));
  while (running) {
    if (first()) {
      report();
      if (Date.now() - testEthAt >= DAY_MS) {
        testEthAt = Date.now();
        void askTestEth(name, first()!.account, [...stewards.values()].map((s) => s.x.chainId));
      }
    }
    await multi.pass();
    // one AI tuning per steward, not per market: the first market's steward asks (on its own 6-hour
    // schedule), every market uses the settings it holds
    const [lead, ...rest] = [...stewards.values()];
    lead?.maybeAdjust();
    for (const s of rest) s.settings = lead.settings;
    if (Date.now() - refreshedAt >= 10 * 60_000) {
      refreshedAt = Date.now();
      await refresh().catch((e) => log(name, `market list not refreshed: ${(e as Error).message}`));
    }
    if (Date.now() - statsAt >= 10 * 60_000) {
      log(name, `${viewReport(Date.now() - statsAt)} · markets ${[...stewards.keys()].join(", ")}`);
      statsAt = Date.now();
    }
    const busy = [...stewards.values()].some((s) => s.isBusy);
    if (rebalancer)
      void rebalancer
        .maybe(Date.now(), busy)
        .then((o) => {
          const line = describeOutcome(o, TIDEPOOL_LABEL);
          if (line) log(name, line);
        })
        .catch((e) => log(name, `rebalance: ${(e as Error).message.split("\n")[0].slice(0, 160)}`));
    await new Promise((r) => setTimeout(r, busy ? busyMs : idleMs));
  }
}
