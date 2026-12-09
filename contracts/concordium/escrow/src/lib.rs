//! # Playdeck Market escrow
//!
//! A buyer pays for a commission (custom digital work made after the purchase: a logo, a translation, a report) into
//! this contract from their own account. The money sits here until the buyer accepts the delivered work (`release`,
//! paid to the seller), or it goes back to the buyer (`refund`: the seller may cancel at any time, the buyer may take
//! it back once the deadline has passed without an accepted delivery).
//!
//! There is no admin, no fee and no upgrade. `open` is the only entrypoint that takes CCD, and `release` and `refund`
//! are the only ones that pay any out, each exactly one deal's amount to that deal's seller or buyer.
//!
//! Invariant: the contract's balance equals the sum of the amounts of all deals in state `Funded`.
#![no_std]

use concordium_std::*;

/// Longest id kept with a deal in `listing`, in bytes. Playdeck sends its own deal id there (`dl_` and 16 hex
/// digits), tying the on-chain deal to one commission; the room above that keeps the event under the chain's
/// 512-byte limit whatever is sent.
pub const MAX_LISTING_BYTES: usize = 64;
/// Furthest a deadline may lie ahead of the block time. Playdeck asks for 7 days by default; a buyer's money must never be
/// out of their reach for longer than this.
pub const MAX_DEADLINE_DAYS: u64 = 60;
/// Most ids `viewMany` reads in one call, so one read costs a bounded amount of energy.
pub const MAX_VIEW_MANY: usize = 50;

/// Where a deal stands. Only `Funded` holds money.
#[derive(Serialize, SchemaType, Clone, Copy, PartialEq, Eq, Debug)]
pub enum DealState {
    Funded,
    Released,
    Refunded,
}

/// One buyer's payment for one commission.
#[derive(Serialize, SchemaType, Clone, PartialEq, Eq, Debug)]
pub struct Deal {
    pub buyer: AccountAddress,
    pub seller: AccountAddress,
    pub amount: Amount,
    pub listing: String,
    pub deadline: Timestamp,
    pub state: DealState,
}

#[derive(Serial, DeserialWithState)]
#[concordium(state_parameter = "S")]
pub struct State<S = StateApi> {
    next_id: u64,
    deals: StateMap<u64, Deal, S>,
}

/// The parameter of `open`. The buyer is whoever sends the call, and the amount is the CCD sent with it.
#[derive(Serialize, SchemaType, Clone, PartialEq, Eq, Debug)]
pub struct OpenParams {
    pub seller: AccountAddress,
    pub listing: String,
    pub deadline: Timestamp,
}

/// A deal as `view` answers it, with its id.
#[derive(Serialize, SchemaType, Clone, PartialEq, Eq, Debug)]
pub struct DealView {
    pub id: u64,
    pub buyer: AccountAddress,
    pub seller: AccountAddress,
    pub amount: Amount,
    pub listing: String,
    pub deadline: Timestamp,
    pub state: DealState,
}

/// What the contract logs. The first byte of each event is its tag: Opened 0, Released 1, Refunded 2.
#[derive(Serialize, SchemaType, Clone, PartialEq, Eq, Debug)]
pub enum Event {
    Opened {
        id: u64,
        buyer: AccountAddress,
        seller: AccountAddress,
        amount: Amount,
        listing: String,
        deadline: Timestamp,
    },
    Released {
        id: u64,
        buyer: AccountAddress,
        seller: AccountAddress,
        amount: Amount,
    },
    Refunded {
        id: u64,
        buyer: AccountAddress,
        seller: AccountAddress,
        amount: Amount,
        /// The seller, or the buyer after the deadline.
        by: AccountAddress,
    },
}

