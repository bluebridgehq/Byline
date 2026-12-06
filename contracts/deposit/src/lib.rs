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
//! * `reclaim(key)`: the depositor takes a still held deposit back once `refund_after` has
//!   passed, so funds never stay locked if Byline stops answering.
//! * Admin: `set_verdict_key`, `set_registry`, `set_paused` (new deposits only),
//!   `propose_admin` and `accept_admin`.
//! * `view_config()`, `view_deposit(key)`, `view_status(key)`: read-only views.
//!
//! Security invariants:
//! * Deposits are keyed by PR key AND agent token. Only that agent's owner or agent wallet can
//!   deposit under its token, so nobody else can squat the slot.
//! * Each deposit on a key gets the next round number once the previous one is settled. A verdict
//!   names its round, so a verdict for an earlier deposit can never settle a later one.
//! * Verdict payouts ONLY happen with an Ed25519 verdict signed by `verdict_key` and verified on
//!   chain. The verdict binds the contract address, action, agent token, round and `pr_key`.
//! * Nobody can choose where money goes after a deposit: a refund always pays the depositor, and
//!   a forfeit always pays the `forfeit_to` fixed at deposit, which must be an existing account
//!   outside the agent's own side (not the depositor, owner or agent wallet).
//! * There is NO admin withdrawal path and no upgrade. The admin can rotate the verdict key, move
//!   the registry address and pause new deposits; none of these moves money.
#![no_std]
use concordium_std::*;

pub const VERDICT_DOMAIN_PREFIX: &[u8] = b"BYLINE-VERDICT-V4";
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
    pub pending_admin: Option<AccountAddress>,
    pub registry: ContractAddress,
    pub verdict_key: PublicKeyEd25519,
    pub refund_after: Duration,
    pub paused: bool,
}

#[derive(Serialize, SchemaType, Clone, Copy, PartialEq, Eq, Debug)]
pub enum DepositStatus {
    None,
    Held,
    /// Refunded by a Byline verdict.
    Released,
    /// Paid to `forfeit_to` by a Byline verdict.
    Forfeited,
    /// Handed back by the `forfeit_to` account.
    Waived,
    /// Taken back by the depositor after `refund_after`.
    Reclaimed,
}

#[derive(Serialize, SchemaType, Clone, PartialEq, Eq, Debug)]
pub struct DepositRecord {
    /// The account that paid, and the only one a refund can go to.
    pub depositor: AccountAddress,
    pub amount: Amount,
    pub status: DepositStatus,
    pub deposited_at: Timestamp,
    /// Who a forfeit pays. `None` means the deposit can never be forfeited.
    pub forfeit_to: Option<AccountAddress>,
    /// 1 for the first deposit on this key, then one more for each deposit after a settled one.
    pub round: u32,
}

/// One deposit slot: a PR and the agent it vouches for.
#[derive(Serialize, SchemaType, Clone, PartialEq, Eq, Debug)]
pub struct DepositKey {
    /// Stable PR key: "owner/repo#123".
    pub pr_key: String,
    /// CIS-8004 token id of the agent.
    pub agent_token: u64,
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
    /// The agent whose deposit this verdict settles.
    pub agent_token: u64,
    /// The deposit round this verdict settles.
    pub round: u32,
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
        agent_token: u64,
        round: u32,
        depositor: AccountAddress,
        amount: Amount,
        forfeit_to: Option<AccountAddress>,
    },
    Released {
        pr_key: String,
        agent_token: u64,
        round: u32,
        depositor: AccountAddress,
        amount: Amount,
    },
    Forfeited {
        pr_key: String,
        agent_token: u64,
        round: u32,
        recipient: AccountAddress,
        amount: Amount,
    },
    Waived {
        pr_key: String,
        agent_token: u64,
        round: u32,
        depositor: AccountAddress,
        amount: Amount,
    },
    Reclaimed {
        pr_key: String,
        agent_token: u64,
        round: u32,
        depositor: AccountAddress,
        amount: Amount,
    },
    VerdictKeySet(PublicKeyEd25519),
    RegistrySet(ContractAddress),
    PausedSet(bool),
    AdminProposed(Option<AccountAddress>),
    AdminAccepted(AccountAddress),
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
    /// PR key must look like "owner/repo#123" and be at most MAX_PR_KEY_LEN bytes.
    InvalidPrKey,
    /// Only accounts may call this contract's state changing entrypoints.
    ContractSenderNotAllowed,
    /// This agent already has a held deposit for this PR key.
    AlreadyDeposited,
    /// No deposit exists for this PR key and agent.
    DepositNotFound,
    /// The deposit has already been released, forfeited, waived or reclaimed.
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
    /// A forfeit cannot pay the depositor, the agent's owner or its agent wallet.
    ForfeitToAgent,
    /// This deposit names no `forfeit_to` account.
    NoForfeitRecipient,
    /// Only the `forfeit_to` account may waive a deposit.
    NotForfeitRecipient,
    /// The verdict is for another round of this deposit.
    WrongRound,
    /// The `forfeit_to` account does not exist on chain.
    ForfeitAccountMissing,
    /// Only the depositor may reclaim a deposit.
    NotDepositor,
    /// New deposits are paused by the admin. Settling held deposits still works.
    DepositsPaused,
    /// Only the admin may call this entrypoint.
    NotAdmin,
    /// Only the proposed admin may accept the admin role.
    NotPendingAdmin,
    /// The refund window must be longer than zero.
    InvalidRefundWindow,
    /// The round counter for this key is exhausted.
    RoundOverflow,
}

