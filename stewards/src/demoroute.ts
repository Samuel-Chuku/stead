// Which demo runner a public /demo/ request goes to. One runner per testnet chain: Sepolia answers
// /demo/<endpoint> as it always has; another chain answers /demo/<chain>/<endpoint>. Only the listed
// endpoints pass; anything else is not found.

export const DEMO_ENDPOINTS = ["/demo/start", "/demo/status", "/demo/try", "/demo/faucet", "/demo/sponsor", "/demo/receipts", "/demo/testeth"] as const;

/** "base-sepolia=http://demo-base:8789,arbitrum-sepolia=http://demo-arb:8789" → a map. */
export function parseRunners(spec: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const part of spec.split(",").map((s) => s.trim()).filter(Boolean)) {
    const i = part.indexOf("=");
    if (i < 1) continue;
    const chain = part.slice(0, i).trim();
    const url = part.slice(i + 1).trim();
    if (/^[a-z][a-z-]*$/.test(chain) && /^https?:\/\//.test(url)) out[chain] = url.replace(/\/$/, "");
  }
  return out;
}

/** The runner and the path it is asked for, or null (not found). `fallback` is the Sepolia runner. */
export function demoRoute(path: string, fallback: string, runners: Record<string, string>): { base: string; path: string } | null {
  const m = /^\/demo\/([a-z][a-z-]*)(\/[a-z]+)$/.exec(path);
  // Sepolia's runner is the default one: /demo/sepolia/<endpoint> is the same as /demo/<endpoint>
  if (m && m[1] === "sepolia" && !runners.sepolia) return (DEMO_ENDPOINTS as readonly string[]).includes(`/demo${m[2]}`) && fallback ? { base: fallback, path: `/demo${m[2]}` } : null;
  if (m && runners[m[1]]) {
    const p = `/demo${m[2]}`;
    return (DEMO_ENDPOINTS as readonly string[]).includes(p) ? { base: runners[m[1]], path: p } : null;
  }
  if ((DEMO_ENDPOINTS as readonly string[]).includes(path) && fallback) return { base: fallback, path };
  return null;
}
