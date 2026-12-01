// Long-running steward bot: npm run steward -- <patient|swift|deep|pool|hedged>
//   one market (as before): STEAD_EVM=<chain> STEAD_MARKET_ID=<id>
//   every market of the contract, each on its own chain: STEAD_MARKETS=all (or a list such as 0,1)
import { STEWARDS, cfg, evmOfChain, type StewardName } from "../src/config.js";
import { Steward } from "../src/steward.js";
import { DEMO_LABEL, log } from "../src/log.js";
import { view, viewReport } from "../src/near.js";
import { chainContext } from "../src/chain.js";
import { MultiKeeper, listMarkets, selectMarkets } from "../src/multikeeper.js";

const name = process.argv[2] as StewardName;
if (!STEWARDS.includes(name)) throw new Error(`usage: npm run steward -- <${STEWARDS.join("|")}>`);
log(name, `starting ${DEMO_LABEL}`);
const busyMs = Number(process.env.STEWARD_INTERVAL_MS ?? 2000);

if (!process.env.STEAD_MARKETS) {
  const s = new Steward(name);
  process.on("SIGINT", () => s.stop());
  process.on("SIGTERM", () => s.stop());
  await s.run(busyMs);
} else {
  let running = true;
  process.on("SIGINT", () => (running = false));
  process.on("SIGTERM", () => (running = false));
  const idleMs = Number(process.env.STEWARD_IDLE_INTERVAL_MS ?? busyMs);
  const stewards = new Map<number, Steward>();
  const multi = new MultiKeeper(stewards, busyMs, (id, e, n) => log(name, `market ${id}: pass failed${n > 1 ? ` (${n} in a row, backing off)` : ""}: ${e.message.split("\n")[0].slice(0, 160)}`));
  let registered = false;
  const refresh = async () => {
    const all = await listMarkets((id) => view<{ chain_id: number } | null>("get_market", { market_id: id }));
    for (const m of selectMarkets(all, process.env.STEAD_MARKETS)) {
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
  let refreshedAt = Date.now(), statsAt = Date.now();
  while (running) {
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
    await new Promise((r) => setTimeout(r, busy ? busyMs : idleMs));
  }
}
