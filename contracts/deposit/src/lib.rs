//! # byline_deposit
//!
//! Refundable deposits for AI agent pull requests in CCD.
//!
//! Entrypoints:
//! * `deposit(pr_key)` payable: the agent locks CCD against one PR (`"owner/repo#123"`).
//! * `release(verdict, signature)`: refund the depositor after merge.
//! * `forfeit(verdict, signature)`: pay the named maintainer after `/byline spam`.
//! * `view_config()`, `view_deposit(pr_key)`, `view_status(pr_key)`: read-only views.
//!
//! Security invariant:
//! Payouts ONLY happen with an Ed25519 verdict signed by `verdict_key` and verified on chain.
//! The verdict binds the contract address, action (and recipient for forfeit), and `pr_key`,
//! preventing replay across PRs, actions, or contract instances. There is NO admin withdrawal path.
#![no_std]
use concordium_std::*;

pub const VERDICT_DOMAIN_PREFIX: &[u8] = b"BYLINE-VERDICT-V1";
pub const MAX_PR_KEY_LEN: usize = 256;

#[derive(Serialize, SchemaType)]
pub struct InitParams {
    /// Byline's Ed25519 public key used to sign release and forfeit verdicts.
    pub verdict_key: PublicKeyEd25519,
}

#[derive(Serialize, SchemaType, Clone, PartialEq, Eq, Debug)]
pub struct Config {
    pub admin: AccountAddress,
    pub verdict_key: PublicKeyEd25519,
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
    /// Release (refund depositor) or Forfeit (pay maintainer).
    pub action: VerdictAction,
}

#[derive(Serialize, SchemaType, Clone, PartialEq, Eq, Debug)]
pub struct VerdictParams {
    pub verdict: Verdict,
    pub signature: SignatureEd25519,
}

#[derive(Serialize, SchemaType, Clone, PartialEq, Eq, Debug)]
pub struct ViewDepositParams {
    pub pr_key: String,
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
        recipient: AccountAddress,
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
    /// Only account addresses may place deposits.
    ContractSenderNotAllowed,
    /// A deposit already exists for this PR key.
    AlreadyDeposited,
    /// No deposit exists for this PR key.
    DepositNotFound,
    /// The deposit has already been released or forfeited.
    DepositNotHeld,
    /// Verdict contract address does not match this contract instance.
    WrongContract,
    /// Verdict action does not match the called entrypoint.
    WrongAction,
    /// Ed25519 verdict signature failed verification.
    InvalidSignature,
}

#[derive(Serial, DeserialWithState)]
#[concordium(state_parameter = "S")]
pub struct State<S = StateApi> {
    pub admin: AccountAddress,
    pub verdict_key: PublicKeyEd25519,
    pub deposits: StateMap<String, DepositRecord, S>,
}

