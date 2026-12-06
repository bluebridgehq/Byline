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
    let mod_ref = chain.module_deploy_v1(SIGNER, ADMIN, module).unwrap().module_reference;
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

fn setup() -> (Chain, ContractAddress, ModuleReference, SigningKey, PublicKeyEd25519) {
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
    assert_eq!(register_agent(&mut chain, registry, ATTACKER), TOKEN_ATTACKER);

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
    chain.contract_update(
        SIGNER,
        sender,
        Address::Account(sender),
        Energy::from(DEPOSIT_ENERGY),
        UpdateContractPayload {
            amount,
            address: contract,
            receive_name: OwnedReceiveName::new_unchecked("byline_deposit.deposit".into()),
            message: OwnedParameter::from_serial(&params).unwrap(),
        },
    )
}

fn call_verdict(
    chain: &mut Chain,
    contract: ContractAddress,
    invoker: AccountAddress,
    entrypoint: &str,
    verdict: Verdict,
    signature: SignatureEd25519,
) -> Result<ContractInvokeSuccess, ContractInvokeError> {
    chain.contract_update(
        SIGNER,
        invoker,
        Address::Account(invoker),
        Energy::from(10_000),
        UpdateContractPayload {
            amount: Amount::zero(),
            address: contract,
            receive_name: OwnedReceiveName::new_unchecked(format!("byline_deposit.{entrypoint}")),
            message: OwnedParameter::from_serial(&VerdictParams { verdict, signature }).unwrap(),
        },
    )
}

fn query_status_of(
    chain: &Chain,
    contract: ContractAddress,
    pr_key: &str,
    depositor: AccountAddress,
) -> DepositStatus {
    let res = chain
        .contract_invoke(
            ADMIN,
            Address::Account(ADMIN),
            Energy::from(10_000),
            UpdateContractPayload {
                amount: Amount::zero(),
                address: contract,
                receive_name: OwnedReceiveName::new_unchecked("byline_deposit.view_status".into()),
                message: OwnedParameter::from_serial(&DepositKey {
                    pr_key: pr_key.into(),
                    depositor,
                })
                .unwrap(),
            },
        )
        .unwrap();
    res.parse_return_value().unwrap()
}

fn query_deposit_of(
    chain: &Chain,
    contract: ContractAddress,
    pr_key: &str,
    depositor: AccountAddress,
) -> Option<DepositRecord> {
    let res = chain
        .contract_invoke(
            ADMIN,
            Address::Account(ADMIN),
            Energy::from(10_000),
            UpdateContractPayload {
                amount: Amount::zero(),
                address: contract,
                receive_name: OwnedReceiveName::new_unchecked("byline_deposit.view_deposit".into()),
                message: OwnedParameter::from_serial(&DepositKey {
                    pr_key: pr_key.into(),
                    depositor,
                })
                .unwrap(),
            },
        )
        .unwrap();
    res.parse_return_value().unwrap()
}

fn query_status(chain: &Chain, contract: ContractAddress, pr_key: &str) -> DepositStatus {
    query_status_of(chain, contract, pr_key, AGENT)
}

fn query_deposit(chain: &Chain, contract: ContractAddress, pr_key: &str) -> Option<DepositRecord> {
    query_deposit_of(chain, contract, pr_key, AGENT)
}

#[test]
fn init_stores_admin_registry_and_verdict_key() {
    let (chain, contract, _, _, pk) = setup();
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
    assert_ne!(config.registry, contract);
    assert_eq!(config.verdict_key, pk);
    assert_eq!(config.refund_after, REFUND_AFTER);
}

#[test]
fn deposit_stores_amount_and_views_return_state() {
    let (mut chain, contract, _, _, _) = setup();
    let pr = "bluebridgehq/byline-demo#10";

    assert_eq!(query_status(&chain, contract, pr), DepositStatus::None);
    assert_eq!(query_deposit(&chain, contract, pr), None);

    do_deposit(&mut chain, contract, AGENT, pr, Amount::from_ccd(50)).unwrap();

    assert_eq!(query_status(&chain, contract, pr), DepositStatus::Held);
    assert_eq!(
        query_deposit(&chain, contract, pr),
        Some(DepositRecord {
            depositor: AGENT,
            amount: Amount::from_ccd(50),
            status: DepositStatus::Held,
            deposited_at: chain.block_time(),
            agent_token: TOKEN_AGENT,
            forfeit_to: Some(MAINTAINER),
        })
    );
    assert_eq!(chain.contract_balance(contract), Some(Amount::from_ccd(50)));
}

#[test]
fn zero_deposit_and_empty_pr_key_rejected() {
    let (mut chain, contract, _, _, _) = setup();

    let err_zero = do_deposit(&mut chain, contract, AGENT, "org/repo#1", Amount::zero()).unwrap_err();
    assert_eq!(err_zero.parse_return_value::<ContractError>().unwrap(), ContractError::ZeroDeposit);

    let err_empty = do_deposit(&mut chain, contract, AGENT, "", Amount::from_ccd(10)).unwrap_err();
    assert_eq!(err_empty.parse_return_value::<ContractError>().unwrap(), ContractError::InvalidPrKey);
}

