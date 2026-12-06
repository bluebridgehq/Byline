//! Run with: cargo concordium test --out concordium-out/module.wasm.v1
use byline_deposit::*;
use concordium_smart_contract_testing::*;
use concordium_std::{PublicKeyEd25519, Serial, SignatureEd25519};
use ed25519_dalek::{Signer as _, SigningKey};

const ADMIN: AccountAddress = AccountAddress([1; 32]);
const AGENT: AccountAddress = AccountAddress([2; 32]);
const MAINTAINER: AccountAddress = AccountAddress([3; 32]);
const AGENT_B: AccountAddress = AccountAddress([4; 32]);
const ATTACKER: AccountAddress = AccountAddress([5; 32]);
const SIGNER: Signer = Signer::with_one_key();

const VERDICT_SEED: [u8; 32] = [42; 32];
const WRONG_SEED: [u8; 32] = [99; 32];
const REFUND_AFTER: Duration = Duration::from_days(30);

/// The CIS-8004 Agent Registry module deployed on testnet (module reference
/// 0e57473715d1c2a364fa626b8783688db32b7fac9d0e2fc97043da91e1a7d3eb), pulled from the chain.
const REGISTRY_MODULE: &str = "tests/fixtures/cis8004.wasm";
/// Testnet genesis hash; the registry's init only accepts a known network.
const TESTNET_GENESIS: [u8; 32] = [
    0x42, 0x21, 0x33, 0x2d, 0x34, 0xe1, 0x69, 0x41, 0x68, 0xc2, 0xa0, 0xc0, 0xb3, 0xfd, 0x0f, 0x27,
    0x38, 0x09, 0x61, 0x2c, 0xb1, 0x3d, 0x00, 0x0d, 0x5c, 0x2e, 0x00, 0xe8, 0x5f, 0x50, 0xf7, 0x96,
];
/// Registered in `setup`, in this order, so the registry hands out these ids.
const TOKEN_AGENT: u64 = 0;
const TOKEN_AGENT_B: u64 = 1;
const TOKEN_ATTACKER: u64 = 2;
const DEPOSIT_ENERGY: u64 = 30_000;

#[derive(Serial)]
struct RegistryInit {
    admin: AccountAddress,
    cis8_contract: ContractAddress,
    genesis_hash: [u8; 32],
}

#[derive(Serial)]
struct RegisterAgent {
    agent_uri: Option<String>,
    metadata_hash: Option<[u8; 32]>,
    external_reference: Option<()>,
    initial_metadata: Vec<()>,
}

#[derive(Serial)]
struct RevokeAgent {
    #[concordium(size_length = 1)]
    token_id: Vec<u8>,
    reason: Option<String>,
}

fn deploy_registry(chain: &mut Chain) -> ContractAddress {
    let module = module_load_v1_raw(REGISTRY_MODULE).expect("registry fixture");
    let mod_ref = chain
        .module_deploy_v1(SIGNER, ADMIN, module)
        .unwrap()
        .module_reference;
    chain
        .contract_init(
            SIGNER,
            ADMIN,
            Energy::from(100_000),
            InitContractPayload {
                amount: Amount::zero(),
                mod_ref,
                init_name: OwnedContractName::new_unchecked("init_CIS-8004".into()),
                param: OwnedParameter::from_serial(&RegistryInit {
                    admin: ADMIN,
                    cis8_contract: ContractAddress::new(0, 0),
                    genesis_hash: TESTNET_GENESIS,
                })
                .unwrap(),
            },
        )
        .unwrap()
        .contract_address
}

fn register_agent(chain: &mut Chain, registry: ContractAddress, owner: AccountAddress) -> u64 {
    let res = chain
        .contract_update(
            SIGNER,
            owner,
            Address::Account(owner),
            Energy::from(100_000),
            UpdateContractPayload {
                amount: Amount::zero(),
                address: registry,
                receive_name: OwnedReceiveName::new_unchecked("CIS-8004.register".into()),
                message: OwnedParameter::from_serial(&RegisterAgent {
                    agent_uri: Some("https://example.com/agent.json".into()),
                    metadata_hash: None,
                    external_reference: None,
                    initial_metadata: Vec::new(),
                })
                .unwrap(),
            },
        )
        .unwrap();
    // The new token id: one length byte, then 8 bytes little endian.
    u64::from_le_bytes(res.return_value[1..9].try_into().unwrap())
}

fn revoke_agent(chain: &mut Chain, registry: ContractAddress, owner: AccountAddress, token: u64) {
    chain
        .contract_update(
            SIGNER,
            owner,
            Address::Account(owner),
            Energy::from(100_000),
            UpdateContractPayload {
                amount: Amount::zero(),
                address: registry,
                receive_name: OwnedReceiveName::new_unchecked("CIS-8004.revoke".into()),
                message: OwnedParameter::from_serial(&RevokeAgent {
                    token_id: token.to_le_bytes().to_vec(),
                    reason: Some("test".into()),
                })
                .unwrap(),
            },
        )
        .unwrap();
}

fn token_of(sender: AccountAddress) -> u64 {
    match sender {
        AGENT => TOKEN_AGENT,
        AGENT_B => TOKEN_AGENT_B,
        ATTACKER => TOKEN_ATTACKER,
        _ => 999,
    }
}

/// The chain's registry, found from the deposit contract's config.
fn registry_of(chain: &Chain, contract: ContractAddress) -> ContractAddress {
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
    res.parse_return_value::<Config>().unwrap().registry
}

fn verdict_keypair(seed: [u8; 32]) -> (SigningKey, PublicKeyEd25519) {
    let sk = SigningKey::from_bytes(&seed);
    let pk = PublicKeyEd25519(sk.verifying_key().to_bytes());
    (sk, pk)
}

fn sign_verdict(sk: &SigningKey, verdict: &Verdict) -> SignatureEd25519 {
    let msg = verdict_signing_bytes(verdict);
    let sig = sk.sign(&msg);
    SignatureEd25519(sig.to_bytes())
}

