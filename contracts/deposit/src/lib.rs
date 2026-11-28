//! # byline_deposit
//!
//! Refundable deposits for AI agent pull requests.
//!
//! Planned entrypoints (PLAN.md section 7, Mon 30 Nov):
//! * `deposit(pr_key)` payable: the agent locks CCD against one PR.
//! * `release(verdict, sig)`: refund the agent after merge.
//! * `forfeit(verdict, sig)`: pay the maintainer after `/byline spam`.
//!
//! Payouts only happen with an Ed25519 verdict signed by Byline and checked on chain.
//! There is no admin path that moves funds.
//!
//! This skeleton only stores the config so the build, schema and test pipeline work.
#![no_std]
use concordium_std::*;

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

#[derive(Serialize, SchemaType)]
pub struct State {
    pub admin: AccountAddress,
    pub verdict_key: PublicKeyEd25519,
}

#[init(contract = "byline_deposit", parameter = "InitParams")]
fn init(ctx: &InitContext, _state_builder: &mut StateBuilder) -> InitResult<State> {
    let params: InitParams = ctx.parameter_cursor().get()?;
    Ok(State {
        admin: ctx.init_origin(),
        verdict_key: params.verdict_key,
    })
}

#[receive(contract = "byline_deposit", name = "view_config", return_value = "Config")]
fn view_config(_ctx: &ReceiveContext, host: &Host<State>) -> ReceiveResult<Config> {
    let s = host.state();
    Ok(Config {
        admin: s.admin,
        verdict_key: s.verdict_key,
    })
}