#[test]
fn double_deposit_for_same_pr_rejected() {
    let (mut chain, contract, _, _, _) = setup();
    let pr = "bluebridgehq/byline-demo#11";

    do_deposit(&mut chain, contract, AGENT, pr, Amount::from_ccd(25)).unwrap();
    let err = do_deposit(&mut chain, contract, AGENT, pr, Amount::from_ccd(25)).unwrap_err();
    assert_eq!(
        err.parse_return_value::<ContractError>().unwrap(),
        ContractError::AlreadyDeposited
    );
}

#[test]
fn release_with_valid_verdict_refunds_depositor() {
    let (mut chain, contract, _, sk, _) = setup();
    let pr = "bluebridgehq/byline-demo#12";
    let deposit_amt = Amount::from_ccd(50);

    do_deposit(&mut chain, contract, AGENT, pr, deposit_amt).unwrap();
    let agent_before = chain.account_balance_available(AGENT).unwrap();

    let verdict = Verdict {
        contract,
        pr_key: pr.into(),
        depositor: AGENT,
        action: VerdictAction::Release,
    };
    let sig = sign_verdict(&sk, &verdict);
    // Anyone (e.g. ADMIN/sponsor) can submit the signed verdict; refund always goes to AGENT.
    call_verdict(&mut chain, contract, ADMIN, "release", verdict, sig).unwrap();

    assert_eq!(query_status(&chain, contract, pr), DepositStatus::Released);
    assert_eq!(chain.contract_balance(contract), Some(Amount::zero()));
    let agent_after = chain.account_balance_available(AGENT).unwrap();
    assert_eq!(agent_after, agent_before + deposit_amt);
}

#[test]
fn forfeit_with_valid_verdict_pays_named_maintainer() {
    let (mut chain, contract, _, sk, _) = setup();
    let pr = "bluebridgehq/byline-demo#13";
    let deposit_amt = Amount::from_ccd(75);

    do_deposit(&mut chain, contract, AGENT, pr, deposit_amt).unwrap();
    let maint_before = chain.account_balance_available(MAINTAINER).unwrap();

    let verdict = Verdict {
        contract,
        pr_key: pr.into(),
        depositor: AGENT,
        action: VerdictAction::Forfeit,
    };
    let sig = sign_verdict(&sk, &verdict);
    call_verdict(&mut chain, contract, ADMIN, "forfeit", verdict, sig).unwrap();

    assert_eq!(query_status(&chain, contract, pr), DepositStatus::Forfeited);
    assert_eq!(chain.contract_balance(contract), Some(Amount::zero()));
    let maint_after = chain.account_balance_available(MAINTAINER).unwrap();
    assert_eq!(maint_after, maint_before + deposit_amt);
}

#[test]
fn admin_cannot_move_funds_without_valid_verdict() {
    let (mut chain, contract, _, sk, _) = setup();
    let pr = "bluebridgehq/byline-demo#14";
    do_deposit(&mut chain, contract, AGENT, pr, Amount::from_ccd(40)).unwrap();

    // 1. Admin signs with wrong key
    let (wrong_sk, _) = verdict_keypair(WRONG_SEED);
    let release_v = Verdict {
        contract,
        pr_key: pr.into(),
        depositor: AGENT,
        action: VerdictAction::Release,
    };
    let bad_sig = sign_verdict(&wrong_sk, &release_v);
    let err = call_verdict(&mut chain, contract, ADMIN, "release", release_v.clone(), bad_sig)
        .unwrap_err();
    assert_eq!(
        err.parse_return_value::<ContractError>().unwrap(),
        ContractError::InvalidSignature
    );

    // 2. Admin tries to use a valid Release verdict to call forfeit (wrong action)
    let good_release_sig = sign_verdict(&sk, &release_v);
    let err_action =
        call_verdict(&mut chain, contract, ADMIN, "forfeit", release_v, good_release_sig)
            .unwrap_err();
    assert_eq!(
        err_action.parse_return_value::<ContractError>().unwrap(),
        ContractError::WrongAction
    );

    // Funds remain untouched and Held
    assert_eq!(query_status(&chain, contract, pr), DepositStatus::Held);
    assert_eq!(chain.contract_balance(contract), Some(Amount::from_ccd(40)));
}

#[test]
fn verdict_replay_on_same_pr_rejected() {
    let (mut chain, contract, _, sk, _) = setup();
    let pr = "bluebridgehq/byline-demo#15";
    do_deposit(&mut chain, contract, AGENT, pr, Amount::from_ccd(30)).unwrap();

    let verdict = Verdict {
        contract,
        pr_key: pr.into(),
        depositor: AGENT,
        action: VerdictAction::Release,
    };
    let sig = sign_verdict(&sk, &verdict);
    call_verdict(&mut chain, contract, ADMIN, "release", verdict.clone(), sig).unwrap();

    // Replaying the exact same verdict fails with DepositNotHeld
    let err = call_verdict(&mut chain, contract, ADMIN, "release", verdict, sig).unwrap_err();
    assert_eq!(
        err.parse_return_value::<ContractError>().unwrap(),
        ContractError::DepositNotHeld
    );
}