fn setup() -> (
    Chain,
    ContractAddress,
    ModuleReference,
    SigningKey,
    PublicKeyEd25519,
) {
    let mut chain = Chain::new();
    chain.create_account(Account::new(ADMIN, Amount::from_ccd(1_000)));
    chain.create_account(Account::new(AGENT, Amount::from_ccd(1_000)));
    chain.create_account(Account::new(MAINTAINER, Amount::from_ccd(1_000)));
    chain.create_account(Account::new(AGENT_B, Amount::from_ccd(1_000)));
    chain.create_account(Account::new(ATTACKER, Amount::from_ccd(1_000)));

    let (sk, pk) = verdict_keypair(VERDICT_SEED);

    let registry = deploy_registry(&mut chain);
    assert_eq!(register_agent(&mut chain, registry, AGENT), TOKEN_AGENT);
    assert_eq!(register_agent(&mut chain, registry, AGENT_B), TOKEN_AGENT_B);
    assert_eq!(
        register_agent(&mut chain, registry, ATTACKER),
        TOKEN_ATTACKER
    );

    let module = module_load_output()
        .ok()
        .or_else(|| module_load_v1("concordium-out/module.wasm.v1").ok())
        .expect("module built (run `cargo concordium test --out concordium-out/module.wasm.v1`)");
    let deployment = chain.module_deploy_v1(SIGNER, ADMIN, module).unwrap();
    let init = init_instance(&mut chain, deployment.module_reference, registry, pk);
    (chain, init, deployment.module_reference, sk, pk)
}

fn init_instance(
    chain: &mut Chain,
    mod_ref: ModuleReference,
    registry: ContractAddress,
    verdict_key: PublicKeyEd25519,
) -> ContractAddress {
    chain
        .contract_init(
            SIGNER,
            ADMIN,
            Energy::from(10_000),
            InitContractPayload {
                amount: Amount::zero(),
                mod_ref,
                init_name: OwnedContractName::new_unchecked("init_byline_deposit".into()),
                param: OwnedParameter::from_serial(&InitParams {
                    registry,
                    verdict_key,
                    refund_after: REFUND_AFTER,
                })
                .unwrap(),
            },
        )
        .unwrap()
        .contract_address
}

fn key(pr_key: &str, agent_token: u64) -> DepositKey {
    DepositKey {
        pr_key: pr_key.into(),
        agent_token,
    }
}

fn verdict(
    contract: ContractAddress,
    pr_key: &str,
    agent_token: u64,
    round: u32,
    action: VerdictAction,
) -> Verdict {
    Verdict {
        contract,
        pr_key: pr_key.into(),
        agent_token,
        round,
        action,
    }
}

fn error_of(res: Result<ContractInvokeSuccess, ContractInvokeError>) -> ContractError {
    res.unwrap_err()
        .parse_return_value::<ContractError>()
        .unwrap()
}

fn events_of(res: &ContractInvokeSuccess) -> Vec<DepositEvent> {
    res.events()
        .flat_map(|(_, e)| e)
        .map(|e| e.parse().unwrap())
        .collect()
}

fn call(
    chain: &mut Chain,
    contract: ContractAddress,
    sender: AccountAddress,
    entrypoint: &str,
    amount: Amount,
    message: OwnedParameter,
) -> Result<ContractInvokeSuccess, ContractInvokeError> {
    chain.contract_update(
        SIGNER,
        sender,
        Address::Account(sender),
        Energy::from(DEPOSIT_ENERGY),
        UpdateContractPayload {
            amount,
            address: contract,
            receive_name: OwnedReceiveName::new_unchecked(format!("byline_deposit.{entrypoint}")),
            message,
        },
    )
}

/// Deposits for the sender's own agent, naming MAINTAINER as the forfeit recipient.
fn do_deposit(
    chain: &mut Chain,
    contract: ContractAddress,
    sender: AccountAddress,
    pr_key: &str,
    amount: Amount,
) -> Result<ContractInvokeSuccess, ContractInvokeError> {
    do_deposit_with(
        chain,
        contract,
        sender,
        DepositParams {
            pr_key: pr_key.into(),
            agent_token: token_of(sender),
            forfeit_to: Some(MAINTAINER),
        },
        amount,
    )
}

fn do_deposit_with(
    chain: &mut Chain,
    contract: ContractAddress,
    sender: AccountAddress,
    params: DepositParams,
    amount: Amount,
) -> Result<ContractInvokeSuccess, ContractInvokeError> {
    let msg = OwnedParameter::from_serial(&params).unwrap();
    call(chain, contract, sender, "deposit", amount, msg)
}

fn call_verdict(
    chain: &mut Chain,
    contract: ContractAddress,
    entrypoint: &str,
    verdict: Verdict,
    signature: SignatureEd25519,
) -> Result<ContractInvokeSuccess, ContractInvokeError> {
    let msg = OwnedParameter::from_serial(&VerdictParams { verdict, signature }).unwrap();
    // Anyone may submit a signed verdict; ADMIN stands in for Byline's operator.
    call(chain, contract, ADMIN, entrypoint, Amount::zero(), msg)
}

/// Signs `v` with `sk` and sends it to the entrypoint its action names.
fn settle_with(
    chain: &mut Chain,
    contract: ContractAddress,
    sk: &SigningKey,
    v: Verdict,
) -> Result<ContractInvokeSuccess, ContractInvokeError> {
    let entrypoint = match v.action {
        VerdictAction::Release => "release",
        VerdictAction::Forfeit => "forfeit",
    };
    let sig = sign_verdict(sk, &v);
    call_verdict(chain, contract, entrypoint, v, sig)
}

fn call_waive(
    chain: &mut Chain,
    contract: ContractAddress,
    sender: AccountAddress,
    pr_key: &str,
    agent_token: u64,
) -> Result<ContractInvokeSuccess, ContractInvokeError> {
    let msg = OwnedParameter::from_serial(&key(pr_key, agent_token)).unwrap();
    call(chain, contract, sender, "waive", Amount::zero(), msg)
}

fn do_reclaim(
    chain: &mut Chain,
    contract: ContractAddress,
    sender: AccountAddress,
    pr_key: &str,
    agent_token: u64,
) -> Result<ContractInvokeSuccess, ContractInvokeError> {
    let msg = OwnedParameter::from_serial(&key(pr_key, agent_token)).unwrap();
    call(chain, contract, sender, "reclaim", Amount::zero(), msg)
}

fn admin_call<T: Serial>(
    chain: &mut Chain,
    contract: ContractAddress,
    sender: AccountAddress,
    entrypoint: &str,
    param: &T,
) -> Result<ContractInvokeSuccess, ContractInvokeError> {
    let msg = OwnedParameter::from_serial(param).unwrap();
    call(chain, contract, sender, entrypoint, Amount::zero(), msg)
}

fn view<T: concordium_std::Deserial>(
    chain: &Chain,
    contract: ContractAddress,
    entrypoint: &str,
    message: OwnedParameter,
) -> T {
    chain
        .contract_invoke(
            ADMIN,
            Address::Account(ADMIN),
            Energy::from(10_000),
            UpdateContractPayload {
                amount: Amount::zero(),
                address: contract,
                receive_name: OwnedReceiveName::new_unchecked(format!(
                    "byline_deposit.{entrypoint}"
                )),
                message,
            },
        )
        .unwrap()
        .parse_return_value()
        .unwrap()
}