/// Why a call was refused. The reject code is minus the position in this list, starting at -1 for `NotBuyer`.
#[derive(Serialize, SchemaType, Reject, Clone, Copy, PartialEq, Eq, Debug)]
pub enum EscrowError {
    /// Only the deal's buyer may release it.
    NotBuyer,
    /// Neither the seller nor the buyer of the deal.
    NotSeller,
    /// The deal was already released or refunded.
    NotFunded,
    /// The buyer asked for a refund before the deadline.
    TooEarly,
    /// `open` was sent no CCD.
    ZeroAmount,
    /// The deadline is not after the block time, or more than 60 days after it.
    BadDeadline,
    /// The seller is the buyer.
    SameParty,
    /// The listing id is longer than 64 bytes.
    ListingTooLong,
    /// `open` was called by a contract. A deal's buyer is always an account, so the refund has somewhere to go.
    OnlyAccounts,
    /// No deal has this id.
    NotFound,
    /// `viewMany` was asked for more than 50 ids.
    TooMany,
    /// The parameter could not be read.
    #[from(ParseError)]
    ParseParams,
    /// The event could not be logged.
    LogFailed,
    /// The transfer out failed, so nothing changed.
    TransferFailed,
    /// Ids are spent: no more deals can be opened.
    IdOverflow,
}

impl From<LogError> for EscrowError {
    fn from(_: LogError) -> Self {
        EscrowError::LogFailed
    }
}

impl From<TransferError> for EscrowError {
    fn from(_: TransferError) -> Self {
        EscrowError::TransferFailed
    }
}

pub type EscrowResult<T> = Result<T, EscrowError>;

fn view_of(id: u64, deal: &Deal) -> DealView {
    DealView {
        id,
        buyer: deal.buyer,
        seller: deal.seller,
        amount: deal.amount,
        listing: deal.listing.clone(),
        deadline: deal.deadline,
        state: deal.state,
    }
}

fn deal_of(host: &Host<State>, id: u64) -> EscrowResult<Deal> {
    host.state().deals.get(&id).map(|deal| deal.clone()).ok_or(EscrowError::NotFound)
}

/// Move a funded deal to its end state.
fn settle(host: &mut Host<State>, id: u64, end: DealState) -> EscrowResult<()> {
    let mut deal = host.state_mut().deals.get_mut(&id).ok_or(EscrowError::NotFound)?;
    deal.state = end;
    Ok(())
}

/// Make an empty escrow. No parameter: nobody is set up as an owner of anything.
#[init(contract = "playdeck_escrow", event = "Event")]
fn init(_ctx: &InitContext, state_builder: &mut StateBuilder) -> InitResult<State> {
    Ok(State {
        next_id: 0,
        deals: state_builder.new_map(),
    })
}

/// Pay the amount sent into a new deal with `seller` for `listing`. The sender is the buyer and must be an account.
/// Returns the new deal's id and logs `Opened`.
#[receive(
    contract = "playdeck_escrow",
    name = "open",
    parameter = "OpenParams",
    return_value = "u64",
    error = "EscrowError",
    mutable,
    payable,
    enable_logger
)]
fn open(ctx: &ReceiveContext, host: &mut Host<State>, amount: Amount, logger: &mut Logger) -> EscrowResult<u64> {
    let buyer = match ctx.sender() {
        Address::Account(account) => account,
        Address::Contract(_) => return Err(EscrowError::OnlyAccounts),
    };
    let params: OpenParams = ctx.parameter_cursor().get()?;
    ensure!(amount > Amount::zero(), EscrowError::ZeroAmount);
    ensure!(params.seller != buyer, EscrowError::SameParty);
    ensure!(params.listing.len() <= MAX_LISTING_BYTES, EscrowError::ListingTooLong);
    let now = ctx.metadata().slot_time();
    let latest = now
        .checked_add(Duration::from_days(MAX_DEADLINE_DAYS))
        .ok_or(EscrowError::BadDeadline)?;
    ensure!(params.deadline > now && params.deadline <= latest, EscrowError::BadDeadline);

    let state = host.state_mut();
    let id = state.next_id;
    state.next_id = id.checked_add(1).ok_or(EscrowError::IdOverflow)?;
    // The id is new: next_id only ever grows, so nothing is replaced.
    let _ = state.deals.insert(
        id,
        Deal {
            buyer,
            seller: params.seller,
            amount,
            listing: params.listing.clone(),
            deadline: params.deadline,
            state: DealState::Funded,
        },
    );
    logger.log(&Event::Opened {
        id,
        buyer,
        seller: params.seller,
        amount,
        listing: params.listing,
        deadline: params.deadline,
    })?;
    Ok(id)
}

