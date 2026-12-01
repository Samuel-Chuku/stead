// One line about a recorded rescue, for lists that pick a recording before loading it (the site's
// replay picker, the live feed's recordings index): where it ran, how it ended, who won, how much
// collateral the stewards supplied (in $ at the price the auction opened at) and at what premiums.
import type { RescueLog, StewardId } from "./rescuelog.js";

export type RecordingSummary = {
  outcome: string;
  openedAtMs: number;
  chain: string;
  /** The winners, in the order they won (lowest premium first). */
  stewards: StewardId[];
  /** Collateral the winners supplied, in $ at the opening price; null when no price was recorded. */
  topupUsd: number | null;
  /** The winning premiums, lowest and highest, in bps; null when no auction closed with winners. */
  bps: [number, number] | null;
};

type Ev = RescueLog["events"][number];

export function summarizeRecording(log: Pick<RescueLog, "outcome" | "openedAtMs" | "evmChain" | "atOpen" | "events">): RecordingSummary {
  const events: Ev[] = log.events ?? [];
  const close = events.find((e): e is Extract<Ev, { kind: "AUCTION_CLOSE" }> => e.kind === "AUCTION_CLOSE");
  const winners = close?.winners ?? [];
  const sent = events.filter((e): e is Extract<Ev, { kind: "TOPUP_SENT" }> => e.kind === "TOPUP_SENT");
  // what was supplied when the chain shows it; else what the winners took on at the close
  const amounts = sent.length ? sent.map((e) => Number(e.amount)) : winners.map((w) => Number(w.amount));
  const units = amounts.reduce((a, b) => a + (Number.isFinite(b) ? b : 0), 0);
  const price = log.atOpen?.priceUsd;
  const stewards = winners.length ? winners.map((w) => w.steward) : [...new Set(sent.map((e) => e.steward))];
  const bps = winners.map((w) => w.bps);
  return {
    outcome: log.outcome ?? "",
    openedAtMs: log.openedAtMs ?? 0,
    chain: log.evmChain ?? "",
    stewards,
    topupUsd: price && units > 0 ? Math.round(units * price * 100) / 100 : null,
    bps: bps.length ? [Math.min(...bps), Math.max(...bps)] : null,
  };
}
