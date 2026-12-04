//! # byline_deposit
//!
//! Refundable deposits for AI agent pull requests in CCD.
//!
//! Entrypoints:
//! * `deposit(pr_key)` payable: the sender locks CCD against one PR (`"owner/repo#123"`).
//! * `release(verdict, signature)`: refund the depositor after merge or close.
//! * `forfeit(verdict, signature)`: pay the named maintainer after `/byline spam`.
//! * `reclaim(pr_key)`: the depositor takes a still held deposit back once `refund_after` has
//!   passed, so funds never stay locked if Byline stops answering.
//! * `view_config()`, `view_deposit(key)`, `view_status(key)`: read-only views.
//!
//! Security invariants:
//! * Deposits are keyed by PR key AND depositor, so nobody can squat a PR key and block the
//!   agent owner's deposit.
//! * Verdict payouts ONLY happen with an Ed25519 verdict signed by `verdict_key` and verified on
//!   chain. The verdict binds the contract address, action (and recipient for forfeit), the
//!   depositor and `pr_key`, preventing replay across PRs, depositors, actions or instances.
//! * There is NO admin withdrawal path.
#![no_std]
use concordium_std::*;

pub const VERDICT_DOMAIN_PREFIX: &[u8] = b"BYLINE-VERDICT-V2";
pub const MAX_PR_KEY_LEN: usize = 256;

#[derive(Serialize, SchemaType)]
pub struct InitParams {
    /// Byline's Ed25519 public key used to sign release and forfeit verdicts.
    pub verdict_key: PublicKeyEd25519,
    /// How long after depositing the depositor may reclaim a deposit nobody settled.
    pub refund_after: Duration,
}

#[derive(Serialize, SchemaType, Clone, PartialEq, Eq, Debug)]
pub struct Config {
    pub admin: AccountAddress,
    pub verdict_key: PublicKeyEd25519,
    pub refund_after: Duration,
}

#[derive(Serialize, SchemaType, Clone, Copy, PartialEq, Eq, Debug)]
pub enum DepositStatus {
    None,
    Held,
    Released,
    Forfeited,
}

#[derive(Serialize, SchemaType, Clone, PartialEq, Eq, Debug)]
pub struct DepositRecord {
    pub depositor: AccountAddress,
    pub amount: Amount,
    pub status: DepositStatus,
    pub deposited_at: Timestamp,
}

/// One deposit: a PR and the account that paid for it.
#[derive(Serialize, SchemaType, Clone, PartialEq, Eq, Debug)]
pub struct DepositKey {
    /// Stable PR key: "owner/repo#123".
    pub pr_key: String,
    pub depositor: AccountAddress,
}

#[derive(Serialize, SchemaType, Clone, PartialEq, Eq, Debug)]
pub struct DepositParams {
    /// Stable PR key: "owner/repo#123".
    pub pr_key: String,
}

#[derive(Serialize, SchemaType, Clone, PartialEq, Eq, Debug)]
pub enum VerdictAction {
    Release,
    Forfeit { recipient: AccountAddress },
}

#[derive(Serialize, SchemaType, Clone, PartialEq, Eq, Debug)]
pub struct Verdict {
    /// Bound contract address to prevent cross-contract replay.
    pub contract: ContractAddress,
    /// Stable PR key: "owner/repo#123".
    pub pr_key: String,
    /// The account whose deposit this verdict settles.
    pub depositor: AccountAddress,
    /// Release (refund depositor) or Forfeit (pay maintainer).
    pub action: VerdictAction,
}

#[derive(Serialize, SchemaType, Clone, PartialEq, Eq, Debug)]
pub struct VerdictParams {
    pub verdict: Verdict,
    pub signature: SignatureEd25519,
}

#[derive(Serialize, SchemaType, Debug, PartialEq, Eq)]
pub enum DepositEvent {
    Deposited {
        pr_key: String,
        depositor: AccountAddress,
        amount: Amount,
    },
    Released {
        pr_key: String,
        depositor: AccountAddress,
        amount: Amount,
    },
    Forfeited {
        pr_key: String,
        depositor: AccountAddress,
        recipient: AccountAddress,
        amount: Amount,
    },
    Reclaimed {
        pr_key: String,
        depositor: AccountAddress,
        amount: Amount,
    },
}

#[derive(Debug, PartialEq, Eq, Reject, Serialize, SchemaType)]
pub enum ContractError {
    #[from(ParseError)]
    ParseParams,
    #[from(LogError)]
    LogFull,
    #[from(TransferError)]
    TransferFailed,
    /// Deposit amount must be strictly greater than 0 microCCD.
    ZeroDeposit,
    /// PR key must be non-empty and at most MAX_PR_KEY_LEN bytes.
    InvalidPrKey,
    /// Only account addresses may place or reclaim deposits.
    ContractSenderNotAllowed,
    /// This account already deposited for this PR key.
    AlreadyDeposited,
    /// No deposit exists for this PR key and depositor.
    DepositNotFound,
    /// The deposit has already been released, forfeited or reclaimed.
    DepositNotHeld,
    /// Verdict contract address does not match this contract instance.
    WrongContract,
    /// Verdict action does not match the called entrypoint.
    WrongAction,
    /// Ed25519 verdict signature failed verification.
    InvalidSignature,
    /// The deposit can only be reclaimed once `refund_after` has passed.
    TooEarly,
}