/// Deterministic canonical byte representation signed by Byline's Ed25519 verdict key.
///
/// Layout:
/// `b"BYLINE-VERDICT-V1" || contract.index (u64 LE) || contract.subindex (u64 LE)
///  || action_tag (0 = Release, 1 = Forfeit) || [recipient (32 bytes) if Forfeit]
///  || pr_key.len() (u32 LE) || pr_key.as_bytes()`
pub fn verdict_signing_bytes(verdict: &Verdict) -> Vec<u8> {
    let mut out = Vec::with_capacity(
        VERDICT_DOMAIN_PREFIX.len() + 8 + 8 + 1 + 32 + 4 + verdict.pr_key.len(),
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
    let key_bytes = verdict.pr_key.as_bytes();
    out.extend_from_slice(&(key_bytes.len() as u32).to_le_bytes());
    out.extend_from_slice(key_bytes);
    out
}

#[init(contract = "byline_deposit", parameter = "InitParams")]
fn init(ctx: &InitContext, state_builder: &mut StateBuilder) -> InitResult<State> {
    let params: InitParams = ctx.parameter_cursor().get()?;
    Ok(State {
        admin: ctx.init_origin(),
        verdict_key: params.verdict_key,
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
    ensure!(
        !params.pr_key.is_empty() && params.pr_key.len() <= MAX_PR_KEY_LEN,
        ContractError::InvalidPrKey
    );
    let depositor = match ctx.sender() {
        Address::Account(acc) => acc,
        Address::Contract(_) => bail!(ContractError::ContractSenderNotAllowed),
    };
    let state = host.state_mut();
    ensure!(
        state.deposits.get(&params.pr_key).is_none(),
        ContractError::AlreadyDeposited
    );
    let _ = state.deposits.insert(
        params.pr_key.clone(),
        DepositRecord {
            depositor,
            amount,
            status: DepositStatus::Held,
        },
    );
    logger.log(&DepositEvent::Deposited {
        pr_key: params.pr_key,
        depositor,
        amount,
    })?;
    Ok(())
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
        params.verdict.contract == ctx.self_address(),
        ContractError::WrongContract
    );
    ensure!(
        matches!(params.verdict.action, VerdictAction::Release),
        ContractError::WrongAction
    );
    let verdict_key = host.state().verdict_key;
    let msg = verdict_signing_bytes(&params.verdict);
    ensure!(
        crypto_primitives.verify_ed25519_signature(verdict_key, params.signature, &msg),
        ContractError::InvalidSignature
    );

    let (depositor, amount) = {
        let mut entry = host
            .state_mut()
            .deposits
            .entry(params.verdict.pr_key.clone())
            .occupied_or(ContractError::DepositNotFound)?;
        ensure!(
            entry.status == DepositStatus::Held,
            ContractError::DepositNotHeld
        );
        // Update state before external transfer (checks-effects-interactions).
        entry.status = DepositStatus::Released;
        (entry.depositor, entry.amount)
    };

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
    ensure!(
        params.verdict.contract == ctx.self_address(),
        ContractError::WrongContract
    );
    let recipient = match params.verdict.action {
        VerdictAction::Forfeit { recipient } => recipient,
        VerdictAction::Release => bail!(ContractError::WrongAction),
    };
    let verdict_key = host.state().verdict_key;
    let msg = verdict_signing_bytes(&params.verdict);
    ensure!(
        crypto_primitives.verify_ed25519_signature(verdict_key, params.signature, &msg),
        ContractError::InvalidSignature
    );

    let amount = {
        let mut entry = host
            .state_mut()
            .deposits
            .entry(params.verdict.pr_key.clone())
            .occupied_or(ContractError::DepositNotFound)?;
        ensure!(
            entry.status == DepositStatus::Held,
            ContractError::DepositNotHeld
        );
        // Update state before external transfer (checks-effects-interactions).
        entry.status = DepositStatus::Forfeited;
        entry.amount
    };

    host.invoke_transfer(&recipient, amount)?;
    logger.log(&DepositEvent::Forfeited {
        pr_key: params.verdict.pr_key,
        recipient,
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
    })
}

#[receive(
    contract = "byline_deposit",
    name = "view_deposit",
    parameter = "ViewDepositParams",
    return_value = "Option<DepositRecord>"
)]
fn view_deposit(
    ctx: &ReceiveContext,
    host: &Host<State>,
) -> ReceiveResult<Option<DepositRecord>> {
    let params: ViewDepositParams = ctx.parameter_cursor().get()?;
    Ok(host.state().deposits.get(&params.pr_key).map(|r| r.clone()))
}

#[receive(
    contract = "byline_deposit",
    name = "view_status",
    parameter = "ViewDepositParams",
    return_value = "DepositStatus"
)]
fn view_status(ctx: &ReceiveContext, host: &Host<State>) -> ReceiveResult<DepositStatus> {
    let params: ViewDepositParams = ctx.parameter_cursor().get()?;
    Ok(host
        .state()
        .deposits
        .get(&params.pr_key)
        .map(|r| r.status)
        .unwrap_or(DepositStatus::None))
}