fn config_of(chain: &Chain, contract: ContractAddress) -> Config {
    view(chain, contract, "view_config", OwnedParameter::empty())
}

fn status_of(chain: &Chain, contract: ContractAddress, pr_key: &str, token: u64) -> DepositStatus {
    view(
        chain,
        contract,
        "view_status",
        OwnedParameter::from_serial(&key(pr_key, token)).unwrap(),
    )
}

fn record_of(
    chain: &Chain,
    contract: ContractAddress,
    pr_key: &str,
    token: u64,
) -> Option<DepositRecord> {
    view(
        chain,
        contract,
        "view_deposit",
        OwnedParameter::from_serial(&key(pr_key, token)).unwrap(),
    )
}

fn status(chain: &Chain, contract: ContractAddress, pr_key: &str) -> DepositStatus {
    status_of(chain, contract, pr_key, TOKEN_AGENT)
}

fn record(chain: &Chain, contract: ContractAddress, pr_key: &str) -> Option<DepositRecord> {
    record_of(chain, contract, pr_key, TOKEN_AGENT)
}

fn balance(chain: &Chain, account: AccountAddress) -> Amount {
    chain.account_balance_available(account).unwrap()
}

// ---------------------------------------------------------------- init and views

#[test]
fn init_stores_the_config() {
    let (chain, contract, _, _, pk) = setup();
    let config = config_of(&chain, contract);
    assert_eq!(config.admin, ADMIN);
    assert_eq!(config.pending_admin, None);
    assert_ne!(config.registry, contract);
    assert_eq!(config.verdict_key, pk);
    assert_eq!(config.refund_after, REFUND_AFTER);
    assert!(!config.paused);
}

#[test]
fn init_rejects_a_zero_refund_window() {
    let (mut chain, contract, mod_ref, _, pk) = setup();
    let registry = registry_of(&chain, contract);
    let err = chain
        .contract_init(
            SIGNER,
            ADMIN,
            Energy::from(10_000),
            InitContractPayload {
                amount: Amount::zero(),
                mod_ref,
                init_name: OwnedContractName::new_unchecked("init_byline_deposit".into()),
                param: OwnedParameter::from_serial(&InitParams {
                    registry,
                    verdict_key: pk,
                    refund_after: Duration::from_millis(0),
                })
                .unwrap(),
            },
        )
        .unwrap_err();
    assert!(matches!(
        err.kind,
        ContractInitErrorKind::ExecutionError { .. }
    ));
}

#[test]
fn a_deposit_is_stored_as_round_1_and_logged() {
    let (mut chain, contract, _, _, _) = setup();
    let pr = "bluebridgehq/byline-demo#10";
    assert_eq!(status(&chain, contract, pr), DepositStatus::None);
    assert_eq!(record(&chain, contract, pr), None);

    let res = do_deposit(&mut chain, contract, AGENT, pr, Amount::from_ccd(50)).unwrap();
    assert_eq!(
        events_of(&res),
        vec![DepositEvent::Deposited {
            pr_key: pr.into(),
            agent_token: TOKEN_AGENT,
            round: 1,
            depositor: AGENT,
            amount: Amount::from_ccd(50),
            forfeit_to: Some(MAINTAINER),
        }]
    );
    assert_eq!(status(&chain, contract, pr), DepositStatus::Held);
    assert_eq!(
        record(&chain, contract, pr),
        Some(DepositRecord {
            depositor: AGENT,
            amount: Amount::from_ccd(50),
            status: DepositStatus::Held,
            deposited_at: chain.block_time(),
            forfeit_to: Some(MAINTAINER),
            round: 1,
        })
    );
    assert_eq!(chain.contract_balance(contract), Some(Amount::from_ccd(50)));
}

// ---------------------------------------------------------------- deposit checks

#[test]
fn zero_deposits_and_malformed_pr_keys_are_rejected() {
    let (mut chain, contract, _, _, _) = setup();
    let err = do_deposit(&mut chain, contract, AGENT, "org/repo#1", Amount::zero());
    assert_eq!(error_of(err), ContractError::ZeroDeposit);

    let long_ok = format!("{}/r#1", "a".repeat(MAX_PR_KEY_LEN - 4));
    let too_long = format!("{}/r#1", "a".repeat(MAX_PR_KEY_LEN - 3));
    for bad in [
        "",
        "byline-demo#7",
        "#7",
        "o/r",
        "o/r#",
        "o/r#x",
        "o/r#1a",
        "o/r/x#1",
        "o /r#1",
        "/r#1",
        "o/#1",
        "o/r#1#2",
        &too_long,
    ] {
        let err = do_deposit(&mut chain, contract, AGENT, bad, Amount::from_ccd(1));
        assert_eq!(error_of(err), ContractError::InvalidPrKey, "{bad:?}");
    }
    for good in ["a.b/c_d-e#123", "o/r#0", &long_ok] {
        do_deposit(&mut chain, contract, AGENT, good, Amount::from_micro_ccd(1)).unwrap();
        assert!(is_pr_key(good));
    }
    assert_eq!(long_ok.len(), MAX_PR_KEY_LEN);
    assert_eq!(
        chain.contract_balance(contract),
        Some(Amount::from_micro_ccd(3))
    );
}

#[test]
fn malformed_parameters_are_rejected() {
    let (mut chain, contract, _, _, _) = setup();
    let err = call(
        &mut chain,
        contract,
        AGENT,
        "deposit",
        Amount::from_ccd(5),
        OwnedParameter::empty(),
    );
    assert_eq!(error_of(err), ContractError::ParseParams);
}

#[test]
fn a_second_deposit_while_one_is_held_is_rejected() {
    let (mut chain, contract, _, _, _) = setup();
    let pr = "bluebridgehq/byline-demo#11";
    do_deposit(&mut chain, contract, AGENT, pr, Amount::from_ccd(25)).unwrap();
    let err = do_deposit(&mut chain, contract, AGENT, pr, Amount::from_ccd(25));
    assert_eq!(error_of(err), ContractError::AlreadyDeposited);
}