#[derive(Serial, DeserialWithState)]
#[concordium(state_parameter = "S")]
pub struct State<S = StateApi> {
    pub admin: AccountAddress,
    pub verdict_key: PublicKeyEd25519,
    pub refund_after: Duration,
    pub deposits: StateMap<DepositKey, DepositRecord, S>,
}

/// Deterministic canonical byte representation signed by Byline's Ed25519 verdict key.
///
/// Layout:
/// `b"BYLINE-VERDICT-V2" || contract.index (u64 LE) || contract.subindex (u64 LE)
///  || action_tag (0 = Release, 1 = Forfeit) || [recipient (32 bytes) if Forfeit]
///  || depositor (32 bytes) || pr_key.len() (u32 LE) || pr_key.as_bytes()`
pub fn verdict_signing_bytes(verdict: &Verdict) -> Vec<u8> {
    let mut out = Vec::with_capacity(
        VERDICT_DOMAIN_PREFIX.len() + 8 + 8 + 1 + 32 + 32 + 4 + verdict.pr_key.len(),
    );
    out.extend_from_slice(VERDICT_DOMAIN_PREFIX);
    out.extend_from_slice(&verdict.contract.index.to_le_bytes());
    out.extend_from_slice(&verdict.contract.subindex.to_le_bytes());
    match verdict.action {
        VerdictAction::Release => {
            out.push(0u8);
        }
        VerdictAction::Forfeit { recipient } => {
            out.push(1u8);
            out.extend_from_slice(&recipient.0);
        }
    }
    out.extend_from_slice(&verdict.depositor.0);
    let key_bytes = verdict.pr_key.as_bytes();
    out.extend_from_slice(&(key_bytes.len() as u32).to_le_bytes());
    out.extend_from_slice(key_bytes);
    out
}

fn sender_account(ctx: &ReceiveContext) -> Result<AccountAddress, ContractError> {
    match ctx.sender() {
        Address::Account(acc) => Ok(acc),
        Address::Contract(_) => bail!(ContractError::ContractSenderNotAllowed),
    }
}

fn check_pr_key(pr_key: &str) -> Result<(), ContractError> {
    ensure!(
        !pr_key.is_empty() && pr_key.len() <= MAX_PR_KEY_LEN,
        ContractError::InvalidPrKey
    );
    Ok(())
}

#[init(contract = "byline_deposit", parameter = "InitParams")]
fn init(ctx: &InitContext, state_builder: &mut StateBuilder) -> InitResult<State> {
    let params: InitParams = ctx.parameter_cursor().get()?;
    Ok(State {
        admin: ctx.init_origin(),
        verdict_key: params.verdict_key,
        refund_after: params.refund_after,
        deposits: state_builder.new_map(),
    })
}

#[receive(
    contract = "byline_deposit",
    name = "deposit",
    parameter = "DepositParams",
    error = "ContractError",
    payable,
    mutable,
    enable_logger
)]
fn deposit(
    ctx: &ReceiveContext,
    host: &mut Host<State>,
    amount: Amount,
    logger: &mut impl HasLogger,
) -> Result<(), ContractError> {
    ensure!(amount > Amount::zero(), ContractError::ZeroDeposit);
    let params: DepositParams = ctx.parameter_cursor().get()?;
    check_pr_key(&params.pr_key)?;
    let depositor = sender_account(ctx)?;
    let key = DepositKey {
        pr_key: params.pr_key.clone(),
        depositor,
    };
    let now = ctx.metadata().slot_time();
    let state = host.state_mut();
    ensure!(
        state.deposits.get(&key).is_none(),
        ContractError::AlreadyDeposited
    );
    let _ = state.deposits.insert(
        key,
        DepositRecord {
            depositor,
            amount,
            status: DepositStatus::Held,
            deposited_at: now,
        },
    );
    logger.log(&DepositEvent::Deposited {
        pr_key: params.pr_key,
        depositor,
        amount,
    })?;
    Ok(())
}

/// Checks the verdict and marks the deposit it names as settled. Returns the amount.
fn settle(
    ctx: &ReceiveContext,
    host: &mut Host<State>,
    crypto_primitives: &impl HasCryptoPrimitives,
    verdict: &Verdict,
    signature: SignatureEd25519,
    to: DepositStatus,
) -> Result<Amount, ContractError> {
    ensure!(
        verdict.contract == ctx.self_address(),
        ContractError::WrongContract
    );
    let verdict_key = host.state().verdict_key;
    let msg = verdict_signing_bytes(verdict);
    ensure!(
        crypto_primitives.verify_ed25519_signature(verdict_key, signature, &msg),
        ContractError::InvalidSignature
    );
    let key = DepositKey {
        pr_key: verdict.pr_key.clone(),
        depositor: verdict.depositor,
    };
    let mut entry = host
        .state_mut()
        .deposits
        .entry(key)
        .occupied_or(ContractError::DepositNotFound)?;
    ensure!(
        entry.status == DepositStatus::Held,
        ContractError::DepositNotHeld
    );
    // Update state before the external transfer (checks-effects-interactions).
    entry.status = to;
    Ok(entry.amount)
}

