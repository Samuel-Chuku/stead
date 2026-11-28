//! Base mainnet readings equal Aave's own `getUserAccountData`, on a real borrower. `record` runs
//! live (read-only, public RPCs) and saves the tape with Aave's figures; the rest replay it offline.
use serde_json::{json, Value};
use stead_verifier::*;

const TAPE: &str = "tests/fixtures/base_account_data.json";
const POS: &str = "0xfb606edcbad9c10cf931e54f03e85b4370e8c726";
const WETH: &str = "0x4200000000000000000000000000000000000006";
const USDC: &str = "0x833589fcd6edb6e08f4c7c32d4f71b54bda02913";

fn input(block: Option<u64>) -> Input {
    Input {
        position: POS.into(),
        block,
        tokens: Some(vec![TokenSlot { address: WETH.into(), balances_slot: 3 }, TokenSlot { address: USDC.into(), balances_slot: 9 }]),
        reserves: Some(vec![WETH.into(), USDC.into()]),
    }
}

fn getter(block: u64) -> Vec<String> {
    let data = format!("0xbf92857c000000000000000000000000{}", &POS[2..]);
    let r = CurlRpc
        .call("https://base.gateway.tenderly.co", "eth_call", json!([{"to": base_config().pool, "data": data}, format!("0x{block:x}")]))
        .unwrap();
    let h = r.as_str().unwrap().trim_start_matches("0x");
    let w = |i: usize| u256::U256::from_hex(&h[i * 64..i * 64 + 64]).unwrap();
    vec![w(0).to_string(), w(1).to_string(), w(3).to_string(), w(5).to_string()]
}

#[test]
#[ignore = "live: records the fixture (Base mainnet, read-only, public RPCs)"]
fn record() {
    let rec = Recorder { inner: &CurlRpc, tape: Default::default() };
    let out = verify_position(&rec, &base_config(), &input(None)).unwrap();
    let aave = getter(out.block);
    let mut tape = rec.tape.into_inner();
    tape.calls.retain(|c| c.1 != "eth_blockNumber");
    std::fs::write(TAPE, serde_json::to_string(&json!({"block": out.block, "output": out, "aave": aave, "tape": tape})).unwrap()).unwrap();
    assert_eq!(vec![out.cb, out.db, out.lt.to_string(), out.hf], aave, "must equal Pool.getUserAccountData exactly");
}

fn load() -> (u64, Vec<String>, Tape) {
    let v: Value = serde_json::from_str(&std::fs::read_to_string(TAPE).expect("run `cargo test -- --ignored record` first")).unwrap();
    let aave = v["aave"].as_array().unwrap().iter().map(|x| x.as_str().unwrap().to_string()).collect();
    (v["block"].as_u64().unwrap(), aave, serde_json::from_value(v["tape"].clone()).unwrap())
}

fn read(cfg: &Config) -> Vec<String> {
    let (block, _, tape) = load();
    let o = verify_position(&tape, cfg, &input(Some(block))).unwrap();
    vec![o.cb, o.db, o.lt.to_string(), o.hf]
}

#[test]
fn base_reading_equals_aave_to_the_wei() {
    let (_, aave, _) = load();
    assert_eq!(read(&base_config()), aave);
}

#[test]
fn a_market_of_base_tokens_gets_the_base_config() {
    assert_eq!(config_for(&input(None)).chain_id, 8453);
    let c = base_config();
    assert!(c.price_by_call && c.debt_round_up && c.hf_from_sum && c.coll_round_down);
    let slot = |a: &str| c.tokens.iter().find(|t| t.address == a).map(|t| t.balances_slot);
    assert_eq!((slot(WETH), slot(USDC)), (Some(3), Some(9)));
}