#[test]
fn verdict_replay_on_another_pr_rejected() {
    let (mut chain, contract, _, sk, _) = setup();
    let pr_a = "bluebridgehq/byline-demo#16";
    let pr_b = "bluebridgehq/byline-demo#17";
    do_deposit(&mut chain, contract, AGENT, pr_a, Amount::from_ccd(20)).unwrap();
    do_deposit(&mut chain, contract, AGENT, pr_b, Amount::from_ccd(20)).unwrap();

    // Verdict signed for pr_a
    let verdict_a = Verdict {
        contract,
        pr_key: pr_a.into(),
        depositor: AGENT,
        action: VerdictAction::Release,
    };
    let sig_a = sign_verdict(&sk, &verdict_a);

    // Attempt to reuse sig_a against pr_b
    let forged_b = Verdict {
        contract,
        pr_key: pr_b.into(),
        depositor: AGENT,
        action: VerdictAction::Release,
    };
    let err = call_verdict(&mut chain, contract, ADMIN, "release", forged_b, sig_a).unwrap_err();
    assert_eq!(
        err.parse_return_value::<ContractError>().unwrap(),
        ContractError::InvalidSignature
    );
    assert_eq!(query_status(&chain, contract, pr_b), DepositStatus::Held);
}

#[test]
fn verdict_replay_on_another_contract_rejected() {
    let (mut chain, contract_a, mod_ref, sk, pk) = setup();
    let registry = registry_of(&chain, contract_a);
    let contract_b = init_instance(&mut chain, mod_ref, registry, pk);
    let pr = "bluebridgehq/byline-demo#18";

    do_deposit(&mut chain, contract_a, AGENT, pr, Amount::from_ccd(20)).unwrap();
    do_deposit(&mut chain, contract_b, AGENT, pr, Amount::from_ccd(20)).unwrap();

    // Verdict signed for contract_a
    let verdict_a = Verdict {
        contract: contract_a,
        pr_key: pr.into(),
        depositor: AGENT,
        action: VerdictAction::Release,
    };
    let sig_a = sign_verdict(&sk, &verdict_a);

    // Replaying verdict_a on contract_b fails with WrongContract
    let err = call_verdict(&mut chain, contract_b, ADMIN, "release", verdict_a, sig_a).unwrap_err();
    assert_eq!(
        err.parse_return_value::<ContractError>().unwrap(),
        ContractError::WrongContract
    );
    assert_eq!(query_status(&chain, contract_b, pr), DepositStatus::Held);
}

#[test]
fn a_forfeit_pays_the_account_fixed_at_deposit_whoever_submits_it() {
    let (mut chain, contract, _, sk, _) = setup();
    let pr = "bluebridgehq/byline-demo#19";
    do_deposit(&mut chain, contract, AGENT, pr, Amount::from_ccd(60)).unwrap();

    // The verdict names no recipient, so whoever relays it cannot redirect the money.
    let verdict = Verdict {
        contract,
        pr_key: pr.into(),
        depositor: AGENT,
        action: VerdictAction::Forfeit,
    };
    let maint_before = chain.account_balance_available(MAINTAINER).unwrap();
    let attacker_before = chain.account_balance_available(ATTACKER).unwrap();
    call_verdict(&mut chain, contract, ATTACKER, "forfeit", verdict.clone(), sign_verdict(&sk, &verdict))
        .unwrap();
    assert_eq!(
        chain.account_balance_available(MAINTAINER).unwrap(),
        maint_before + Amount::from_ccd(60)
    );
    assert!(chain.account_balance_available(ATTACKER).unwrap() <= attacker_before);
    assert_eq!(query_status(&chain, contract, pr), DepositStatus::Forfeited);
}

#[test]
fn release_and_forfeit_on_nonexistent_pr_rejected() {
    let (mut chain, contract, _, sk, _) = setup();
    let missing_pr = "bluebridgehq/byline-demo#999";

    let rel = Verdict {
        contract,
        pr_key: missing_pr.into(),
        depositor: AGENT,
        action: VerdictAction::Release,
    };
    let err_rel = call_verdict(&mut chain, contract, ADMIN, "release", rel.clone(), sign_verdict(&sk, &rel))
        .unwrap_err();
    assert_eq!(
        err_rel.parse_return_value::<ContractError>().unwrap(),
        ContractError::DepositNotFound
    );

    let forf = Verdict {
        contract,
        pr_key: missing_pr.into(),
        depositor: AGENT,
        action: VerdictAction::Forfeit,
    };
    let err_forf =
        call_verdict(&mut chain, contract, ADMIN, "forfeit", forf.clone(), sign_verdict(&sk, &forf))
            .unwrap_err();
    assert_eq!(
        err_forf.parse_return_value::<ContractError>().unwrap(),
        ContractError::DepositNotFound
    );
}