#[receive(
    contract = "byline_deposit",
    name = "release",
    parameter = "VerdictParams",
    error = "ContractError",
    mutable,
    crypto_primitives,
    enable_logger
)]
fn release(
    ctx: &ReceiveContext,
    host: &mut Host<State>,
    logger: &mut impl HasLogger,
    crypto_primitives: &impl HasCryptoPrimitives,
) -> Result<(), ContractError> {
    let params: VerdictParams = ctx.parameter_cursor().get()?;
    ensure!(
        matches!(params.verdict.action, VerdictAction::Release),
        ContractError::WrongAction
    );
    let amount = settle(
        ctx,
        host,
        crypto_primitives,
        &params.verdict,
        params.signature,
        DepositStatus::Released,
    )?;
    let depositor = params.verdict.depositor;
    host.invoke_transfer(&depositor, amount)?;
    logger.log(&DepositEvent::Released {
        pr_key: params.verdict.pr_key,
        depositor,
        amount,
    })?;
    Ok(())
}

#[receive(
    contract = "byline_deposit",
    name = "forfeit",
    parameter = "VerdictParams",
    error = "ContractError",
    mutable,
    crypto_primitives,
    enable_logger
)]
fn forfeit(
    ctx: &ReceiveContext,
    host: &mut Host<State>,
    logger: &mut impl HasLogger,
    crypto_primitives: &impl HasCryptoPrimitives,
) -> Result<(), ContractError> {
    let params: VerdictParams = ctx.parameter_cursor().get()?;
    let recipient = match params.verdict.action {
        VerdictAction::Forfeit { recipient } => recipient,
        VerdictAction::Release => bail!(ContractError::WrongAction),
    };
    let amount = settle(
        ctx,
        host,
        crypto_primitives,
        &params.verdict,
        params.signature,
        DepositStatus::Forfeited,
    )?;
    host.invoke_transfer(&recipient, amount)?;
    logger.log(&DepositEvent::Forfeited {
        pr_key: params.verdict.pr_key,
        depositor: params.verdict.depositor,
        recipient,
        amount,
    })?;
    Ok(())
}

#[receive(
    contract = "byline_deposit",
    name = "reclaim",
    parameter = "DepositParams",
    error = "ContractError",
    mutable,
    enable_logger
)]
fn reclaim(
    ctx: &ReceiveContext,
    host: &mut Host<State>,
    logger: &mut impl HasLogger,
) -> Result<(), ContractError> {
    let params: DepositParams = ctx.parameter_cursor().get()?;
    let depositor = sender_account(ctx)?;
    let now = ctx.metadata().slot_time();
    let refund_after = host.state().refund_after;
    let key = DepositKey {
        pr_key: params.pr_key.clone(),
        depositor,
    };
    let amount = {
        let mut entry = host
            .state_mut()
            .deposits
            .entry(key)
            .occupied_or(ContractError::DepositNotFound)?;
        ensure!(
            entry.status == DepositStatus::Held,
            ContractError::DepositNotHeld
        );
        let due = entry
            .deposited_at
            .checked_add(refund_after)
            .unwrap_or(Timestamp::from_timestamp_millis(u64::MAX));
        ensure!(now >= due, ContractError::TooEarly);
        entry.status = DepositStatus::Released;
        entry.amount
    };
    host.invoke_transfer(&depositor, amount)?;
    logger.log(&DepositEvent::Reclaimed {
        pr_key: params.pr_key,
        depositor,
        amount,
    })?;
    Ok(())
}

#[receive(contract = "byline_deposit", name = "view_config", return_value = "Config")]
fn view_config(_ctx: &ReceiveContext, host: &Host<State>) -> ReceiveResult<Config> {
    let s = host.state();
    Ok(Config {
        admin: s.admin,
        verdict_key: s.verdict_key,
        refund_after: s.refund_after,
    })
}

#[receive(
    contract = "byline_deposit",
    name = "view_deposit",
    parameter = "DepositKey",
    return_value = "Option<DepositRecord>"
)]
fn view_deposit(
    ctx: &ReceiveContext,
    host: &Host<State>,
) -> ReceiveResult<Option<DepositRecord>> {
    let key: DepositKey = ctx.parameter_cursor().get()?;
    Ok(host.state().deposits.get(&key).map(|r| r.clone()))
}

#[receive(
    contract = "byline_deposit",
    name = "view_status",
    parameter = "DepositKey",
    return_value = "DepositStatus"
)]
fn view_status(ctx: &ReceiveContext, host: &Host<State>) -> ReceiveResult<DepositStatus> {
    let key: DepositKey = ctx.parameter_cursor().get()?;
    Ok(host
        .state()
        .deposits
        .get(&key)
        .map(|r| r.status)
        .unwrap_or(DepositStatus::None))
}