#[derive(Serial, DeserialWithState)]
#[concordium(state_parameter = "S")]
pub struct State<S = StateApi> {
    pub admin: AccountAddress,
    pub pending_admin: Option<AccountAddress>,
    pub registry: ContractAddress,
    pub verdict_key: PublicKeyEd25519,
    pub refund_after: Duration,
    pub paused: bool,
    pub deposits: StateMap<DepositKey, DepositRecord, S>,
}

/// Deterministic canonical byte representation signed by Byline's Ed25519 verdict key.
///
/// Layout:
/// `b"BYLINE-VERDICT-V4" || contract.index (u64 LE) || contract.subindex (u64 LE)
///  || action_tag (0 = Release, 1 = Forfeit) || agent_token (u64 LE) || round (u32 LE)
///  || pr_key.len() (u32 LE) || pr_key.as_bytes()`
pub fn verdict_signing_bytes(verdict: &Verdict) -> Vec<u8> {
    let mut out = Vec::with_capacity(
        VERDICT_DOMAIN_PREFIX.len() + 8 + 8 + 1 + 8 + 4 + 4 + verdict.pr_key.len(),
    );
    out.extend_from_slice(VERDICT_DOMAIN_PREFIX);
    out.extend_from_slice(&verdict.contract.index.to_le_bytes());
    out.extend_from_slice(&verdict.contract.subindex.to_le_bytes());
    out.push(match verdict.action {
        VerdictAction::Release => 0u8,
        VerdictAction::Forfeit => 1u8,
    });
    out.extend_from_slice(&verdict.agent_token.to_le_bytes());
    out.extend_from_slice(&verdict.round.to_le_bytes());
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

fn name_part_ok(part: &[u8]) -> bool {
    !part.is_empty()
        && part
            .iter()
            .all(|b| !matches!(b, b'/' | b'#') && !b.is_ascii_whitespace())
}

/// The same shape Byline's app accepts: `owner/repo#123`.
pub fn is_pr_key(pr_key: &str) -> bool {
    let bytes = pr_key.as_bytes();
    if bytes.is_empty() || bytes.len() > MAX_PR_KEY_LEN {
        return false;
    }
    let Some(hash) = bytes.iter().rposition(|b| *b == b'#') else {
        return false;
    };
    let (path, number) = (&bytes[..hash], &bytes[hash + 1..]);
    if number.is_empty() || !number.iter().all(u8::is_ascii_digit) {
        return false;
    }
    let Some(slash) = path.iter().position(|b| *b == b'/') else {
        return false;
    };
    name_part_ok(&path[..slash]) && name_part_ok(&path[slash + 1..])
}

fn ensure_admin(ctx: &ReceiveContext, host: &Host<State>) -> Result<(), ContractError> {
    ensure!(
        sender_account(ctx)? == host.state().admin,
        ContractError::NotAdmin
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
) -> Result<AgentHead, ContractError> {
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
    Ok(agent)
}

#[init(
    contract = "byline_deposit",
    parameter = "InitParams",
    error = "ContractError"
)]
fn init(ctx: &InitContext, state_builder: &mut StateBuilder) -> Result<State, ContractError> {
    let params: InitParams = ctx.parameter_cursor().get()?;
    ensure!(
        params.refund_after.millis() > 0,
        ContractError::InvalidRefundWindow
    );
    Ok(State {
        admin: ctx.init_origin(),
        pending_admin: None,
        registry: params.registry,
        verdict_key: params.verdict_key,
        refund_after: params.refund_after,
        paused: false,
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
    ensure!(!host.state().paused, ContractError::DepositsPaused);
    ensure!(amount > Amount::zero(), ContractError::ZeroDeposit);
    let params: DepositParams = ctx.parameter_cursor().get()?;
    ensure!(is_pr_key(&params.pr_key), ContractError::InvalidPrKey);
    let depositor = sender_account(ctx)?;
    let key = DepositKey {
        pr_key: params.pr_key.clone(),
        agent_token: params.agent_token,
    };
    let round = match host.state().deposits.get(&key) {
        None => 1,
        Some(prev) => {
            ensure!(
                prev.status != DepositStatus::Held,
                ContractError::AlreadyDeposited
            );
            prev.round
                .checked_add(1)
                .ok_or(ContractError::RoundOverflow)?
        }
    };
    let agent = check_agent(host, params.agent_token, depositor)?;
    if let Some(to) = params.forfeit_to {
        ensure!(
            to != depositor && to != agent.owner_account && Some(to) != agent.agent_wallet,
            ContractError::ForfeitToAgent
        );
        ensure!(
            host.account_balance(to).is_ok(),
            ContractError::ForfeitAccountMissing
        );
    }
    let now = ctx.metadata().slot_time();
    let _ = host.state_mut().deposits.insert(
        key,
        DepositRecord {
            depositor,
            amount,
            status: DepositStatus::Held,
            deposited_at: now,
            forfeit_to: params.forfeit_to,
            round,
        },
    );
    logger.log(&DepositEvent::Deposited {
        pr_key: params.pr_key,
        agent_token: params.agent_token,
        round,
        depositor,
        amount,
        forfeit_to: params.forfeit_to,
    })?;
    Ok(())
}

struct Settled {
    amount: Amount,
    depositor: AccountAddress,
    forfeit_to: Option<AccountAddress>,
}

/// Checks the verdict and marks the deposit it names as settled.
fn settle(
    ctx: &ReceiveContext,
    host: &mut Host<State>,
    crypto_primitives: &impl HasCryptoPrimitives,
    verdict: &Verdict,
    signature: SignatureEd25519,
    to: DepositStatus,
) -> Result<Settled, ContractError> {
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
        agent_token: verdict.agent_token,
    };
    let mut entry = host
        .state_mut()
        .deposits
        .entry(key)
        .occupied_or(ContractError::DepositNotFound)?;
    ensure!(entry.round == verdict.round, ContractError::WrongRound);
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
    Ok(Settled {
        amount: entry.amount,
        depositor: entry.depositor,
        forfeit_to: entry.forfeit_to,
    })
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
    let s = settle(
        ctx,
        host,
        crypto_primitives,
        &params.verdict,
        params.signature,
        DepositStatus::Released,
    )?;
    host.invoke_transfer(&s.depositor, s.amount)?;
    logger.log(&DepositEvent::Released {
        pr_key: params.verdict.pr_key,
        agent_token: params.verdict.agent_token,
        round: params.verdict.round,
        depositor: s.depositor,
        amount: s.amount,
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
    let s = settle(
        ctx,
        host,
        crypto_primitives,
        &params.verdict,
        params.signature,
        DepositStatus::Forfeited,
    )?;
    let recipient = s.forfeit_to.ok_or(ContractError::NoForfeitRecipient)?;
    host.invoke_transfer(&recipient, s.amount)?;
    logger.log(&DepositEvent::Forfeited {
        pr_key: params.verdict.pr_key,
        agent_token: params.verdict.agent_token,
        round: params.verdict.round,
        recipient,
        amount: s.amount,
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
    let (pr_key, agent_token) = (key.pr_key.clone(), key.agent_token);
    let (amount, depositor, round) = {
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
        entry.status = DepositStatus::Waived;
        (entry.amount, entry.depositor, entry.round)
    };
    host.invoke_transfer(&depositor, amount)?;
    logger.log(&DepositEvent::Waived {
        pr_key,
        agent_token,
        round,
        depositor,
        amount,
    })?;
    Ok(())
}

#[receive(
    contract = "byline_deposit",
    name = "reclaim",
    parameter = "DepositKey",
    error = "ContractError",
    mutable,
    enable_logger
)]
fn reclaim(
    ctx: &ReceiveContext,
    host: &mut Host<State>,
    logger: &mut impl HasLogger,
) -> Result<(), ContractError> {
    let key: DepositKey = ctx.parameter_cursor().get()?;
    let sender = sender_account(ctx)?;
    let now = ctx.metadata().slot_time();
    let refund_after = host.state().refund_after;
    let (pr_key, agent_token) = (key.pr_key.clone(), key.agent_token);
    let (amount, round) = {
        let mut entry = host
            .state_mut()
            .deposits
            .entry(key)
            .occupied_or(ContractError::DepositNotFound)?;
        ensure!(entry.depositor == sender, ContractError::NotDepositor);
        ensure!(
            entry.status == DepositStatus::Held,
            ContractError::DepositNotHeld
        );
        let due = entry
            .deposited_at
            .checked_add(refund_after)
            .unwrap_or(Timestamp::from_timestamp_millis(u64::MAX));
        ensure!(now >= due, ContractError::TooEarly);
        entry.status = DepositStatus::Reclaimed;
        (entry.amount, entry.round)
    };
    host.invoke_transfer(&sender, amount)?;
    logger.log(&DepositEvent::Reclaimed {
        pr_key,
        agent_token,
        round,
        depositor: sender,
        amount,
    })?;
    Ok(())
}

#[receive(
    contract = "byline_deposit",
    name = "set_verdict_key",
    parameter = "PublicKeyEd25519",
    error = "ContractError",
    mutable,
    enable_logger
)]
fn set_verdict_key(
    ctx: &ReceiveContext,
    host: &mut Host<State>,
    logger: &mut impl HasLogger,
) -> Result<(), ContractError> {
    ensure_admin(ctx, host)?;
    let key: PublicKeyEd25519 = ctx.parameter_cursor().get()?;
    host.state_mut().verdict_key = key;
    logger.log(&DepositEvent::VerdictKeySet(key))?;
    Ok(())
}

#[receive(
    contract = "byline_deposit",
    name = "set_registry",
    parameter = "ContractAddress",
    error = "ContractError",
    mutable,
    enable_logger
)]
fn set_registry(
    ctx: &ReceiveContext,
    host: &mut Host<State>,
    logger: &mut impl HasLogger,
) -> Result<(), ContractError> {
    ensure_admin(ctx, host)?;
    let registry: ContractAddress = ctx.parameter_cursor().get()?;
    host.state_mut().registry = registry;
    logger.log(&DepositEvent::RegistrySet(registry))?;
    Ok(())
}