#[test]
fn cross_action_after_settlement_and_redeposit_rejected() {
    let (mut chain, contract, _, sk, _) = setup();
    let pr = "bluebridgehq/byline-demo#20";
    do_deposit(&mut chain, contract, AGENT, pr, Amount::from_ccd(30)).unwrap();

    // Release first
    let rel = Verdict {
        contract,
        pr_key: pr.into(),
        depositor: AGENT,
        action: VerdictAction::Release,
    };
    call_verdict(&mut chain, contract, ADMIN, "release", rel.clone(), sign_verdict(&sk, &rel))
        .unwrap();

    // Even a freshly signed Forfeit verdict on the settled PR must fail
    let forf = Verdict {
        contract,
        pr_key: pr.into(),
        depositor: AGENT,
        action: VerdictAction::Forfeit,
    };
    let err_forf =
        call_verdict(&mut chain, contract, ADMIN, "forfeit", forf.clone(), sign_verdict(&sk, &forf))
            .unwrap_err();
    assert_eq!(
        err_forf.parse_return_value::<ContractError>().unwrap(),
        ContractError::DepositNotHeld
    );

    // Re-depositing for the same PR key is also rejected (preserves audit trail)
    let err_redep = do_deposit(&mut chain, contract, AGENT, pr, Amount::from_ccd(30)).unwrap_err();
    assert_eq!(
        err_redep.parse_return_value::<ContractError>().unwrap(),
        ContractError::AlreadyDeposited
    );
}

#[test]
fn forfeit_verdict_rejected_by_release_entrypoint() {
    let (mut chain, contract, _, sk, _) = setup();
    let pr = "bluebridgehq/byline-demo#21";
    do_deposit(&mut chain, contract, AGENT, pr, Amount::from_ccd(15)).unwrap();

    let forf = Verdict {
        contract,
        pr_key: pr.into(),
        depositor: AGENT,
        action: VerdictAction::Forfeit,
    };
    let sig = sign_verdict(&sk, &forf);
    let err = call_verdict(&mut chain, contract, ADMIN, "release", forf, sig).unwrap_err();
    assert_eq!(
        err.parse_return_value::<ContractError>().unwrap(),
        ContractError::WrongAction
    );
    assert_eq!(query_status(&chain, contract, pr), DepositStatus::Held);
}

#[test]
fn pr_key_boundary_lengths_and_minimum_deposit() {
    let (mut chain, contract, _, sk, _) = setup();

    // Exactly MAX_PR_KEY_LEN (256) bytes succeeds with 1 microCCD
    let max_key = "a".repeat(MAX_PR_KEY_LEN);
    do_deposit(&mut chain, contract, AGENT, &max_key, Amount::from_micro_ccd(1)).unwrap();
    assert_eq!(query_status(&chain, contract, &max_key), DepositStatus::Held);

    // Release 1 microCCD cleanly
    let rel = Verdict {
        contract,
        pr_key: max_key.clone(),
        depositor: AGENT,
        action: VerdictAction::Release,
    };
    call_verdict(&mut chain, contract, ADMIN, "release", rel.clone(), sign_verdict(&sk, &rel))
        .unwrap();
    assert_eq!(query_status(&chain, contract, &max_key), DepositStatus::Released);

    // MAX_PR_KEY_LEN + 1 (257) bytes rejected
    let too_long = "a".repeat(MAX_PR_KEY_LEN + 1);
    let err = do_deposit(&mut chain, contract, AGENT, &too_long, Amount::from_ccd(1)).unwrap_err();
    assert_eq!(
        err.parse_return_value::<ContractError>().unwrap(),
        ContractError::InvalidPrKey
    );
}