#[test]
fn only_the_agents_owner_can_deposit_under_its_token() {
    let (mut chain, contract, _, _, _) = setup();
    let pr = "bluebridgehq/byline-demo#40";
    let for_token = |token: u64| DepositParams {
        pr_key: pr.into(),
        agent_token: token,
        forfeit_to: Some(MAINTAINER),
    };
    let err = do_deposit_with(
        &mut chain,
        contract,
        AGENT,
        for_token(TOKEN_AGENT_B),
        Amount::from_ccd(5),
    );
    assert_eq!(error_of(err), ContractError::NotAgentOwner);
    // A stranger cannot squat the owner's slot.
    let err = do_deposit_with(
        &mut chain,
        contract,
        ATTACKER,
        for_token(TOKEN_AGENT),
        Amount::from_ccd(5),
    );
    assert_eq!(error_of(err), ContractError::NotAgentOwner);
    let err = do_deposit_with(
        &mut chain,
        contract,
        AGENT_B,
        for_token(77),
        Amount::from_ccd(5),
    );
    assert_eq!(error_of(err), ContractError::AgentNotFound);
    assert_eq!(chain.contract_balance(contract), Some(Amount::zero()));
    assert_eq!(status(&chain, contract, pr), DepositStatus::None);
}

#[test]
fn deposits_by_different_agents_on_one_pr_are_separate() {
    let (mut chain, contract, _, sk, _) = setup();
    let pr = "bluebridgehq/byline-demo#30";
    do_deposit(
        &mut chain,
        contract,
        ATTACKER,
        pr,
        Amount::from_micro_ccd(1),
    )
    .unwrap();
    do_deposit(&mut chain, contract, AGENT, pr, Amount::from_ccd(10)).unwrap();

    let before = balance(&chain, AGENT);
    settle_with(
        &mut chain,
        contract,
        &sk,
        verdict(contract, pr, TOKEN_AGENT, 1, VerdictAction::Release),
    )
    .unwrap();
    assert_eq!(balance(&chain, AGENT), before + Amount::from_ccd(10));
    assert_eq!(
        status_of(&chain, contract, pr, TOKEN_ATTACKER),
        DepositStatus::Held
    );
    assert_eq!(
        chain.contract_balance(contract),
        Some(Amount::from_micro_ccd(1))
    );
}

#[test]
fn a_revoked_agent_cannot_deposit() {
    let (mut chain, contract, _, _, _) = setup();
    let registry = registry_of(&chain, contract);
    revoke_agent(&mut chain, registry, AGENT_B, TOKEN_AGENT_B);
    let pr = "bluebridgehq/byline-demo#41";
    let err = do_deposit(&mut chain, contract, AGENT_B, pr, Amount::from_ccd(5));
    assert_eq!(error_of(err), ContractError::AgentNotActive);
    do_deposit(&mut chain, contract, AGENT, pr, Amount::from_ccd(5)).unwrap();
}

#[test]
fn revoking_an_agent_later_does_not_lock_its_deposit() {
    let (mut chain, contract, _, sk, _) = setup();
    let pr = "bluebridgehq/byline-demo#42";
    do_deposit(&mut chain, contract, AGENT, pr, Amount::from_ccd(8)).unwrap();
    let registry = registry_of(&chain, contract);
    revoke_agent(&mut chain, registry, AGENT, TOKEN_AGENT);
    settle_with(
        &mut chain,
        contract,
        &sk,
        verdict(contract, pr, TOKEN_AGENT, 1, VerdictAction::Release),
    )
    .unwrap();
    assert_eq!(status(&chain, contract, pr), DepositStatus::Released);
}

#[test]
fn the_forfeit_recipient_cannot_be_on_the_agents_side() {
    let (mut chain, contract, _, _, _) = setup();
    let err = do_deposit_with(
        &mut chain,
        contract,
        AGENT,
        DepositParams {
            pr_key: "bluebridgehq/byline-demo#43".into(),
            agent_token: TOKEN_AGENT,
            forfeit_to: Some(AGENT),
        },
        Amount::from_ccd(5),
    );
    assert_eq!(error_of(err), ContractError::ForfeitToAgent);
}

#[test]
fn the_forfeit_recipient_must_exist() {
    let (mut chain, contract, _, _, _) = setup();
    let err = do_deposit_with(
        &mut chain,
        contract,
        AGENT,
        DepositParams {
            pr_key: "bluebridgehq/byline-demo#47".into(),
            agent_token: TOKEN_AGENT,
            // A valid address shape that no account on chain has.
            forfeit_to: Some(AccountAddress([77; 32])),
        },
        Amount::from_ccd(10),
    );
    assert_eq!(error_of(err), ContractError::ForfeitAccountMissing);
    assert_eq!(chain.contract_balance(contract), Some(Amount::zero()));
}

#[test]
fn a_deposit_fails_closed_when_the_registry_cannot_answer() {
    let (mut chain, contract, mod_ref, _, pk) = setup();
    let pr = "bluebridgehq/byline-demo#44";
    let nowhere = init_instance(&mut chain, mod_ref, ContractAddress::new(9_999, 0), pk);
    let err = do_deposit(&mut chain, nowhere, AGENT, pr, Amount::from_ccd(5));
    assert_eq!(error_of(err), ContractError::RegistryUnavailable);
    // A contract without `agentOf`.
    let wrong = init_instance(&mut chain, mod_ref, contract, pk);
    let err = do_deposit(&mut chain, wrong, AGENT, pr, Amount::from_ccd(5));
    assert_eq!(error_of(err), ContractError::RegistryUnavailable);
    assert_eq!(chain.contract_balance(nowhere), Some(Amount::zero()));
    assert_eq!(chain.contract_balance(wrong), Some(Amount::zero()));
}

// ---------------------------------------------------------------- verdicts

#[test]
fn a_release_refunds_the_depositor() {
    let (mut chain, contract, _, sk, _) = setup();
    let pr = "bluebridgehq/byline-demo#12";
    do_deposit(&mut chain, contract, AGENT, pr, Amount::from_ccd(50)).unwrap();
    let before = balance(&chain, AGENT);

    let res = settle_with(
        &mut chain,
        contract,
        &sk,
        verdict(contract, pr, TOKEN_AGENT, 1, VerdictAction::Release),
    )
    .unwrap();
    assert_eq!(
        events_of(&res),
        vec![DepositEvent::Released {
            pr_key: pr.into(),
            agent_token: TOKEN_AGENT,
            round: 1,
            depositor: AGENT,
            amount: Amount::from_ccd(50),
        }]
    );
    assert_eq!(status(&chain, contract, pr), DepositStatus::Released);
    assert_eq!(chain.contract_balance(contract), Some(Amount::zero()));
    assert_eq!(balance(&chain, AGENT), before + Amount::from_ccd(50));
}

