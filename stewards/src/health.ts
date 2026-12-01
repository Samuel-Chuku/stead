// What needs a person's attention, from a few cheap reads: the demo reserves and the stewards' gas,
// the reporters' NEAR, the demo runners (answering, paused, a run stuck on one step), and OutLayer
// (verified reads failing in a row). Pure: the reads are done by scripts/health.ts.

export type Level = "warn" | "down";
export type Alert = { key: string; level: Level; text: string };

export type HealthReads = {
  /** ETH balances that must stay above a floor (reserves, steward gas). */
  eth: { name: string; chain: string; wei: bigint | null; floorWei: bigint }[];
  /** NEAR balances (yocto) that must stay above a floor (reporters). */
  near: { account: string; yocto: bigint | null; floorYocto: bigint }[];
  /** Demo runners: null when the runner didn't answer. */
  runners: { chain: string; status: { paused: boolean; slots: { run: { step: string; stepAt?: number; startedAt: number } | null }[] } | null }[];
  /** The latest verified reads per reporter, newest first: true = OutLayer delivered, false = execution failed. */
  outlayer: { reporter: string; recent: boolean[] }[];
};

export const STUCK_MS = 20 * 60_000;
export const OUTLAYER_FAILS = 3;
const eth = (w: bigint) => (Number(w) / 1e18).toFixed(4);
const near = (y: bigint) => (Number(y / 10n ** 21n) / 1000).toFixed(1);

export function alertsFrom(r: HealthReads, now: number): Alert[] {
  const out: Alert[] = [];
  for (const b of r.eth) {
    if (b.wei === null) out.push({ key: `eth:${b.chain}:${b.name}`, level: "warn", text: `${b.name} on ${b.chain}: balance unreadable` });
    else if (b.wei < b.floorWei) out.push({ key: `eth:${b.chain}:${b.name}`, level: "warn", text: `${b.name} on ${b.chain} holds ${eth(b.wei)} ETH, under ${eth(b.floorWei)}: refill it` });
  }
  for (const a of r.near) {
    if (a.yocto === null) out.push({ key: `near:${a.account}`, level: "warn", text: `${a.account}: NEAR balance unreadable` });
    else if (a.yocto < a.floorYocto) out.push({ key: `near:${a.account}`, level: "warn", text: `${a.account} holds ${near(a.yocto)} NEAR, under ${near(a.floorYocto)}: top it up` });
  }
  for (const x of r.runners) {
    if (!x.status) {
      out.push({ key: `runner:${x.chain}`, level: "down", text: `the ${x.chain} demo runner isn't answering` });
      continue;
    }
    if (x.status.paused) out.push({ key: `runner:${x.chain}:paused`, level: "warn", text: `the ${x.chain} demo is paused: its test funds are low` });
    x.status.slots.forEach((s, i) => {
      const since = s.run ? s.run.stepAt ?? s.run.startedAt : null;
      if (s.run && since !== null && now - since > STUCK_MS) out.push({ key: `runner:${x.chain}:stuck:${i}`, level: "warn", text: `the ${x.chain} demo's slot ${i} has been on "${s.run.step}" for ${Math.round((now - since) / 60_000)} min` });
    });
  }
  for (const o of r.outlayer) {
    const fails = o.recent.findIndex((ok) => ok);
    const run = fails === -1 ? o.recent.length : fails;
    if (run >= OUTLAYER_FAILS) out.push({ key: `outlayer:${o.reporter}`, level: "warn", text: `OutLayer: the last ${run} verified reads for ${o.reporter} failed (proofs slow or down; the keepers keep retrying)` });
  }
  return out;
}

/** What changed since the last check: alerts to send, and keys that cleared. */
export function diffAlerts(prev: string[], now: Alert[]): { raised: Alert[]; cleared: string[] } {
  const keys = new Set(now.map((a) => a.key));
  return { raised: now.filter((a) => !prev.includes(a.key)), cleared: prev.filter((k) => !keys.has(k)) };
}

/** The one line the site shows. */
export function summaryLine(alerts: Alert[]): { level: "ok" | Level; text: string } {
  if (!alerts.length) return { level: "ok", text: "All systems normal" };
  const level: Level = alerts.some((a) => a.level === "down") ? "down" : "warn";
  if (alerts.some((a) => a.key.startsWith("outlayer:"))) return { level, text: "Proofs are slow right now" };
  if (alerts.some((a) => a.key.startsWith("runner:"))) return { level, text: "A demo needs attention" };
  return { level, text: `${alerts.length} item${alerts.length === 1 ? "" : "s"} need attention` };
}
