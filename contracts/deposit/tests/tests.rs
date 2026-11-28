//! Run with: cargo concordium test --out concordium-out/module.wasm.v1
use byline_deposit::*;
use concordium_smart_contract_testing::*;
use concordium_std::PublicKeyEd25519;

const ADMIN: AccountAddress = AccountAddress([1; 32]);
const SIGNER: Signer = Signer::with_one_key();

fn setup() -> (Chain, ContractAddress) {
    let mut chain = Chain::new();
    chain.create_account(Account::new(ADMIN, Amount::from_ccd(1_000)));
    let module = module_load_output()
        .ok()
        .or_else(|| module_load_v1("concordium-out/module.wasm.v1").ok())
        .expect("module built (run `cargo concordium test --out concordium-out/module.wasm.v1`)");
    let deployment = chain.module_deploy_v1(SIGNER, ADMIN, module).unwrap();
    let init = chain
        .contract_init(
            SIGNER,
            ADMIN,
            Energy::from(10_000),
            InitContractPayload {
                amount: Amount::zero(),
                mod_ref: deployment.module_reference,
                init_name: OwnedContractName::new_unchecked("init_byline_deposit".into()),
                param: OwnedParameter::from_serial(&InitParams {
                    verdict_key: PublicKeyEd25519([9; 32]),
                })
                .unwrap(),
            },
        )
        .unwrap();
    (chain, init.contract_address)
}

#[test]
fn init_stores_admin_and_verdict_key() {
    let (chain, contract) = setup();
    let res = chain
        .contract_invoke(
            ADMIN,
            Address::Account(ADMIN),
            Energy::from(10_000),
            UpdateContractPayload {
                amount: Amount::zero(),
                address: contract,
                receive_name: OwnedReceiveName::new_unchecked("byline_deposit.view_config".into()),
                message: OwnedParameter::empty(),
            },
        )
        .unwrap();
    let config: Config = res.parse_return_value().unwrap();
    assert_eq!(config.admin, ADMIN);
    assert_eq!(config.verdict_key, PublicKeyEd25519([9; 32]));
}
