// Where a steward's NEAR Intents moves go. Mainnet: always 1Click (real funds; nothing can redirect it).
// Testnet: NEAR Intents has no official testnet, so testnet moves go to Tidepool, a community-run,
// 1Click-compatible testnet (one maker, custodial test bridges), and only when the steward is set to
// (STEWARD_INTENTS_VENUE=tidepool). Without it, nothing moves on testnet.
import { setting } from "./config.js";
import { ONECLICK } from "./quoter.js";
import type { Asset } from "./treasury.js";

export type VenueName = "1click" | "tidepool";
export interface Venue {
  name: VenueName;
  /** The 1Click v0 base URL. */
  api: string;
  /** How a move is labelled in logs and on the board. */
  label: string;
  /** The asset's id there; undefined when the venue has no route for it. */
  idOf(a: Asset): string | undefined;
}

export const TIDEPOOL_API = process.env.TIDEPOOL_API || "https://www.usetidepool.tech/v0";
/** Tidepool's per-swap cap on native ETH (Base, Arbitrum and Ethereum Sepolia). */
export const TIDEPOOL_NATIVE_CAP = 6_000_000_000_000_000n;
/** The most a Tidepool move asks to deliver: its 0.006 cap is on what is sent, and sending pays the
 *  venue's cost (about 1.3 %) on top of what arrives. */
export const TIDEPOOL_MAX_OUT = (TIDEPOOL_NATIVE_CAP * 97n) / 100n - 20_000_000_000_000n;
export const TIDEPOOL_LABEL = "NEAR Intents · testnet via Tidepool";
/** The tooltip for the label: what the venue is, and what it isn't. */
export const TIDEPOOL_NOTE = "Tidepool: a community-run NEAR Intents testnet. One maker, custodial test bridges, test tokens only.";

export const ONECLICK_VENUE: Venue = { name: "1click", api: ONECLICK, label: "NEAR Intents", idOf: (a) => a.oneClick };
export const TIDEPOOL_VENUE: Venue = { name: "tidepool", api: TIDEPOOL_API, label: TIDEPOOL_LABEL, idOf: (a) => a.tidepool };

/** Whether a steward bids with, and brings, money from its other holdings (STEWARD_TREASURY=live):
 *  mainnet only with real funds (through 1Click); testnet only through Tidepool. */
export function treasuryLiveFor(mode: string | undefined, network: "mainnet" | "testnet", realFunds: boolean, choice: string | undefined): boolean {
  if (mode !== "live") return false;
  return network === "mainnet" ? realFunds : venueFor("testnet", choice)?.name === "tidepool";
}

/** The venue for a network: mainnet is always 1Click, whatever the setting; testnet is Tidepool only
 *  when chosen, else none (nothing moves). */
export function venueFor(network: "mainnet" | "testnet", choice: string | undefined = setting("STEWARD_INTENTS_VENUE")): Venue | null {
  if (network === "mainnet") return ONECLICK_VENUE;
  return choice === "tidepool" ? TIDEPOOL_VENUE : null;
}
