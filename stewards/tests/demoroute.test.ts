// The feed sends each public /demo/ request to the right chain's runner, and nothing else through.
import { describe, expect, it } from "vitest";
import { demoRoute, parseRunners } from "../src/demoroute.js";

const R = parseRunners("base-sepolia=http://demo-base:8789/, arbitrum-sepolia=http://demo-arb:8789, bad, x=ftp://no");
describe("demo routing", () => {
  it("parses the runner list, dropping malformed entries", () => {
    expect(R).toEqual({ "base-sepolia": "http://demo-base:8789", "arbitrum-sepolia": "http://demo-arb:8789" });
  });
  it("Sepolia keeps its paths", () => {
    expect(demoRoute("/demo/status", "http://demo:8789", R)).toEqual({ base: "http://demo:8789", path: "/demo/status" });
  });
  it("a chain's path reaches only that chain's runner, as the plain endpoint", () => {
    expect(demoRoute("/demo/base-sepolia/start", "http://demo:8789", R)).toEqual({ base: "http://demo-base:8789", path: "/demo/start" });
    expect(demoRoute("/demo/arbitrum-sepolia/testeth", "http://demo:8789", R)).toEqual({ base: "http://demo-arb:8789", path: "/demo/testeth" });
  });
  it("an unknown chain or endpoint is not found", () => {
    expect(demoRoute("/demo/optimism-sepolia/start", "http://demo:8789", R)).toBeNull();
    // Sepolia is the default runner: a steward on the Sepolia market asks /demo/sepolia/testeth
    expect(demoRoute("/demo/sepolia/testeth", "http://demo:8789", R)).toEqual({ base: "http://demo:8789", path: "/demo/testeth" });
    expect(demoRoute("/demo/sepolia/nothing", "http://demo:8789", R)).toBeNull();
    expect(demoRoute("/demo/base-sepolia/admin", "http://demo:8789", R)).toBeNull();
    expect(demoRoute("/demo/admin", "http://demo:8789", R)).toBeNull();
    expect(demoRoute("/demo/base-sepolia/../start", "http://demo:8789", R)).toBeNull();
  });
});