/// The buyer has the delivered work and accepts it: pay the deal's amount to the seller. Only the buyer, only while the deal is funded.
#[receive(
    contract = "playdeck_escrow",
    name = "release",
    parameter = "u64",
    error = "EscrowError",
    mutable,
    enable_logger
)]
fn release(ctx: &ReceiveContext, host: &mut Host<State>, logger: &mut Logger) -> EscrowResult<()> {
    let id: u64 = ctx.parameter_cursor().get()?;
    let deal = deal_of(host, id)?;
    ensure!(ctx.sender() == Address::Account(deal.buyer), EscrowError::NotBuyer);
    ensure!(deal.state == DealState::Funded, EscrowError::NotFunded);

    // The state changes before the money moves. A transfer to an account runs no code, but the order keeps the
    // deal from ever reading as funded once its money is gone.
    settle(host, id, DealState::Released)?;
    logger.log(&Event::Released {
        id,
        buyer: deal.buyer,
        seller: deal.seller,
        amount: deal.amount,
    })?;
    host.invoke_transfer(&deal.seller, deal.amount)?;
    Ok(())
}

/// Give the deal's amount back to the buyer: the seller at any time while funded, or the buyer once the block time
/// has reached the deadline.
#[receive(
    contract = "playdeck_escrow",
    name = "refund",
    parameter = "u64",
    error = "EscrowError",
    mutable,
    enable_logger
)]
fn refund(ctx: &ReceiveContext, host: &mut Host<State>, logger: &mut Logger) -> EscrowResult<()> {
    let id: u64 = ctx.parameter_cursor().get()?;
    let deal = deal_of(host, id)?;
    let by = match ctx.sender() {
        Address::Account(account) if account == deal.seller || account == deal.buyer => account,
        _ => return Err(EscrowError::NotSeller),
    };
    ensure!(deal.state == DealState::Funded, EscrowError::NotFunded);
    if by == deal.buyer {
        ensure!(ctx.metadata().slot_time() >= deal.deadline, EscrowError::TooEarly);
    }

    settle(host, id, DealState::Refunded)?;
    logger.log(&Event::Refunded {
        id,
        buyer: deal.buyer,
        seller: deal.seller,
        amount: deal.amount,
        by,
    })?;
    host.invoke_transfer(&deal.buyer, deal.amount)?;
    Ok(())
}

/// One deal.
#[receive(
    contract = "playdeck_escrow",
    name = "view",
    parameter = "u64",
    return_value = "DealView",
    error = "EscrowError"
)]
fn view(ctx: &ReceiveContext, host: &Host<State>) -> EscrowResult<DealView> {
    let id: u64 = ctx.parameter_cursor().get()?;
    let deal = deal_of(host, id)?;
    Ok(view_of(id, &deal))
}

/// Up to 50 deals at once, in the order asked; an id with no deal reads as `None`.
#[receive(
    contract = "playdeck_escrow",
    name = "viewMany",
    parameter = "Vec<u64>",
    return_value = "Vec<Option<DealView>>",
    error = "EscrowError"
)]
fn view_many(ctx: &ReceiveContext, host: &Host<State>) -> EscrowResult<Vec<Option<DealView>>> {
    let ids: Vec<u64> = ctx.parameter_cursor().get()?;
    ensure!(ids.len() <= MAX_VIEW_MANY, EscrowError::TooMany);
    Ok(ids
        .iter()
        .map(|id| host.state().deals.get(id).map(|deal| view_of(*id, &deal)))
        .collect())
}

/// How many deals were ever opened: the next id. Lets a reader walk every deal without guessing.
#[receive(contract = "playdeck_escrow", name = "count", return_value = "u64")]
fn count(_ctx: &ReceiveContext, host: &Host<State>) -> ReceiveResult<u64> {
    Ok(host.state().next_id)
}
