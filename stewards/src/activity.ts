// Which positions a contract's newest transactions touched, so the feed re-reads exactly those
// (a closed position that is used again shows within one refresh). The list comes from NearBlocks
// (methods, no arguments); each new transaction's arguments from a NEAR node. If more arrived than
// one page shows, or a transaction can't be read, every position is re-read once ("all").
export type TxItem = { tx: string; signer: string; tsNs: string; method: string; ok: boolean };

/** Methods that never name a position and change nothing a position row shows (a claim moving to
 *  another owner after its rescue ended changes nothing that is still owed). */
const NO_POSITION = new Set(["register_steward", "set_evm_payout", "register_home", "storage_deposit", "set_params", "set_limits", "set_role", "set_paused", "add_market", "set_market_ext", "set_verify_config", "nft_transfer"]);
export const PAGE = 25;

export class ActivityWatch {
  private lastTs?: bigint;
  private lastTxs = new Set<string>();
  constructor(readonly contract: string) {}

  /** `list`: the newest transactions to the contract, newest first (one page). `args`: a transaction's
   *  call arguments, or null if it can't be read. `positionOfRescue`: for arguments naming a rescue. */
  async touched(
    list: () => Promise<TxItem[]>,
    args: (tx: string, signer: string) => Promise<Record<string, unknown> | null>,
    positionOfRescue: (id: number) => number | undefined,
  ): Promise<Set<number> | "all"> {
    const items = await list();
    const out = new Set<number>();
    if (!items.length) return out;
    const newest = BigInt(items[0].tsNs);
    // first look: remember where we are (the first refresh reads every position anyway)
    if (this.lastTs === undefined) {
      this.lastTs = newest;
      this.lastTxs = new Set(items.filter((i) => BigInt(i.tsNs) === newest).map((i) => i.tx));
      return out;
    }
    const fresh = items.filter((i) => BigInt(i.tsNs) > this.lastTs! || (BigInt(i.tsNs) === this.lastTs && !this.lastTxs.has(i.tx)));
    const overflow = fresh.length >= PAGE; // more may have arrived than one page shows
    this.lastTxs = new Set(items.filter((i) => BigInt(i.tsNs) === newest).map((i) => i.tx));
    this.lastTs = newest;
    if (overflow) return "all";
    for (const i of fresh) {
      if (!i.ok || NO_POSITION.has(i.method)) continue;
      const a = await args(i.tx, i.signer).catch(() => null);
      if (!a) return "all";
      if (typeof a.position_id === "number") out.add(a.position_id);
      else if (typeof a.rescue_id === "number") {
        const p = positionOfRescue(a.rescue_id);
        if (p === undefined) return "all";
        out.add(p);
      }
      // anything else (a new position, a bid without a position): new ids and live rescues are read anyway
    }
    return out;
  }
}