#[test]
fn a_forfeit_pays_the_account_fixed_at_deposit() {
    let (mut chain, contract, _, sk, _) = setup();
    let pr = "bluebridgehq/byline-demo#13";
    do_deposit(&mut chain, contract, AGENT, pr, Amount::from_ccd(75)).unwrap();
    let before = balance(&chain, MAINTAINER);

    let res = settle_with(
        &mut chain,
        contract,
        &sk,
        verdict(contract, pr, TOKEN_AGENT, 1, VerdictAction::Forfeit),
    )
    .unwrap();
    assert_eq!(
        events_of(&res),
        vec![DepositEvent::Forfeited {
            pr_key: pr.into(),
            agent_token: TOKEN_AGENT,
            round: 1,
            recipient: MAINTAINER,
            amount: Amount::from_ccd(75),
        }]
    );
    assert_eq!(status(&chain, contract, pr), DepositStatus::Forfeited);
    assert_eq!(chain.contract_balance(contract), Some(Amount::zero()));
    assert_eq!(balance(&chain, MAINTAINER), before + Amount::from_ccd(75));
}

#[test]
fn a_verdict_that_was_not_signed_for_this_deposit_is_rejected() {
    let (mut chain, contract, _, sk, _) = setup();
    let pr = "bluebridgehq/byline-demo#14";
    do_deposit(&mut chain, contract, AGENT, pr, Amount::from_ccd(40)).unwrap();
    do_deposit(&mut chain, contract, AGENT_B, pr, Amount::from_ccd(40)).unwrap();
    let good = verdict(contract, pr, TOKEN_AGENT, 1, VerdictAction::Forfeit);

    // Signed by another key.
    let (wrong_sk, _) = verdict_keypair(WRONG_SEED);
    assert_eq!(
        error_of(settle_with(&mut chain, contract, &wrong_sk, good.clone())),
        ContractError::InvalidSignature
    );

    // A good signature moved onto another field.
    let sig = sign_verdict(&sk, &good);
    let moved = [
        Verdict {
            agent_token: TOKEN_AGENT_B,
            ..good.clone()
        },
        Verdict {
            pr_key: "bluebridgehq/byline-demo#15".into(),
            ..good.clone()
        },
        Verdict {
            round: 2,
            ..good.clone()
        },
        Verdict {
            action: VerdictAction::Release,
            ..good.clone()
        },
    ];
    for v in moved {
        let entrypoint = if v.action == VerdictAction::Release {
            "release"
        } else {
            "forfeit"
        };
        let err = call_verdict(&mut chain, contract, entrypoint, v, sig);
        assert_eq!(error_of(err), ContractError::InvalidSignature);
    }

    // Signed for another contract.
    let other = Verdict {
        contract: ContractAddress::new(contract.index + 1, 0),
        ..good.clone()
    };
    let err = call_verdict(
        &mut chain,
        contract,
        "forfeit",
        other.clone(),
        sign_verdict(&sk, &other),
    );
    assert_eq!(error_of(err), ContractError::WrongContract);

    // A forfeit verdict sent to release, and the reverse.
    let err = call_verdict(&mut chain, contract, "release", good.clone(), sig);
    assert_eq!(error_of(err), ContractError::WrongAction);
    let rel = Verdict {
        action: VerdictAction::Release,
        ..good.clone()
    };
    let err = call_verdict(
        &mut chain,
        contract,
        "forfeit",
        rel.clone(),
        sign_verdict(&sk, &rel),
    );
    assert_eq!(error_of(err), ContractError::WrongAction);

    assert_eq!(status(&chain, contract, pr), DepositStatus::Held);
    assert_eq!(
        status_of(&chain, contract, pr, TOKEN_AGENT_B),
        DepositStatus::Held
    );
    assert_eq!(chain.contract_balance(contract), Some(Amount::from_ccd(80)));
}

#[test]
fn verdicts_for_missing_deposits_are_rejected() {
    let (mut chain, contract, _, sk, _) = setup();
    let pr = "bluebridgehq/byline-demo#16";
    for action in [VerdictAction::Release, VerdictAction::Forfeit] {
        let err = settle_with(
            &mut chain,
            contract,
            &sk,
            verdict(contract, pr, TOKEN_AGENT, 1, action),
        );
        assert_eq!(error_of(err), ContractError::DepositNotFound);
    }
}

#[test]
fn a_settled_deposit_cannot_be_settled_again() {
    let (mut chain, contract, _, sk, _) = setup();
    let pr = "bluebridgehq/byline-demo#17";
    do_deposit(&mut chain, contract, AGENT, pr, Amount::from_ccd(10)).unwrap();
    settle_with(
        &mut chain,
        contract,
        &sk,
        verdict(contract, pr, TOKEN_AGENT, 1, VerdictAction::Release),
    )
    .unwrap();
    for action in [VerdictAction::Release, VerdictAction::Forfeit] {
        let err = settle_with(
            &mut chain,
            contract,
            &sk,
            verdict(contract, pr, TOKEN_AGENT, 1, action),
        );
        assert_eq!(error_of(err), ContractError::DepositNotHeld);
    }
    assert_eq!(
        error_of(call_waive(
            &mut chain,
            contract,
            MAINTAINER,
            pr,
            TOKEN_AGENT
        )),
        ContractError::DepositNotHeld
    );
}

#[test]
fn a_deposit_without_a_recipient_can_be_refunded_but_never_forfeited() {
    let (mut chain, contract, _, sk, _) = setup();
    let pr = "bluebridgehq/byline-demo#45";
    let params = DepositParams {
        pr_key: pr.into(),
        agent_token: TOKEN_AGENT,
        forfeit_to: None,
    };
    do_deposit_with(&mut chain, contract, AGENT, params, Amount::from_ccd(12)).unwrap();

    let err = settle_with(
        &mut chain,
        contract,
        &sk,
        verdict(contract, pr, TOKEN_AGENT, 1, VerdictAction::Forfeit),
    );
    assert_eq!(error_of(err), ContractError::NoForfeitRecipient);
    assert_eq!(
        error_of(call_waive(
            &mut chain,
            contract,
            MAINTAINER,
            pr,
            TOKEN_AGENT
        )),
        ContractError::NotForfeitRecipient
    );
    assert_eq!(status(&chain, contract, pr), DepositStatus::Held);

    settle_with(
        &mut chain,
        contract,
        &sk,
        verdict(contract, pr, TOKEN_AGENT, 1, VerdictAction::Release),
    )
    .unwrap();
    assert_eq!(status(&chain, contract, pr), DepositStatus::Released);
}

