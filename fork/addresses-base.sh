# Aave V3 Base addresses. Pool: bgd-labs aave-address-book (AaveV3Base.sol); the AddressesProvider and
# oracle were read from the Pool on chain (Pool.ADDRESSES_PROVIDER(), provider.getPriceOracle();
# POOL_REVISION() = 12), 2026-11-28. Public data.
export AAVE_POOL=0xA238Dd80C259a72e81d7e4664a9801593F98d1c5
export AAVE_POOL_ADDRESSES_PROVIDER=0xe20fCBdBfFC4Dd138cE8b2E6FBb6CB49777ad64D
export AAVE_ORACLE=0x2Cc0Fc26eD4563A5ce5e8bdcfe1A2878676Ae156
# Aave's WETH gateway on Base (native ETH in and out)
export AAVE_WETH_GATEWAY=0xa0d9C1E9E48Ca30c8d8C3B5D69FF5dc1f6DFfC24
# no faucet on mainnet: wallets are funded by hand
export WETH=0x4200000000000000000000000000000000000006
export USDC=0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913
# anvil dev account #0: public, well-known test account; only ever used on a local copy
export FORK_ADMIN=0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266