#[test]
fn concurrent_deposits_are_isolated_and_emit_events() {
    let (mut chain, contract, _, sk, _) = setup();
    let pr1 = "bluebridgehq/byline-demo#22";
    let pr2 = "bluebridgehq/byline-demo#23";

    let dep1 = do_deposit(&mut chain, contract, AGENT, pr1, Amount::from_ccd(50)).unwrap();
    let dep2 = do_deposit(&mut chain, contract, AGENT_B, pr2, Amount::from_ccd(100)).unwrap();

    // Verify Deposited events
    let ev1: Vec<DepositEvent> = dep1.events().flat_map(|(_, e)| e).map(|e| e.parse().unwrap()).collect();
    assert_eq!(
        ev1,
        vec![DepositEvent::Deposited {
            pr_key: pr1.into(),
            depositor: AGENT,
            amount: Amount::from_ccd(50),
            agent_token: TOKEN_AGENT,
            forfeit_to: Some(MAINTAINER),
        }]
    );
    let ev2: Vec<DepositEvent> = dep2.events().flat_map(|(_, e)| e).map(|e| e.parse().unwrap()).collect();
    assert_eq!(
        ev2,
        vec![DepositEvent::Deposited {
            pr_key: pr2.into(),
            depositor: AGENT_B,
            amount: Amount::from_ccd(100),
            agent_token: TOKEN_AGENT_B,
            forfeit_to: Some(MAINTAINER),
        }]
    );
    assert_eq!(chain.contract_balance(contract), Some(Amount::from_ccd(150)));

    // Release pr1 -> only AGENT refunded, pr2 remains Held
    let agent_a_before = chain.account_balance_available(AGENT).unwrap();
    let rel1 = Verdict {
        contract,
        pr_key: pr1.into(),
        depositor: AGENT,
        action: VerdictAction::Release,
    };
    let rel_res =
        call_verdict(&mut chain, contract, ADMIN, "release", rel1.clone(), sign_verdict(&sk, &rel1))
            .unwrap();
    let rel_events: Vec<DepositEvent> =
        rel_res.events().flat_map(|(_, e)| e).map(|e| e.parse().unwrap()).collect();
    assert_eq!(
        rel_events,
        vec![DepositEvent::Released {
            pr_key: pr1.into(),
            depositor: AGENT,
            amount: Amount::from_ccd(50),
        }]
    );
    assert_eq!(
        chain.account_balance_available(AGENT).unwrap(),
        agent_a_before + Amount::from_ccd(50)
    );
    assert_eq!(query_status_of(&chain, contract, pr2, AGENT_B), DepositStatus::Held);
    assert_eq!(chain.contract_balance(contract), Some(Amount::from_ccd(100)));

    // Forfeit pr2 -> MAINTAINER receives 100 CCD, contract balance hits 0
    let maint_before = chain.account_balance_available(MAINTAINER).unwrap();
    let forf2 = Verdict {
        contract,
        pr_key: pr2.into(),
        depositor: AGENT_B,
        action: VerdictAction::Forfeit,
    };
    let forf_res = call_verdict(
        &mut chain,
        contract,
        ADMIN,
        "forfeit",
        forf2.clone(),
        sign_verdict(&sk, &forf2),
    )
    .unwrap();
    let forf_events: Vec<DepositEvent> =
        forf_res.events().flat_map(|(_, e)| e).map(|e| e.parse().unwrap()).collect();
    assert_eq!(
        forf_events,
        vec![DepositEvent::Forfeited {
            pr_key: pr2.into(),
            depositor: AGENT_B,
            recipient: MAINTAINER,
            amount: Amount::from_ccd(100),
        }]
    );
    assert_eq!(
        chain.account_balance_available(MAINTAINER).unwrap(),
        maint_before + Amount::from_ccd(100)
    );
    assert_eq!(chain.contract_balance(contract), Some(Amount::zero()));
}

#[test]
fn malformed_parameters_rejected_with_parse_params() {
    let (mut chain, contract, _, _, _) = setup();
    let err = chain
        .contract_update(
            SIGNER,
            AGENT,
            Address::Account(AGENT),
            Energy::from(10_000),
            UpdateContractPayload {
                amount: Amount::from_ccd(5),
                address: contract,
                receive_name: OwnedReceiveName::new_unchecked("byline_deposit.deposit".into()),
                message: OwnedParameter::empty(),
            },
        )
        .unwrap_err();
    assert_eq!(
        err.parse_return_value::<ContractError>().unwrap(),
        ContractError::ParseParams
    );
}

#[test]
fn squatting_a_pr_key_does_not_block_the_owner() {
    let (mut chain, contract, _, sk, _) = setup();
    let pr = "bluebridgehq/byline-demo#30";

    // A stranger front runs the owner with dust under the same PR key.
    do_deposit(&mut chain, contract, ATTACKER, pr, Amount::from_micro_ccd(1)).unwrap();
    // The owner's deposit still goes through and is stored on its own.
    do_deposit(&mut chain, contract, AGENT, pr, Amount::from_ccd(10)).unwrap();
    assert_eq!(query_deposit(&chain, contract, pr).unwrap().amount, Amount::from_ccd(10));
    assert_eq!(
        query_deposit_of(&chain, contract, pr, ATTACKER).unwrap().amount,
        Amount::from_micro_ccd(1)
    );

    let agent_before = chain.account_balance_available(AGENT).unwrap();
    let rel = Verdict {
        contract,
        pr_key: pr.into(),
        depositor: AGENT,
        action: VerdictAction::Release,
    };
    call_verdict(&mut chain, contract, ADMIN, "release", rel.clone(), sign_verdict(&sk, &rel))
        .unwrap();
    assert_eq!(
        chain.account_balance_available(AGENT).unwrap(),
        agent_before + Amount::from_ccd(10)
    );
    assert_eq!(query_status_of(&chain, contract, pr, ATTACKER), DepositStatus::Held);
}

