//! Arbitrum One readings equal Aave's own `getUserAccountData`, on a real borrower (WETH and USDC
//! among its reserves). `record` runs live (read-only, public RPCs) and saves the tape with Aave's
//! figures; the rest replay it offline.
use serde_json::{json, Value};
use stead_verifier::*;

const TAPE: &str = "tests/fixtures/arbitrum_account_data.json";
const POS: &str = "0x9f74ddc00be5435d234842040ba1a6f63ae82442";
const WETH: &str = "0x82af49447d8a07e3bd95bd0d56f35241523fbab1";
const USDC: &str = "0xaf88d065e77c8cc2239327c5edb3a432268e5831";

fn input(block: Option<u64>) -> Input {
    Input {
        position: POS.into(),
        block,
        tokens: Some(vec![TokenSlot { address: WETH.into(), balances_slot: 51 }, TokenSlot { address: USDC.into(), balances_slot: 9 }]),
        reserves: Some(vec![WETH.into(), USDC.into()]),
    }
}

fn getter(block: u64) -> Vec<String> {
    let data = format!("0xbf92857c000000000000000000000000{}", &POS[2..]);
    let r = CurlRpc
        .call("https://arb1.arbitrum.io/rpc", "eth_call", json!([{"to": arbitrum_config().pool, "data": data}, format!("0x{block:x}")]))
        .unwrap();
    let h = r.as_str().unwrap().trim_start_matches("0x");
    let w = |i: usize| u256::U256::from_hex(&h[i * 64..i * 64 + 64]).unwrap();
    vec![w(0).to_string(), w(1).to_string(), w(3).to_string(), w(5).to_string()]
}

/// The position's own token balances as `balanceOf` returns them at the block.
fn balances(block: u64) -> Vec<String> {
    [WETH, USDC]
        .iter()
        .map(|t| {
            let data = format!("0x70a08231000000000000000000000000{}", &POS[2..]);
            let r = CurlRpc.call("https://arb1.arbitrum.io/rpc", "eth_call", json!([{"to": t, "data": data}, format!("0x{block:x}")])).unwrap();
            u256::U256::from_hex(r.as_str().unwrap().trim_start_matches("0x")).unwrap().to_string()
        })
        .collect()
}

#[test]
#[ignore = "live: records the fixture (Arbitrum One, read-only, public RPCs)"]
fn record() {
    let rec = Recorder { inner: &CurlRpc, tape: Default::default() };
    let out = verify_position(&rec, &arbitrum_config(), &input(None)).unwrap();
    let aave = getter(out.block);
    let bal = balances(out.block);
    let mut tape = rec.tape.into_inner();
    tape.calls.retain(|c| c.1 != "eth_blockNumber");
    std::fs::write(TAPE, serde_json::to_string(&json!({"block": out.block, "output": out, "aave": aave, "balances": bal, "tape": tape})).unwrap()).unwrap();
    assert_eq!(vec![out.cb, out.db, out.lt.to_string(), out.hf], aave, "must equal Pool.getUserAccountData exactly");
}

fn load() -> (u64, Value, Tape) {
    let v: Value = serde_json::from_str(&std::fs::read_to_string(TAPE).expect("run `cargo test -- --ignored record` first")).unwrap();
    (v["block"].as_u64().unwrap(), v.clone(), serde_json::from_value(v["tape"].clone()).unwrap())
}

fn strs(v: &Value) -> Vec<String> {
    v.as_array().unwrap().iter().map(|x| x.as_str().unwrap().to_string()).collect()
}

fn read(cfg: &Config) -> Output {
    let (block, _, tape) = load();
    verify_position(&tape, cfg, &input(Some(block))).unwrap()
}

#[test]
fn arbitrum_reading_equals_aave_to_the_wei() {
    let (_, v, _) = load();
    let o = read(&arbitrum_config());
    assert_eq!(vec![o.cb, o.db, o.lt.to_string(), o.hf], strs(&v["aave"]));
    assert_eq!(o.chain, 42161);
}

#[test]
fn arbitrum_escrow_balances_equal_balance_of() {
    let (_, v, _) = load();
    let o = read(&arbitrum_config());
    let got: Vec<String> = o.bal.iter().map(|(_, b)| b.clone()).collect();
    assert_eq!(got, strs(&v["balances"]));
}

#[test]
fn a_wrong_weth_slot_is_refused_or_reads_differently() {
    // the chain's own slot decides (a request can't choose one for a known token): a config with the
    // wrong slot for WETH (3 instead of 51) must not read the recorded balance
    let (block, v, tape) = load();
    let cfg = Config { tokens: vec![TokenSlot { address: WETH.into(), balances_slot: 3 }, TokenSlot { address: USDC.into(), balances_slot: 9 }], ..arbitrum_config() };
    match verify_position(&tape, &cfg, &input(Some(block))) {
        Err(_) => {}
        Ok(o) => assert_ne!(o.bal[0].1, strs(&v["balances"])[0]),
    }
}

#[test]
fn a_market_of_arbitrum_tokens_gets_the_arbitrum_config() {
    let c = config_for(&input(None));
    assert_eq!(c.chain_id, 42161);
    assert!(c.price_by_call && c.debt_round_up && c.hf_from_sum && c.coll_round_down);
    assert_eq!((c.depth, c.step_back.clone()), (20, vec![0, 12, 24]));
    let slot = |a: &str| c.tokens.iter().find(|t| t.address == a).map(|t| t.balances_slot);
    assert_eq!((slot(WETH), slot(USDC)), (Some(51), Some(9)));
}
