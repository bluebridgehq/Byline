//! # byline_deposit
//!
//! Refundable deposits for AI agent pull requests in CCD.
//!
//! Entrypoints:
//! * `deposit(pr_key, agent_token, forfeit_to)` payable: the owner (or agent wallet) of a
//!   CIS-8004 agent locks CCD against one PR (`"owner/repo#123"`). The contract asks the Agent
//!   Registry on chain that the agent exists, is Active and belongs to the sender.
//! * `release(verdict, signature)`: refund the depositor after merge or close.
//! * `forfeit(verdict, signature)`: pay the `forfeit_to` account fixed at deposit time.
//! * `waive(key)`: the `forfeit_to` account returns the deposit to the depositor, no verdict.
//! * `reclaim(pr_key)`: the depositor takes a still held deposit back once `refund_after` has
//!   passed, so funds never stay locked if Byline stops answering.
//! * `view_config()`, `view_deposit(key)`, `view_status(key)`: read-only views.
//!
//! Security invariants:
//! * Deposits are keyed by PR key AND depositor, so nobody can squat a PR key and block the
//!   agent owner's deposit.
//! * Verdict payouts ONLY happen with an Ed25519 verdict signed by `verdict_key` and verified on
//!   chain. The verdict binds the contract address, action, the depositor and `pr_key`,
//!   preventing replay across PRs, depositors, actions or instances.
//! * The verdict key cannot choose where a forfeit goes: the recipient is part of the deposit.
//! * There is NO admin withdrawal path.
#![no_std]
use concordium_std::*;

pub const VERDICT_DOMAIN_PREFIX: &[u8] = b"BYLINE-VERDICT-V3";
pub const MAX_PR_KEY_LEN: usize = 256;

#[derive(Serialize, SchemaType)]
pub struct InitParams {
    /// The CIS-8004 Agent Registry asked about every deposit.
    pub registry: ContractAddress,
    /// Byline's Ed25519 public key used to sign release and forfeit verdicts.
    pub verdict_key: PublicKeyEd25519,
    /// How long after depositing the depositor may reclaim a deposit nobody settled.
    pub refund_after: Duration,
}

#[derive(Serialize, SchemaType, Clone, PartialEq, Eq, Debug)]
pub struct Config {
    pub admin: AccountAddress,
    pub registry: ContractAddress,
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
    /// The CIS-8004 agent this deposit vouches for.
    pub agent_token: u64,
    /// Who a forfeit pays. `None` means the deposit can never be forfeited.
    pub forfeit_to: Option<AccountAddress>,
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
    /// CIS-8004 token id of the agent that opened the PR.
    pub agent_token: u64,
    /// The maintainer account a forfeit pays, from the repo's policy.
    pub forfeit_to: Option<AccountAddress>,
}

#[derive(Serialize, SchemaType, Clone, PartialEq, Eq, Debug)]
pub struct PrKeyParams {
    /// Stable PR key: "owner/repo#123".
    pub pr_key: String,
}

#[derive(Serialize, SchemaType, Clone, Copy, PartialEq, Eq, Debug)]
pub enum VerdictAction {
    Release,
    Forfeit,
}