#[test]
fn a_verdict_cannot_be_moved_to_another_depositor() {
    let (mut chain, contract, _, sk, _) = setup();
    let pr = "bluebridgehq/byline-demo#31";
    do_deposit(&mut chain, contract, AGENT, pr, Amount::from_ccd(10)).unwrap();
    do_deposit(&mut chain, contract, AGENT_B, pr, Amount::from_ccd(10)).unwrap();

    let for_agent = Verdict {
        contract,
        pr_key: pr.into(),
        depositor: AGENT,
        action: VerdictAction::Forfeit,
    };
    let sig = sign_verdict(&sk, &for_agent);
    let moved = Verdict {
        depositor: AGENT_B,
        ..for_agent
    };
    let err = call_verdict(&mut chain, contract, ADMIN, "forfeit", moved, sig).unwrap_err();
    assert_eq!(
        err.parse_return_value::<ContractError>().unwrap(),
        ContractError::InvalidSignature
    );
    assert_eq!(query_status_of(&chain, contract, pr, AGENT_B), DepositStatus::Held);
}

fn do_reclaim(
    chain: &mut Chain,
    contract: ContractAddress,
    sender: AccountAddress,
    pr_key: &str,
) -> Result<ContractInvokeSuccess, ContractInvokeError> {
    chain.contract_update(
        SIGNER,
        sender,
        Address::Account(sender),
        Energy::from(10_000),
        UpdateContractPayload {
            amount: Amount::zero(),
            address: contract,
            receive_name: OwnedReceiveName::new_unchecked("byline_deposit.reclaim".into()),
            message: OwnedParameter::from_serial(&PrKeyParams {
                pr_key: pr_key.into(),
            })
            .unwrap(),
        },
    )
}

#[test]
fn the_depositor_reclaims_an_unsettled_deposit_after_the_timeout() {
    let (mut chain, contract, _, sk, _) = setup();
    let pr = "bluebridgehq/byline-demo#32";
    do_deposit(&mut chain, contract, AGENT, pr, Amount::from_ccd(10)).unwrap();

    let early = do_reclaim(&mut chain, contract, AGENT, pr).unwrap_err();
    assert_eq!(early.parse_return_value::<ContractError>().unwrap(), ContractError::TooEarly);

    chain.tick_block_time(REFUND_AFTER).unwrap();

    // Only the depositor's own deposit can be reclaimed.
    let other = do_reclaim(&mut chain, contract, ATTACKER, pr).unwrap_err();
    assert_eq!(
        other.parse_return_value::<ContractError>().unwrap(),
        ContractError::DepositNotFound
    );

    let before = chain.account_balance_available(AGENT).unwrap();
    let res = do_reclaim(&mut chain, contract, AGENT, pr).unwrap();
    let events: Vec<DepositEvent> =
        res.events().flat_map(|(_, e)| e).map(|e| e.parse().unwrap()).collect();
    assert_eq!(
        events,
        vec![DepositEvent::Reclaimed {
            pr_key: pr.into(),
            depositor: AGENT,
            amount: Amount::from_ccd(10),
        }]
    );
    // The reclaim transaction's own fee is paid outside the contract.
    assert!(chain.account_balance_available(AGENT).unwrap() > before);
    assert_eq!(chain.contract_balance(contract), Some(Amount::zero()));
    assert_eq!(query_status(&chain, contract, pr), DepositStatus::Released);

    // Nothing is left to reclaim, release or forfeit.
    let again = do_reclaim(&mut chain, contract, AGENT, pr).unwrap_err();
    assert_eq!(
        again.parse_return_value::<ContractError>().unwrap(),
        ContractError::DepositNotHeld
    );
    let rel = Verdict {
        contract,
        pr_key: pr.into(),
        depositor: AGENT,
        action: VerdictAction::Release,
    };
    let err = call_verdict(&mut chain, contract, ADMIN, "release", rel.clone(), sign_verdict(&sk, &rel))
        .unwrap_err();
    assert_eq!(
        err.parse_return_value::<ContractError>().unwrap(),
        ContractError::DepositNotHeld
    );
}

#[test]
fn signing_bytes_match_the_typescript_client() {
    // Same vector as SHARED_VECTOR_HEX in packages/chain/test/deposit.test.ts.
    let verdict = Verdict {
        contract: ContractAddress::new(12900, 0),
        pr_key: "o/r#7".into(),
        depositor: AccountAddress([2; 32]),
        action: VerdictAction::Forfeit,
    };
    const SHARED_VECTOR_HEX: &str = concat!(
        "42594c494e452d564552444943542d5633", // "BYLINE-VERDICT-V3"
        "6432000000000000",                   // index 12900
        "0000000000000000",                   // subindex 0
        "01",                                 // Forfeit
        "0202020202020202020202020202020202020202020202020202020202020202",
        "05000000",                           // pr_key length
        "6f2f722337",                         // "o/r#7"
    );
    let hex: String = verdict_signing_bytes(&verdict)
        .iter()
        .map(|b| format!("{b:02x}"))
        .collect();
    assert_eq!(hex, SHARED_VECTOR_HEX);
}

fn call_waive(
    chain: &mut Chain,
    contract: ContractAddress,
    sender: AccountAddress,
    pr_key: &str,
    depositor: AccountAddress,
) -> Result<ContractInvokeSuccess, ContractInvokeError> {
    chain.contract_update(
        SIGNER,
        sender,
        Address::Account(sender),
        Energy::from(10_000),
        UpdateContractPayload {
            amount: Amount::zero(),
            address: contract,
            receive_name: OwnedReceiveName::new_unchecked("byline_deposit.waive".into()),
            message: OwnedParameter::from_serial(&DepositKey {
                pr_key: pr_key.into(),
                depositor,
            })
            .unwrap(),
        },
    )
}

