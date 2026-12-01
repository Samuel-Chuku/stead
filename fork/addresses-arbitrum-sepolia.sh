# Aave V3 Arbitrum Sepolia addresses. Pool, gateway, WETH, aWETH and USDC: bgd-labs aave-address-book
# (AaveV3ArbitrumSepolia.sol); the AddressesProvider and oracle were read from the Pool on chain
# (POOL_REVISION() = 3) and the gateway's getWETHAddress() equals WETH, 2026-11-30. WETH here is
# Aave's own test WETH (the one its gateway wraps into), not the chain's canonical WETH.
export AAVE_POOL=0xBfC91D59fdAA134A4ED45f7B584cAf96D7792Eff
export AAVE_POOL_ADDRESSES_PROVIDER=0xB25a5D144626a0D488e52AE717A051a2E9997076
export AAVE_ORACLE=0xEf95A6B9e88Bd509Fd67BA741cf2b263DaC65c00
export AAVE_WETH_GATEWAY=0x20040a64612555042335926d72B4E5F667a67fA1
export WETH=0x1dF462e2712496373A347f8ad10802a5E95f053D
export A_WETH=0xf5f17EbE81E516Dc7cB38D61908EC252F150CE60
export USDC=0x75faf114eafb1BDbe2F0316DF893fd58CE46AA4d
export FORK_ADMIN=0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266
