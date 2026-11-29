//! Run with: cargo concordium test --out concordium-out/module.wasm.v1
use byline_deposit::*;
use concordium_smart_contract_testing::*;
use concordium_std::{PublicKeyEd25519, SignatureEd25519};
use ed25519_dalek::{Signer as _, SigningKey};

const ADMIN: AccountAddress = AccountAddress([1; 32]);
const AGENT: AccountAddress = AccountAddress([2; 32]);
const MAINTAINER: AccountAddress = AccountAddress([3; 32]);
const SIGNER: Signer = Signer::with_one_key();

const VERDICT_SEED: [u8; 32] = [42; 32];
const WRONG_SEED: [u8; 32] = [99; 32];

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

    let (sk, pk) = verdict_keypair(VERDICT_SEED);

    let module = module_load_output()
        .ok()
        .or_else(|| module_load_v1("concordium-out/module.wasm.v1").ok())
        .expect("module built (run `cargo concordium test --out concordium-out/module.wasm.v1`)");
    let deployment = chain.module_deploy_v1(SIGNER, ADMIN, module).unwrap();
    let init = init_instance(&mut chain, deployment.module_reference, pk);
    (chain, init, deployment.module_reference, sk, pk)
}

fn init_instance(
    chain: &mut Chain,
    mod_ref: ModuleReference,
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
                param: OwnedParameter::from_serial(&InitParams { verdict_key }).unwrap(),
            },
        )
        .unwrap()
        .contract_address
}

fn do_deposit(
    chain: &mut Chain,
    contract: ContractAddress,
    sender: AccountAddress,
    pr_key: &str,
    amount: Amount,
) -> Result<ContractInvokeSuccess, ContractInvokeError> {
    chain.contract_update(
        SIGNER,
        sender,
        Address::Account(sender),
        Energy::from(10_000),
        UpdateContractPayload {
            amount,
            address: contract,
            receive_name: OwnedReceiveName::new_unchecked("byline_deposit.deposit".into()),
            message: OwnedParameter::from_serial(&DepositParams {
                pr_key: pr_key.into(),
            })
            .unwrap(),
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

fn query_status(chain: &Chain, contract: ContractAddress, pr_key: &str) -> DepositStatus {
    let res = chain
        .contract_invoke(
            ADMIN,
            Address::Account(ADMIN),
            Energy::from(10_000),
            UpdateContractPayload {
                amount: Amount::zero(),
                address: contract,
                receive_name: OwnedReceiveName::new_unchecked("byline_deposit.view_status".into()),
                message: OwnedParameter::from_serial(&ViewDepositParams {
                    pr_key: pr_key.into(),
                })
                .unwrap(),
            },
        )
        .unwrap();
    res.parse_return_value().unwrap()
}

fn query_deposit(chain: &Chain, contract: ContractAddress, pr_key: &str) -> Option<DepositRecord> {
    let res = chain
        .contract_invoke(
            ADMIN,
            Address::Account(ADMIN),
            Energy::from(10_000),
            UpdateContractPayload {
                amount: Amount::zero(),
                address: contract,
                receive_name: OwnedReceiveName::new_unchecked("byline_deposit.view_deposit".into()),
                message: OwnedParameter::from_serial(&ViewDepositParams {
                    pr_key: pr_key.into(),
                })
                .unwrap(),
            },
        )
        .unwrap();
    res.parse_return_value().unwrap()
}

#[test]
fn init_stores_admin_and_verdict_key() {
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
    assert_eq!(config.verdict_key, pk);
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
        action: VerdictAction::Forfeit {
            recipient: MAINTAINER,
        },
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
        action: VerdictAction::Release,
    };
    let sig_a = sign_verdict(&sk, &verdict_a);

    // Attempt to reuse sig_a against pr_b
    let forged_b = Verdict {
        contract,
        pr_key: pr_b.into(),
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
    let contract_b = init_instance(&mut chain, mod_ref, pk);
    let pr = "bluebridgehq/byline-demo#18";

    do_deposit(&mut chain, contract_a, AGENT, pr, Amount::from_ccd(20)).unwrap();
    do_deposit(&mut chain, contract_b, AGENT, pr, Amount::from_ccd(20)).unwrap();

    // Verdict signed for contract_a
    let verdict_a = Verdict {
        contract: contract_a,
        pr_key: pr.into(),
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