fn error_of(res: Result<ContractInvokeSuccess, ContractInvokeError>) -> ContractError {
    res.unwrap_err().parse_return_value::<ContractError>().unwrap()
}

#[test]
fn a_deposit_must_come_from_the_agents_owner() {
    let (mut chain, contract, _, _, _) = setup();
    let pr = "bluebridgehq/byline-demo#40";
    let for_token = |token: u64| DepositParams {
        pr_key: pr.into(),
        agent_token: token,
        forfeit_to: Some(MAINTAINER),
    };

    // Someone else's agent.
    let err = do_deposit_with(&mut chain, contract, AGENT, for_token(TOKEN_AGENT_B), Amount::from_ccd(5));
    assert_eq!(error_of(err), ContractError::NotAgentOwner);
    let err = do_deposit_with(&mut chain, contract, ATTACKER, for_token(TOKEN_AGENT), Amount::from_ccd(5));
    assert_eq!(error_of(err), ContractError::NotAgentOwner);
    // No such agent.
    let err = do_deposit_with(&mut chain, contract, AGENT_B, for_token(77), Amount::from_ccd(5));
    assert_eq!(error_of(err), ContractError::AgentNotFound);

    assert_eq!(chain.contract_balance(contract), Some(Amount::zero()));
    assert_eq!(query_status_of(&chain, contract, pr, ATTACKER), DepositStatus::None);
}

#[test]
fn a_revoked_agent_cannot_deposit() {
    let (mut chain, contract, _, _, _) = setup();
    let registry = registry_of(&chain, contract);
    revoke_agent(&mut chain, registry, AGENT_B, TOKEN_AGENT_B);

    let err = do_deposit(&mut chain, contract, AGENT_B, "bluebridgehq/byline-demo#41", Amount::from_ccd(5));
    assert_eq!(error_of(err), ContractError::AgentNotActive);
    // Other agents are not affected.
    do_deposit(&mut chain, contract, AGENT, "bluebridgehq/byline-demo#41", Amount::from_ccd(5)).unwrap();
}

#[test]
fn revoking_an_agent_later_does_not_lock_its_deposit() {
    let (mut chain, contract, _, sk, _) = setup();
    let pr = "bluebridgehq/byline-demo#42";
    do_deposit(&mut chain, contract, AGENT, pr, Amount::from_ccd(8)).unwrap();
    let registry = registry_of(&chain, contract);
    revoke_agent(&mut chain, registry, AGENT, TOKEN_AGENT);

    let rel = Verdict {
        contract,
        pr_key: pr.into(),
        depositor: AGENT,
        action: VerdictAction::Release,
    };
    call_verdict(&mut chain, contract, ADMIN, "release", rel.clone(), sign_verdict(&sk, &rel)).unwrap();
    assert_eq!(query_status(&chain, contract, pr), DepositStatus::Released);
}

#[test]
fn the_forfeit_recipient_cannot_be_the_depositor() {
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
    assert_eq!(error_of(err), ContractError::ForfeitToDepositor);
}

#[test]
fn a_deposit_fails_closed_when_the_registry_cannot_answer() {
    let (mut chain, contract, mod_ref, _, pk) = setup();
    // No contract at this address.
    let nowhere = init_instance(&mut chain, mod_ref, ContractAddress::new(9_999, 0), pk);
    let err = do_deposit(&mut chain, nowhere, AGENT, "bluebridgehq/byline-demo#44", Amount::from_ccd(5));
    assert_eq!(error_of(err), ContractError::RegistryUnavailable);
    // A contract without `agentOf`.
    let wrong = init_instance(&mut chain, mod_ref, contract, pk);
    let err = do_deposit(&mut chain, wrong, AGENT, "bluebridgehq/byline-demo#44", Amount::from_ccd(5));
    assert_eq!(error_of(err), ContractError::RegistryUnavailable);
    assert_eq!(chain.contract_balance(nowhere), Some(Amount::zero()));
    assert_eq!(chain.contract_balance(wrong), Some(Amount::zero()));
}

#[test]
fn a_deposit_without_a_recipient_can_be_released_but_never_forfeited() {
    let (mut chain, contract, _, sk, _) = setup();
    let pr = "bluebridgehq/byline-demo#45";
    do_deposit_with(
        &mut chain,
        contract,
        AGENT,
        DepositParams {
            pr_key: pr.into(),
            agent_token: TOKEN_AGENT,
            forfeit_to: None,
        },
        Amount::from_ccd(12),
    )
    .unwrap();

    let forf = Verdict {
        contract,
        pr_key: pr.into(),
        depositor: AGENT,
        action: VerdictAction::Forfeit,
    };
    let err = call_verdict(&mut chain, contract, ADMIN, "forfeit", forf.clone(), sign_verdict(&sk, &forf));
    assert_eq!(error_of(err), ContractError::NoForfeitRecipient);
    assert_eq!(error_of(call_waive(&mut chain, contract, MAINTAINER, pr, AGENT)), ContractError::NotForfeitRecipient);
    assert_eq!(query_status(&chain, contract, pr), DepositStatus::Held);

    let rel = Verdict {
        action: VerdictAction::Release,
        ..forf
    };
    call_verdict(&mut chain, contract, ADMIN, "release", rel.clone(), sign_verdict(&sk, &rel)).unwrap();
    assert_eq!(query_status(&chain, contract, pr), DepositStatus::Released);
}

