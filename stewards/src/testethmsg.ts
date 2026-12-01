// The "Get test ETH" message a NEAR wallet signs (NEP-413), shared by the page and the demo runner.
export const TESTETH_RECIPIENT = "usestead.xyz";
export const testEthMessage = (chain: string, account: string, atMs: number) => `Stead: send test ETH on ${chain} to the home address of ${account} (${atMs})`;
