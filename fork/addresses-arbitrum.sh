# Aave V3 Arbitrum One addresses. Pool, gateway, WETH, aWETH and USDC: bgd-labs aave-address-book
# (AaveV3Arbitrum.sol); the AddressesProvider and oracle were read from the Pool on chain
# (Pool.ADDRESSES_PROVIDER(), provider.getPriceOracle(); POOL_REVISION() = 12) and the gateway's
# getWETHAddress() equals WETH, 2026-11-30. Public data.
export AAVE_POOL=0x794a61358D6845594F94dc1DB02A252b5b4814aD
export AAVE_POOL_ADDRESSES_PROVIDER=0xa97684ead0e402dC232d5A977953DF7ECBaB3CDb
export AAVE_ORACLE=0xb56c2F0B653B2e0b10C9b928C8580Ac5Df02C7C7
# Aave's WETH gateway on Arbitrum (native ETH in and out)
export AAVE_WETH_GATEWAY=0x5283BEcEd7ADF6D003225C13896E536f2D4264FF
# no faucet on mainnet: wallets are funded by hand
export WETH=0x82aF49447D8a07e3bd95BD0d56f35241523fBab1
export A_WETH=0xe50fA9b3c56FfB159cB0FCA61F5c9D750e8128c8
export USDC=0xaf88d065e77c8cC2239327C5EDb3A432268e5831
# anvil dev account #0: public, well-known test account; only ever used on a local copy
export FORK_ADMIN=0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266