#[test]
fn the_maintainer_can_return_a_deposit_without_byline() {
    let (mut chain, contract, _, sk, _) = setup();
    let pr = "bluebridgehq/byline-demo#46";
    do_deposit(&mut chain, contract, AGENT, pr, Amount::from_ccd(20)).unwrap();

    for stranger in [ADMIN, AGENT, ATTACKER, AGENT_B] {
        let err = call_waive(&mut chain, contract, stranger, pr, AGENT);
        assert_eq!(error_of(err), ContractError::NotForfeitRecipient);
    }
    assert_eq!(
        error_of(call_waive(&mut chain, contract, MAINTAINER, "bluebridgehq/byline-demo#0", AGENT)),
        ContractError::DepositNotFound
    );

    let before = chain.account_balance_available(AGENT).unwrap();
    let res = call_waive(&mut chain, contract, MAINTAINER, pr, AGENT).unwrap();
    let events: Vec<DepositEvent> =
        res.events().flat_map(|(_, e)| e).map(|e| e.parse().unwrap()).collect();
    assert_eq!(
        events,
        vec![DepositEvent::Waived {
            pr_key: pr.into(),
            depositor: AGENT,
            amount: Amount::from_ccd(20),
        }]
    );
    assert_eq!(chain.account_balance_available(AGENT).unwrap(), before + Amount::from_ccd(20));
    assert_eq!(query_status(&chain, contract, pr), DepositStatus::Released);
    assert_eq!(chain.contract_balance(contract), Some(Amount::zero()));

    // Settled once: no second waive and no forfeit afterwards.
    assert_eq!(error_of(call_waive(&mut chain, contract, MAINTAINER, pr, AGENT)), ContractError::DepositNotHeld);
    let forf = Verdict {
        contract,
        pr_key: pr.into(),
        depositor: AGENT,
        action: VerdictAction::Forfeit,
    };
    let err = call_verdict(&mut chain, contract, ADMIN, "forfeit", forf.clone(), sign_verdict(&sk, &forf));
    assert_eq!(error_of(err), ContractError::DepositNotHeld);
}

#[test]
fn view_deposit_bytes_match_the_typescript_client() {
    // Same bytes as RECORD_VECTOR_HEX in packages/chain/test/deposit.test.ts.
    let record = Some(DepositRecord {
        depositor: AccountAddress([2; 32]),
        amount: Amount::from_ccd(10),
        status: DepositStatus::Held,
        deposited_at: Timestamp::from_timestamp_millis(0),
        agent_token: 1646,
        forfeit_to: Some(AccountAddress([3; 32])),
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
            "01",               // Held
            "0000000000000000", // deposited_at
            "6e06000000000000", // agent token 1646
            "01",
            "0303030303030303030303030303030303030303030303030303030303030303",
        )
    );
}

#[test]
fn a_forfeit_to_an_account_that_does_not_exist_fails_and_leaves_the_deposit_refundable() {
    let (mut chain, contract, _, sk, _) = setup();
    let pr = "bluebridgehq/byline-demo#47";
    // A valid address shape that no account on chain has.
    let nobody = AccountAddress([77; 32]);
    let params = DepositParams {
        pr_key: pr.into(),
        agent_token: TOKEN_AGENT,
        forfeit_to: Some(nobody),
    };
    do_deposit_with(&mut chain, contract, AGENT, params, Amount::from_ccd(10)).unwrap();

    let forf = Verdict {
        contract,
        pr_key: pr.into(),
        depositor: AGENT,
        action: VerdictAction::Forfeit,
    };
    let err = call_verdict(&mut chain, contract, ADMIN, "forfeit", forf.clone(), sign_verdict(&sk, &forf));
    assert_eq!(error_of(err), ContractError::TransferFailed);
    assert_eq!(query_status(&chain, contract, pr), DepositStatus::Held);

    // The money is not stuck: a release still pays the depositor back.
    let rel = Verdict {
        action: VerdictAction::Release,
        ..forf
    };
    let before = chain.account_balance_available(AGENT).unwrap();
    call_verdict(&mut chain, contract, ADMIN, "release", rel.clone(), sign_verdict(&sk, &rel)).unwrap();
    assert_eq!(chain.account_balance_available(AGENT).unwrap(), before + Amount::from_ccd(10));
    assert_eq!(query_status(&chain, contract, pr), DepositStatus::Released);
}