// ---------------------------------------------------------------- rounds

#[test]
fn a_pr_takes_a_new_deposit_once_the_last_one_is_settled() {
    let (mut chain, contract, _, sk, _) = setup();
    let pr = "bluebridgehq/byline-demo#18";
    let v = |round, action| verdict(contract, pr, TOKEN_AGENT, round, action);

    // Round 1, refunded.
    do_deposit(&mut chain, contract, AGENT, pr, Amount::from_ccd(1)).unwrap();
    let old_release = v(1, VerdictAction::Release);
    let old_release_sig = sign_verdict(&sk, &old_release);
    let old_forfeit = v(1, VerdictAction::Forfeit);
    let old_forfeit_sig = sign_verdict(&sk, &old_forfeit);
    call_verdict(
        &mut chain,
        contract,
        "release",
        old_release.clone(),
        old_release_sig,
    )
    .unwrap();

    // Round 2: the round 1 verdicts, now public on chain, cannot touch it.
    chain.tick_block_time(Duration::from_days(1)).unwrap();
    let res = do_deposit(&mut chain, contract, AGENT, pr, Amount::from_ccd(10)).unwrap();
    assert!(matches!(
        events_of(&res)[0],
        DepositEvent::Deposited { round: 2, .. }
    ));
    let rec = record(&chain, contract, pr).unwrap();
    assert_eq!(
        (rec.round, rec.status, rec.amount),
        (2, DepositStatus::Held, Amount::from_ccd(10))
    );
    assert_eq!(rec.deposited_at, chain.block_time());
    let err = call_verdict(
        &mut chain,
        contract,
        "release",
        old_release,
        old_release_sig,
    );
    assert_eq!(error_of(err), ContractError::WrongRound);
    let err = call_verdict(
        &mut chain,
        contract,
        "forfeit",
        old_forfeit,
        old_forfeit_sig,
    );
    assert_eq!(error_of(err), ContractError::WrongRound);
    // Nor can a verdict for a round that has not happened yet.
    let err = settle_with(&mut chain, contract, &sk, v(3, VerdictAction::Forfeit));
    assert_eq!(error_of(err), ContractError::WrongRound);
    assert_eq!(
        error_of(do_deposit(
            &mut chain,
            contract,
            AGENT,
            pr,
            Amount::from_ccd(10)
        )),
        ContractError::AlreadyDeposited
    );

    // Round 2, forfeited; round 3, waived; round 4, reclaimed.
    let maint_before = balance(&chain, MAINTAINER);
    settle_with(&mut chain, contract, &sk, v(2, VerdictAction::Forfeit)).unwrap();
    assert_eq!(
        balance(&chain, MAINTAINER),
        maint_before + Amount::from_ccd(10)
    );

    do_deposit(&mut chain, contract, AGENT, pr, Amount::from_ccd(3)).unwrap();
    call_waive(&mut chain, contract, MAINTAINER, pr, TOKEN_AGENT).unwrap();
    assert_eq!(record(&chain, contract, pr).unwrap().round, 3);

    do_deposit(&mut chain, contract, AGENT, pr, Amount::from_ccd(4)).unwrap();
    chain.tick_block_time(REFUND_AFTER).unwrap();
    do_reclaim(&mut chain, contract, AGENT, pr, TOKEN_AGENT).unwrap();
    let rec = record(&chain, contract, pr).unwrap();
    assert_eq!((rec.round, rec.status), (4, DepositStatus::Reclaimed));
    assert_eq!(chain.contract_balance(contract), Some(Amount::zero()));
}

// ---------------------------------------------------------------- waive and reclaim

#[test]
fn the_maintainer_can_hand_a_deposit_back_without_byline() {
    let (mut chain, contract, _, sk, _) = setup();
    let pr = "bluebridgehq/byline-demo#46";
    do_deposit(&mut chain, contract, AGENT, pr, Amount::from_ccd(20)).unwrap();

    for stranger in [ADMIN, AGENT, ATTACKER, AGENT_B] {
        let err = call_waive(&mut chain, contract, stranger, pr, TOKEN_AGENT);
        assert_eq!(error_of(err), ContractError::NotForfeitRecipient);
    }
    let err = call_waive(
        &mut chain,
        contract,
        MAINTAINER,
        "bluebridgehq/byline-demo#0",
        TOKEN_AGENT,
    );
    assert_eq!(error_of(err), ContractError::DepositNotFound);

    let before = balance(&chain, AGENT);
    let res = call_waive(&mut chain, contract, MAINTAINER, pr, TOKEN_AGENT).unwrap();
    assert_eq!(
        events_of(&res),
        vec![DepositEvent::Waived {
            pr_key: pr.into(),
            agent_token: TOKEN_AGENT,
            round: 1,
            depositor: AGENT,
            amount: Amount::from_ccd(20),
        }]
    );
    assert_eq!(balance(&chain, AGENT), before + Amount::from_ccd(20));
    assert_eq!(status(&chain, contract, pr), DepositStatus::Waived);
    assert_eq!(chain.contract_balance(contract), Some(Amount::zero()));

    assert_eq!(
        error_of(call_waive(
            &mut chain,
            contract,
            MAINTAINER,
            pr,
            TOKEN_AGENT
        )),
        ContractError::DepositNotHeld
    );
    let err = settle_with(
        &mut chain,
        contract,
        &sk,
        verdict(contract, pr, TOKEN_AGENT, 1, VerdictAction::Forfeit),
    );
    assert_eq!(error_of(err), ContractError::DepositNotHeld);
}

