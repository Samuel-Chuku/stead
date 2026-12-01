// Long-running keeper (reporter + relayer + housekeeping): npm run keeper
//   one market (as before): STEAD_EVM=<chain> STEAD_MARKET_ID=<id>
//   every market of the contract on its own chain: STEAD_MARKETS=all (or a list such as 0,1)
import { Keeper } from "../src/keeper.js";
import { DEMO_LABEL, log } from "../src/log.js";
import { cfg, evmOfChain } from "../src/config.js";
import { view, viewReport } from "../src/near.js";
import { chainContext } from "../src/chain.js";
import { MultiKeeper, listMarkets, selectMarkets } from "../src/multikeeper.js";

const interval = Number(process.env.KEEPER_INTERVAL_MS ?? 3000);
log("keeper", `starting ${DEMO_LABEL}`);

if (!process.env.STEAD_MARKETS) {
  const k = new Keeper();
  process.on("SIGINT", () => k.stop());
  process.on("SIGTERM", () => k.stop());
  await k.run(interval);
} else {
  let running = true;
  process.on("SIGINT", () => (running = false));
  process.on("SIGTERM", () => (running = false));
  const multi = new MultiKeeper(new Map(), interval, (id, e, n) => log("keeper", `market ${id}: pass failed${n > 1 ? ` (${n} in a row, backing off)` : ""}: ${e.message.split("\n")[0].slice(0, 160)}`));
  /** Read the contract's markets; add a keeper for each new one this process serves. */
  const refresh = async () => {
    const all = await listMarkets((id) => view<{ chain_id: number } | null>("get_market", { market_id: id }));
    for (const m of selectMarkets(all, process.env.STEAD_MARKETS)) {
      if (multi.keepers.has(m.id)) continue;
      const evm = evmOfChain(m.chainId);
      if (!evm || evm === "fork") {
        log("keeper", `market ${m.id}: chain ${m.chainId} is not one the bots serve: skipped`);
        continue;
      }
      const k = new Keeper(cfg.reporter, chainContext(evm, m.chainId, m.id));
      await k.loadGas().catch((e) => log("keeper", `market ${m.id}: gas cap not read (${(e as Error).message}); using ${k.gas.gas_limit}`));
      multi.keepers.set(m.id, k);
      log("keeper", `market ${m.id}: serving ${evm} (chain ${m.chainId})${k.x.realFunds ? " · REAL FUNDS" : ""}`);
    }
  };
  await refresh();
  let refreshedAt = Date.now(), statsAt = Date.now();
  while (running) {
    await multi.pass();
    if (Date.now() - refreshedAt >= 10 * 60_000) {
      refreshedAt = Date.now();
      await refresh().catch((e) => log("keeper", `market list not refreshed: ${(e as Error).message}`));
    }
    if (Date.now() - statsAt >= 10 * 60_000) {
      log("keeper", `${viewReport(Date.now() - statsAt)} · markets ${[...multi.keepers.keys()].join(", ")}`);
      statsAt = Date.now();
    }
    await new Promise((r) => setTimeout(r, interval));
  }
}