#[receive(
    contract = "byline_deposit",
    name = "set_paused",
    parameter = "bool",
    error = "ContractError",
    mutable,
    enable_logger
)]
fn set_paused(
    ctx: &ReceiveContext,
    host: &mut Host<State>,
    logger: &mut impl HasLogger,
) -> Result<(), ContractError> {
    ensure_admin(ctx, host)?;
    let paused: bool = ctx.parameter_cursor().get()?;
    host.state_mut().paused = paused;
    logger.log(&DepositEvent::PausedSet(paused))?;
    Ok(())
}

/// Names the next admin, who must accept. `None` cancels a pending proposal.
#[receive(
    contract = "byline_deposit",
    name = "propose_admin",
    parameter = "Option<AccountAddress>",
    error = "ContractError",
    mutable,
    enable_logger
)]
fn propose_admin(
    ctx: &ReceiveContext,
    host: &mut Host<State>,
    logger: &mut impl HasLogger,
) -> Result<(), ContractError> {
    ensure_admin(ctx, host)?;
    let next: Option<AccountAddress> = ctx.parameter_cursor().get()?;
    host.state_mut().pending_admin = next;
    logger.log(&DepositEvent::AdminProposed(next))?;
    Ok(())
}

#[receive(
    contract = "byline_deposit",
    name = "accept_admin",
    error = "ContractError",
    mutable,
    enable_logger
)]
fn accept_admin(
    ctx: &ReceiveContext,
    host: &mut Host<State>,
    logger: &mut impl HasLogger,
) -> Result<(), ContractError> {
    let sender = sender_account(ctx)?;
    ensure!(
        host.state().pending_admin == Some(sender),
        ContractError::NotPendingAdmin
    );
    let state = host.state_mut();
    state.admin = sender;
    state.pending_admin = None;
    logger.log(&DepositEvent::AdminAccepted(sender))?;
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
        pending_admin: s.pending_admin,
        registry: s.registry,
        verdict_key: s.verdict_key,
        refund_after: s.refund_after,
        paused: s.paused,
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