#[derive(Serialize, SchemaType, Clone, PartialEq, Eq, Debug)]
pub struct Verdict {
    /// Bound contract address to prevent cross-contract replay.
    pub contract: ContractAddress,
    /// Stable PR key: "owner/repo#123".
    pub pr_key: String,
    /// The account whose deposit this verdict settles.
    pub depositor: AccountAddress,
    /// Release (refund depositor) or Forfeit (pay `forfeit_to`).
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
        agent_token: u64,
        forfeit_to: Option<AccountAddress>,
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
    Waived {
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
    /// The Agent Registry could not be asked, or gave an answer this contract cannot read.
    RegistryUnavailable,
    /// The Agent Registry has no agent with this token id.
    AgentNotFound,
    /// The agent has been revoked.
    AgentNotActive,
    /// The sender is neither the agent's owner account nor its agent wallet.
    NotAgentOwner,
    /// A forfeit cannot pay the depositor back.
    ForfeitToDepositor,
    /// This deposit names no `forfeit_to` account.
    NoForfeitRecipient,
    /// Only the `forfeit_to` account may waive a deposit.
    NotForfeitRecipient,
}

#[derive(Serial, DeserialWithState)]
#[concordium(state_parameter = "S")]
pub struct State<S = StateApi> {
    pub admin: AccountAddress,
    pub registry: ContractAddress,
    pub verdict_key: PublicKeyEd25519,
    pub refund_after: Duration,
    pub deposits: StateMap<DepositKey, DepositRecord, S>,
}

/// Deterministic canonical byte representation signed by Byline's Ed25519 verdict key.
///
/// Layout:
/// `b"BYLINE-VERDICT-V3" || contract.index (u64 LE) || contract.subindex (u64 LE)
///  || action_tag (0 = Release, 1 = Forfeit) || depositor (32 bytes)
///  || pr_key.len() (u32 LE) || pr_key.as_bytes()`
pub fn verdict_signing_bytes(verdict: &Verdict) -> Vec<u8> {
    let mut out =
        Vec::with_capacity(VERDICT_DOMAIN_PREFIX.len() + 8 + 8 + 1 + 32 + 4 + verdict.pr_key.len());
    out.extend_from_slice(VERDICT_DOMAIN_PREFIX);
    out.extend_from_slice(&verdict.contract.index.to_le_bytes());
    out.extend_from_slice(&verdict.contract.subindex.to_le_bytes());
    out.push(match verdict.action {
        VerdictAction::Release => 0u8,
        VerdictAction::Forfeit => 1u8,
    });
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

// The head of the CIS-8004 `agentOf` answer, up to `status`. Later fields are not read.
#[derive(Deserial)]
struct Cis8Key {
    _namespace: String,
    _key_type: String,
    _public_key: Vec<u8>,
}

#[derive(Deserial)]
#[allow(dead_code)]
enum ExternalReferenceKind {
    Cis8(Cis8Key),
}

#[derive(Deserial)]
struct ExternalReference {
    _contract_address: ContractAddress,
    _kind: ExternalReferenceKind,
}

#[derive(Deserial, PartialEq, Eq)]
enum AgentStatus {
    Active,
    Revoked,
}

#[derive(Deserial)]
struct AgentHead {
    #[concordium(size_length = 1)]
    _token_id: Vec<u8>,
    owner_account: AccountAddress,
    _agent_uri: Option<String>,
    _metadata_hash: Option<[u8; 32]>,
    _external_reference: Option<ExternalReference>,
    agent_wallet: Option<AccountAddress>,
    status: AgentStatus,
}

/// CIS-8004 token ids are 8 bytes, little endian, behind a one byte length.
pub fn agent_token_param(agent_token: u64) -> [u8; 9] {
    let mut out = [0u8; 9];
    out[0] = 8;
    out[1..].copy_from_slice(&agent_token.to_le_bytes());
    out
}

/// Asks the Agent Registry that `agent_token` is Active and that `sender` may act for it.
fn check_agent(
    host: &Host<State>,
    agent_token: u64,
    sender: AccountAddress,
) -> Result<(), ContractError> {
    let param = agent_token_param(agent_token);
    let answer = host
        .invoke_contract_read_only(
            &host.state().registry,
            &param,
            EntrypointName::new_unchecked("agentOf"),
            Amount::zero(),
        )
        .map_err(|_| ContractError::RegistryUnavailable)?;
    let mut answer = answer.ok_or(ContractError::RegistryUnavailable)?;
    let agent: Option<AgentHead> = answer
        .get()
        .map_err(|_| ContractError::RegistryUnavailable)?;
    let agent = agent.ok_or(ContractError::AgentNotFound)?;
    ensure!(
        agent.status == AgentStatus::Active,
        ContractError::AgentNotActive
    );
    ensure!(
        agent.owner_account == sender || agent.agent_wallet == Some(sender),
        ContractError::NotAgentOwner
    );
    Ok(())
}

#[init(contract = "byline_deposit", parameter = "InitParams")]
fn init(ctx: &InitContext, state_builder: &mut StateBuilder) -> InitResult<State> {
    let params: InitParams = ctx.parameter_cursor().get()?;
    Ok(State {
        admin: ctx.init_origin(),
        registry: params.registry,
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
    ensure!(
        params.forfeit_to != Some(depositor),
        ContractError::ForfeitToDepositor
    );
    let key = DepositKey {
        pr_key: params.pr_key.clone(),
        depositor,
    };
    ensure!(
        host.state().deposits.get(&key).is_none(),
        ContractError::AlreadyDeposited
    );
    check_agent(host, params.agent_token, depositor)?;
    let now = ctx.metadata().slot_time();
    let _ = host.state_mut().deposits.insert(
        key,
        DepositRecord {
            depositor,
            amount,
            status: DepositStatus::Held,
            deposited_at: now,
            agent_token: params.agent_token,
            forfeit_to: params.forfeit_to,
        },
    );
    logger.log(&DepositEvent::Deposited {
        pr_key: params.pr_key,
        depositor,
        amount,
        agent_token: params.agent_token,
        forfeit_to: params.forfeit_to,
    })?;
    Ok(())
}

/// Checks the verdict and marks the deposit it names as settled. Returns the amount and the
/// deposit's `forfeit_to`.
fn settle(
    ctx: &ReceiveContext,
    host: &mut Host<State>,
    crypto_primitives: &impl HasCryptoPrimitives,
    verdict: &Verdict,
    signature: SignatureEd25519,
    to: DepositStatus,
) -> Result<(Amount, Option<AccountAddress>), ContractError> {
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
    if to == DepositStatus::Forfeited {
        ensure!(
            entry.forfeit_to.is_some(),
            ContractError::NoForfeitRecipient
        );
    }
    // Update state before the external transfer (checks-effects-interactions).
    entry.status = to;
    Ok((entry.amount, entry.forfeit_to))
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
    let (amount, _) = settle(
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
    ensure!(
        matches!(params.verdict.action, VerdictAction::Forfeit),
        ContractError::WrongAction
    );
    let (amount, forfeit_to) = settle(
        ctx,
        host,
        crypto_primitives,
        &params.verdict,
        params.signature,
        DepositStatus::Forfeited,
    )?;
    let recipient = forfeit_to.ok_or(ContractError::NoForfeitRecipient)?;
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
    name = "waive",
    parameter = "DepositKey",
    error = "ContractError",
    mutable,
    enable_logger
)]
fn waive(
    ctx: &ReceiveContext,
    host: &mut Host<State>,
    logger: &mut impl HasLogger,
) -> Result<(), ContractError> {
    let key: DepositKey = ctx.parameter_cursor().get()?;
    let sender = sender_account(ctx)?;
    let pr_key = key.pr_key.clone();
    let depositor = key.depositor;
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
        ensure!(
            entry.forfeit_to == Some(sender),
            ContractError::NotForfeitRecipient
        );
        entry.status = DepositStatus::Released;
        entry.amount
    };
    host.invoke_transfer(&depositor, amount)?;
    logger.log(&DepositEvent::Waived {
        pr_key,
        depositor,
        amount,
    })?;
    Ok(())
}

#[receive(
    contract = "byline_deposit",
    name = "reclaim",
    parameter = "PrKeyParams",
    error = "ContractError",
    mutable,
    enable_logger
)]
fn reclaim(
    ctx: &ReceiveContext,
    host: &mut Host<State>,
    logger: &mut impl HasLogger,
) -> Result<(), ContractError> {
    let params: PrKeyParams = ctx.parameter_cursor().get()?;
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

#[receive(
    contract = "byline_deposit",
    name = "view_config",
    return_value = "Config"
)]
fn view_config(_ctx: &ReceiveContext, host: &Host<State>) -> ReceiveResult<Config> {
    let s = host.state();
    Ok(Config {
        admin: s.admin,
        registry: s.registry,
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
fn view_deposit(ctx: &ReceiveContext, host: &Host<State>) -> ReceiveResult<Option<DepositRecord>> {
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
