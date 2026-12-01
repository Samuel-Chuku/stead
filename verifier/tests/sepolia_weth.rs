// Sepolia's WETH/USDC market: the contract sends balances slot 0 for every token, and the verifier must
// use WETH's real layout (slot 3) or it would prove a wrong escrow balance.
use stead_verifier::*;

const WETH: &str = "0xC558DBdd856501FCd9aaF1E62eae57A9F0629a3c";
const USDC: &str = "0x94a9D9AC8a22534E3FaCa9F4e7F2E2cf85d5E4C8";

#[test]
fn sepolia_weth_balances_are_read_at_slot_3_whatever_the_caller_sends() {
    let cfg = sepolia_config();
    assert_eq!(balances_slot(&cfg, WETH, 0), 3);
    assert_eq!(balances_slot(&cfg, USDC, 0), 0);
}

#[test]
fn the_default_pair_is_unchanged_and_unknown_tokens_keep_the_callers_slot() {
    let cfg = sepolia_config();
    assert_eq!(cfg.tokens.len(), 2, "a request naming no tokens still proves LINK and DAI only");
    assert_eq!(balances_slot(&cfg, "0xf8fb3713d459d7c1018bd0a49d19b4c44290ebe5", 7), 0);
    assert_eq!(balances_slot(&cfg, "0x0000000000000000000000000000000000000001", 7), 7);
}

#[test]
fn a_sepolia_weth_usdc_market_is_verified_with_sepolias_settings() {
    let input = Input { position: "0x0000000000000000000000000000000000000001".into(), block: None, tokens: None, reserves: Some(vec![WETH.into(), USDC.into()]) };
    assert_eq!(config_for(&input).chain_id, 11155111);
}