#[test]
fn the_depositor_reclaims_an_unsettled_deposit_after_the_refund_window() {
    let (mut chain, contract, _, sk, _) = setup();
    let pr = "bluebridgehq/byline-demo#32";
    do_deposit(&mut chain, contract, AGENT, pr, Amount::from_ccd(10)).unwrap();

    assert_eq!(
        error_of(do_reclaim(&mut chain, contract, AGENT, pr, TOKEN_AGENT)),
        ContractError::TooEarly
    );
    chain.tick_block_time(REFUND_AFTER).unwrap();

    // Only the account that paid can take it back.
    for other in [ATTACKER, MAINTAINER, ADMIN] {
        assert_eq!(
            error_of(do_reclaim(&mut chain, contract, other, pr, TOKEN_AGENT)),
            ContractError::NotDepositor
        );
    }
    let err = do_reclaim(&mut chain, contract, AGENT, pr, TOKEN_AGENT_B);
    assert_eq!(error_of(err), ContractError::DepositNotFound);

    let before = balance(&chain, AGENT);
    let res = do_reclaim(&mut chain, contract, AGENT, pr, TOKEN_AGENT).unwrap();
    assert_eq!(
        events_of(&res),
        vec![DepositEvent::Reclaimed {
            pr_key: pr.into(),
            agent_token: TOKEN_AGENT,
            round: 1,
            depositor: AGENT,
            amount: Amount::from_ccd(10),
        }]
    );
    // The reclaim transaction's own fee is paid outside the contract.
    assert!(balance(&chain, AGENT) > before);
    assert_eq!(chain.contract_balance(contract), Some(Amount::zero()));
    assert_eq!(status(&chain, contract, pr), DepositStatus::Reclaimed);

    assert_eq!(
        error_of(do_reclaim(&mut chain, contract, AGENT, pr, TOKEN_AGENT)),
        ContractError::DepositNotHeld
    );
    let err = settle_with(
        &mut chain,
        contract,
        &sk,
        verdict(contract, pr, TOKEN_AGENT, 1, VerdictAction::Release),
    );
    assert_eq!(error_of(err), ContractError::DepositNotHeld);
}

// ---------------------------------------------------------------- admin

#[test]
fn only_the_admin_can_use_the_admin_entrypoints() {
    let (mut chain, contract, _, _, _) = setup();
    let (_, new_pk) = verdict_keypair(WRONG_SEED);
    for who in [AGENT, MAINTAINER, ATTACKER] {
        assert_eq!(
            error_of(admin_call(
                &mut chain,
                contract,
                who,
                "set_verdict_key",
                &new_pk
            )),
            ContractError::NotAdmin
        );
        assert_eq!(
            error_of(admin_call(
                &mut chain,
                contract,
                who,
                "set_registry",
                &contract
            )),
            ContractError::NotAdmin
        );
        assert_eq!(
            error_of(admin_call(&mut chain, contract, who, "set_paused", &true)),
            ContractError::NotAdmin
        );
        assert_eq!(
            error_of(admin_call(
                &mut chain,
                contract,
                who,
                "propose_admin",
                &Some(who)
            )),
            ContractError::NotAdmin
        );
        assert_eq!(
            error_of(admin_call(&mut chain, contract, who, "accept_admin", &())),
            ContractError::NotPendingAdmin
        );
    }
    let config = config_of(&chain, contract);
    assert_eq!(
        (config.admin, config.pending_admin, config.paused),
        (ADMIN, None, false)
    );
}

#[test]
fn a_rotated_verdict_key_replaces_the_old_one() {
    let (mut chain, contract, _, old_sk, _) = setup();
    let pr = "bluebridgehq/byline-demo#50";
    do_deposit(&mut chain, contract, AGENT, pr, Amount::from_ccd(5)).unwrap();
    let (new_sk, new_pk) = verdict_keypair(WRONG_SEED);
    let res = admin_call(&mut chain, contract, ADMIN, "set_verdict_key", &new_pk).unwrap();
    assert_eq!(events_of(&res), vec![DepositEvent::VerdictKeySet(new_pk)]);
    assert_eq!(config_of(&chain, contract).verdict_key, new_pk);

    let v = verdict(contract, pr, TOKEN_AGENT, 1, VerdictAction::Release);
    assert_eq!(
        error_of(settle_with(&mut chain, contract, &old_sk, v.clone())),
        ContractError::InvalidSignature
    );
    settle_with(&mut chain, contract, &new_sk, v).unwrap();
    assert_eq!(status(&chain, contract, pr), DepositStatus::Released);
}

#[test]
fn a_new_registry_address_is_used_for_new_deposits_only() {
    let (mut chain, contract, _, sk, _) = setup();
    let pr = "bluebridgehq/byline-demo#51";
    do_deposit(&mut chain, contract, AGENT, pr, Amount::from_ccd(5)).unwrap();
    let real = registry_of(&chain, contract);

    let nowhere = ContractAddress::new(9_999, 0);
    let res = admin_call(&mut chain, contract, ADMIN, "set_registry", &nowhere).unwrap();
    assert_eq!(events_of(&res), vec![DepositEvent::RegistrySet(nowhere)]);
    let err = do_deposit(&mut chain, contract, AGENT_B, pr, Amount::from_ccd(5));
    assert_eq!(error_of(err), ContractError::RegistryUnavailable);
    // Held deposits settle without the registry.
    settle_with(
        &mut chain,
        contract,
        &sk,
        verdict(contract, pr, TOKEN_AGENT, 1, VerdictAction::Release),
    )
    .unwrap();

    admin_call(&mut chain, contract, ADMIN, "set_registry", &real).unwrap();
    do_deposit(&mut chain, contract, AGENT_B, pr, Amount::from_ccd(5)).unwrap();
}

#[test]
fn pausing_stops_new_deposits_but_never_payouts() {
    let (mut chain, contract, _, sk, _) = setup();
    let (a, b, c, d) = (
        "bluebridgehq/byline-demo#52",
        "bluebridgehq/byline-demo#53",
        "bluebridgehq/byline-demo#54",
        "bluebridgehq/byline-demo#55",
    );
    for pr in [a, b, c, d] {
        do_deposit(&mut chain, contract, AGENT, pr, Amount::from_ccd(2)).unwrap();
    }
    let res = admin_call(&mut chain, contract, ADMIN, "set_paused", &true).unwrap();
    assert_eq!(events_of(&res), vec![DepositEvent::PausedSet(true)]);
    assert!(config_of(&chain, contract).paused);

    let err = do_deposit(&mut chain, contract, AGENT_B, a, Amount::from_ccd(2));
    assert_eq!(error_of(err), ContractError::DepositsPaused);

    settle_with(
        &mut chain,
        contract,
        &sk,
        verdict(contract, a, TOKEN_AGENT, 1, VerdictAction::Release),
    )
    .unwrap();
    settle_with(
        &mut chain,
        contract,
        &sk,
        verdict(contract, b, TOKEN_AGENT, 1, VerdictAction::Forfeit),
    )
    .unwrap();
    call_waive(&mut chain, contract, MAINTAINER, c, TOKEN_AGENT).unwrap();
    chain.tick_block_time(REFUND_AFTER).unwrap();
    do_reclaim(&mut chain, contract, AGENT, d, TOKEN_AGENT).unwrap();
    assert_eq!(chain.contract_balance(contract), Some(Amount::zero()));

    admin_call(&mut chain, contract, ADMIN, "set_paused", &false).unwrap();
    do_deposit(&mut chain, contract, AGENT_B, a, Amount::from_ccd(2)).unwrap();
}

#[test]
fn the_admin_role_moves_only_when_the_new_admin_accepts() {
    let (mut chain, contract, _, _, _) = setup();
    let res = admin_call(
        &mut chain,
        contract,
        ADMIN,
        "propose_admin",
        &Some(MAINTAINER),
    )
    .unwrap();
    assert_eq!(
        events_of(&res),
        vec![DepositEvent::AdminProposed(Some(MAINTAINER))]
    );
    assert_eq!(config_of(&chain, contract).admin, ADMIN);
    assert_eq!(
        error_of(admin_call(
            &mut chain,
            contract,
            ATTACKER,
            "accept_admin",
            &()
        )),
        ContractError::NotPendingAdmin
    );

    // A proposal can be withdrawn.
    admin_call(
        &mut chain,
        contract,
        ADMIN,
        "propose_admin",
        &None::<AccountAddress>,
    )
    .unwrap();
    assert_eq!(
        error_of(admin_call(
            &mut chain,
            contract,
            MAINTAINER,
            "accept_admin",
            &()
        )),
        ContractError::NotPendingAdmin
    );

    admin_call(
        &mut chain,
        contract,
        ADMIN,
        "propose_admin",
        &Some(MAINTAINER),
    )
    .unwrap();
    let res = admin_call(&mut chain, contract, MAINTAINER, "accept_admin", &()).unwrap();
    assert_eq!(
        events_of(&res),
        vec![DepositEvent::AdminAccepted(MAINTAINER)]
    );
    let config = config_of(&chain, contract);
    assert_eq!((config.admin, config.pending_admin), (MAINTAINER, None));
    assert_eq!(
        error_of(admin_call(&mut chain, contract, ADMIN, "set_paused", &true)),
        ContractError::NotAdmin
    );
    admin_call(&mut chain, contract, MAINTAINER, "set_paused", &true).unwrap();
}

#[test]
fn even_with_every_admin_power_the_admin_cannot_take_a_deposit() {
    let (mut chain, contract, _, _, _) = setup();
    let pr = "bluebridgehq/byline-demo#56";
    do_deposit(&mut chain, contract, AGENT, pr, Amount::from_ccd(30)).unwrap();
    let admin_before = balance(&chain, ADMIN);

    // The admin installs its own verdict key and signs whatever it likes.
    let (admin_sk, admin_pk) = verdict_keypair([7; 32]);
    admin_call(&mut chain, contract, ADMIN, "set_verdict_key", &admin_pk).unwrap();
    admin_call(&mut chain, contract, ADMIN, "set_paused", &true).unwrap();
    assert_eq!(
        error_of(call_waive(&mut chain, contract, ADMIN, pr, TOKEN_AGENT)),
        ContractError::NotForfeitRecipient
    );
    chain.tick_block_time(REFUND_AFTER).unwrap();
    assert_eq!(
        error_of(do_reclaim(&mut chain, contract, ADMIN, pr, TOKEN_AGENT)),
        ContractError::NotDepositor
    );

    // A forfeit still pays only the account fixed at deposit.
    let maint_before = balance(&chain, MAINTAINER);
    settle_with(
        &mut chain,
        contract,
        &admin_sk,
        verdict(contract, pr, TOKEN_AGENT, 1, VerdictAction::Forfeit),
    )
    .unwrap();
    assert_eq!(
        balance(&chain, MAINTAINER),
        maint_before + Amount::from_ccd(30)
    );
    // The admin only paid fees.
    assert!(balance(&chain, ADMIN) < admin_before);
    assert_eq!(chain.contract_balance(contract), Some(Amount::zero()));
}

#[test]
fn entrypoints_that_take_no_money_refuse_it() {
    let (mut chain, contract, _, _, _) = setup();
    let msg = OwnedParameter::from_serial(&key("o/r#1", TOKEN_AGENT)).unwrap();
    assert!(call(
        &mut chain,
        contract,
        AGENT,
        "waive",
        Amount::from_ccd(1),
        msg
    )
    .is_err());
    assert_eq!(chain.contract_balance(contract), Some(Amount::zero()));
}

// ---------------------------------------------------------------- shared byte layouts

#[test]
fn signing_bytes_match_the_typescript_client() {
    // Same vector as SHARED_VECTOR_HEX in packages/chain/test/deposit.test.ts.
    let v = Verdict {
        contract: ContractAddress::new(12900, 0),
        pr_key: "o/r#7".into(),
        agent_token: 1646,
        round: 2,
        action: VerdictAction::Forfeit,
    };
    const SHARED_VECTOR_HEX: &str = concat!(
        "42594c494e452d564552444943542d5634", // "BYLINE-VERDICT-V4"
        "6432000000000000",                   // index 12900
        "0000000000000000",                   // subindex 0
        "01",                                 // Forfeit
        "6e06000000000000",                   // agent token 1646
        "02000000",                           // round 2
        "05000000",                           // pr_key length
        "6f2f722337",                         // "o/r#7"
    );
    let hex: String = verdict_signing_bytes(&v)
        .iter()
        .map(|b| format!("{b:02x}"))
        .collect();
    assert_eq!(hex, SHARED_VECTOR_HEX);
}

#[test]
fn view_deposit_bytes_match_the_typescript_client() {
    // Same bytes as RECORD_VECTOR_HEX in packages/chain/test/deposit.test.ts.
    let record = Some(DepositRecord {
        depositor: AccountAddress([2; 32]),
        amount: Amount::from_ccd(10),
        status: DepositStatus::Waived,
        deposited_at: Timestamp::from_timestamp_millis(0),
        forfeit_to: Some(AccountAddress([3; 32])),
        round: 3,
    });
    let hex: String = concordium_std::to_bytes(&record)
        .iter()
        .map(|b| format!("{b:02x}"))
        .collect();
    assert_eq!(
        hex,
        concat!(
            "01",
            "0202020202020202020202020202020202020202020202020202020202020202",
            "8096980000000000", // 10 CCD
            "04",               // Waived
            "0000000000000000", // deposited_at
            "01",
            "0303030303030303030303030303030303030303030303030303030303030303",
            "03000000", // round 3
        )
    );
}

#[test]
fn deposit_key_bytes_match_the_typescript_client() {
    // Same bytes as KEY_VECTOR_HEX in packages/chain/test/deposit.test.ts.
    let hex: String = concordium_std::to_bytes(&key("o/r#7", 1646))
        .iter()
        .map(|b| format!("{b:02x}"))
        .collect();
    assert_eq!(hex, concat!("05000000", "6f2f722337", "6e06000000000000"));
}
