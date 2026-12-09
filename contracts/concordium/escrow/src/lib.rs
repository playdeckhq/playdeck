//! # Playdeck Market escrow
//!
//! A buyer pays for a commission (custom digital work made after the purchase: a logo, a translation, a report) into
//! this contract from their own account. A deal then goes one of these ways:
//!
//! - The seller delivers before the deadline (`deliver`, recording the file's SHA-256 and the time). Within the 3-day
//!   review the buyer accepts the work (`release`) or rejects it (`reject`, the deal is `Disputed`). A buyer who does
//!   neither lets the seller take the money once the review is over (`claim`).
//! - The seller cancels at any time before the money is paid out (`refund`), delivered, disputed or not.
//! - Nothing was delivered by the deadline: the buyer takes the money back (`refund`). Once work is delivered the
//!   buyer can no longer refund on their own, so a buyer cannot download the work, wait out the deadline and take the
//!   money back; and since a buyer can reject a delivery, a seller cannot deliver junk and claim.
//! - A disputed deal ends when one side gives in (the buyer releases, the seller refunds). The seller may deliver
//!   again at any time (a new review the buyer may reject too), but once a buyer has rejected a deal the seller can
//!   never `claim` it: otherwise a seller could redeliver junk until the buyer once missed a review. There is no
//!   arbiter yet: neither side can take a disputed payment alone.
//!
//! There is no admin, no fee and no upgrade. `open` is the only entrypoint that takes CCD, and `release`, `claim` and
//! `refund` are the only ones that pay any out, each exactly one deal's amount to that deal's seller or buyer.
//!
//! Invariant: the contract's balance equals the sum of the amounts of all deals in state `Funded`, `Delivered` or
//! `Disputed`.
#![no_std]

use concordium_std::*;

/// Longest id kept with a deal in `listing`, in bytes. Playdeck sends its own deal id there (`dl_` and 16 hex
/// digits), tying the on-chain deal to one commission; the room above that keeps the event under the chain's
/// 512-byte limit whatever is sent.
pub const MAX_LISTING_BYTES: usize = 64;
/// Furthest a deadline may lie ahead of the block time. Playdeck asks for 7 days by default; a buyer's money must
/// never be out of their reach for longer than this.
pub const MAX_DEADLINE_DAYS: u64 = 60;
/// How long a buyer has to look at delivered work, from the latest delivery: before it ends they may `reject`, from
/// its end the seller may `claim`. Long enough to open a file and answer, short enough that a buyer who goes quiet
/// cannot hold a seller's pay hostage.
pub const REVIEW_DAYS: u64 = 3;
/// Most ids `viewMany` reads in one call, so one read costs a bounded amount of energy.
pub const MAX_VIEW_MANY: usize = 50;

/// Where a deal stands. `Funded`, `Delivered` and `Disputed` hold money; `Released` and `Refunded` are final. The
/// tags are in the order written here: Funded 0, Released 1, Refunded 2, Delivered 3, Disputed 4.
#[derive(Serialize, SchemaType, Clone, Copy, PartialEq, Eq, Debug)]
pub enum DealState {
    Funded,
    Released,
    Refunded,
    Delivered,
    Disputed,
}

impl DealState {
    /// The deal still holds its money.
    pub fn is_open(self) -> bool {
        matches!(self, DealState::Funded | DealState::Delivered | DealState::Disputed)
    }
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
    /// When the latest file was delivered. Set together with `delivery`, never one without the other.
    pub delivered_at: Option<Timestamp>,
    /// The SHA-256 of the latest delivered file, so either side can show which file the deal was paid for.
    pub delivery: Option<HashSha2256>,
    /// The buyer rejected a delivery at least once. Never cleared: from then on only the buyer's `release` pays the
    /// seller, and `claim` is refused.
    pub disputed_once: bool,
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

/// The parameter of `deliver`: the deal, and the SHA-256 of the file the seller delivered for it.
#[derive(Serialize, SchemaType, Clone, Copy, PartialEq, Eq, Debug)]
pub struct DeliverParams {
    pub id: u64,
    pub hash: HashSha2256,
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
    pub delivered_at: Option<Timestamp>,
    pub delivery: Option<HashSha2256>,
    pub disputed_once: bool,
}

/// What the contract logs. The first byte of each event is its tag: Opened 0, Released 1, Refunded 2, Delivered 3,
/// Disputed 4.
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
    /// The seller was paid.
    Released {
        id: u64,
        buyer: AccountAddress,
        seller: AccountAddress,
        amount: Amount,
        /// The buyer (`release`), or the seller (`claim`, after the review).
        by: AccountAddress,
    },
    /// The buyer was paid back.
    Refunded {
        id: u64,
        buyer: AccountAddress,
        seller: AccountAddress,
        amount: Amount,
        /// The seller, or the buyer after the deadline with nothing delivered.
        by: AccountAddress,
    },
    /// The seller delivered a file, or a revised one in its place.
    Delivered {
        id: u64,
        seller: AccountAddress,
        hash: HashSha2256,
        at: Timestamp,
    },
    /// The buyer rejected the delivered work during the review.
    Disputed {
        id: u64,
        by: AccountAddress,
    },
}

/// Why a call was refused. The reject code is minus the position in this list, starting at -1 for `NotBuyer`. New
/// errors go at the end, so every code keeps its meaning.
#[derive(Serialize, SchemaType, Reject, Clone, Copy, PartialEq, Eq, Debug)]
pub enum EscrowError {
    /// Only the deal's buyer may release or reject it.
    NotBuyer,
    /// Not the deal's seller (`deliver`, `claim`), or neither its seller nor its buyer (`refund`).
    NotSeller,
    /// The deal is over: already released or refunded.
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
    /// `claim` or `reject` on a deal that is not `Delivered`.
    NotDelivered,
    /// `claim` before the buyer's review (3 days from the latest delivery) is over.
    ReviewNotOver,
    /// The buyer asked for a refund after work was delivered. Only the seller can refund from then on.
    AlreadyDelivered,
    /// `deliver` at or after the deadline, on a deal that is not disputed.
    TooLate,
    /// `reject` once the buyer's review is over.
    ReviewOver,
    /// `claim` on a disputed deal: the buyer rejected the work.
    InDispute,
    /// `claim` on a deal the buyer rejected once, even if the seller delivered again since: after a dispute only the
    /// buyer's `release` pays the seller.
    InDisputeEver,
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
        delivered_at: deal.delivered_at,
        delivery: deal.delivery,
        disputed_once: deal.disputed_once,
    }
}

fn deal_of(host: &Host<State>, id: u64) -> EscrowResult<Deal> {
    host.state().deals.get(&id).map(|deal| deal.clone()).ok_or(EscrowError::NotFound)
}

/// Move an open deal to another state.
fn move_to(host: &mut Host<State>, id: u64, state: DealState) -> EscrowResult<()> {
    let mut deal = host.state_mut().deals.get_mut(&id).ok_or(EscrowError::NotFound)?;
    deal.state = state;
    Ok(())
}

/// The end of the buyer's review of the latest delivery. None when there is no delivery, or when the sum would pass
/// the end of time (a review that never ends).
fn review_end(deal: &Deal) -> Option<Timestamp> {
    deal.delivered_at?.checked_add(Duration::from_days(REVIEW_DAYS))
}

/// Pay a deal's amount to its seller and log it. `by` is the buyer releasing or the seller claiming.
fn pay_seller(host: &mut Host<State>, logger: &mut Logger, id: u64, deal: &Deal, by: AccountAddress) -> EscrowResult<()> {
    // The state changes before the money moves. A transfer to an account runs no code, but the order keeps the
    // deal from ever reading as open once its money is gone.
    move_to(host, id, DealState::Released)?;
    logger.log(&Event::Released {
        id,
        buyer: deal.buyer,
        seller: deal.seller,
        amount: deal.amount,
        by,
    })?;
    host.invoke_transfer(&deal.seller, deal.amount)?;
    Ok(())
}

/// Pay a deal's amount back to its buyer and log it. `by` is the seller, or the buyer after the deadline.
fn pay_buyer(host: &mut Host<State>, logger: &mut Logger, id: u64, deal: &Deal, by: AccountAddress) -> EscrowResult<()> {
    move_to(host, id, DealState::Refunded)?;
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
            delivered_at: None,
            delivery: None,
            disputed_once: false,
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

/// The seller delivered the work: record the file's SHA-256 and the block time, and the deal is `Delivered`, which
/// starts the buyer's review. Only the seller. Before the deadline while the buyer has never rejected the deal (a
/// revised file replaces the last); at any time once they have, since the buyer can reject the new file too and the
/// seller can no longer claim. Logs `Delivered`.
#[receive(
    contract = "playdeck_escrow",
    name = "deliver",
    parameter = "DeliverParams",
    error = "EscrowError",
    mutable,
    enable_logger
)]
fn deliver(ctx: &ReceiveContext, host: &mut Host<State>, logger: &mut Logger) -> EscrowResult<()> {
    let params: DeliverParams = ctx.parameter_cursor().get()?;
    let deal = deal_of(host, params.id)?;
    ensure!(ctx.sender() == Address::Account(deal.seller), EscrowError::NotSeller);
    ensure!(deal.state.is_open(), EscrowError::NotFunded);
    let at = ctx.metadata().slot_time();
    // Late work would take away the buyer's refund after the deadline. Once the buyer has rejected the deal it would
    // not: the deal never goes back to `Funded`, so the buyer could not refund anyway, and the seller cannot claim.
    if !deal.disputed_once {
        ensure!(at < deal.deadline, EscrowError::TooLate);
    }

    {
        let mut stored = host.state_mut().deals.get_mut(&params.id).ok_or(EscrowError::NotFound)?;
        stored.state = DealState::Delivered;
        stored.delivered_at = Some(at);
        stored.delivery = Some(params.hash);
    }
    logger.log(&Event::Delivered {
        id: params.id,
        seller: deal.seller,
        hash: params.hash,
        at,
    })?;
    Ok(())
}

/// The buyer rejects the delivered work during the review: the deal is `Disputed`, and the seller can never claim it
/// again, whatever they deliver next. Only the buyer, only while `Delivered` and before the review is over. Logs `Disputed`.
#[receive(
    contract = "playdeck_escrow",
    name = "reject",
    parameter = "u64",
    error = "EscrowError",
    mutable,
    enable_logger
)]
fn reject(ctx: &ReceiveContext, host: &mut Host<State>, logger: &mut Logger) -> EscrowResult<()> {
    let id: u64 = ctx.parameter_cursor().get()?;
    let deal = deal_of(host, id)?;
    ensure!(ctx.sender() == Address::Account(deal.buyer), EscrowError::NotBuyer);
    ensure!(deal.state.is_open(), EscrowError::NotFunded);
    ensure!(deal.state == DealState::Delivered, EscrowError::NotDelivered);
    // A review end past the end of time never comes, so the buyer may still reject.
    if let Some(end) = review_end(&deal) {
        ensure!(ctx.metadata().slot_time() < end, EscrowError::ReviewOver);
    }
    {
        let mut stored = host.state_mut().deals.get_mut(&id).ok_or(EscrowError::NotFound)?;
        stored.state = DealState::Disputed;
        stored.disputed_once = true;
    }
    logger.log(&Event::Disputed { id, by: deal.buyer })?;
    Ok(())
}

/// The buyer accepts the work: pay the deal's amount to the seller. Only the buyer, while the deal is open (funded,
/// delivered or disputed). Logs `Released` with the buyer as `by`.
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
    ensure!(deal.state.is_open(), EscrowError::NotFunded);
    pay_seller(host, logger, id, &deal, deal.buyer)
}

/// The buyer neither accepted nor rejected a delivery: the seller takes the money once the review (3 days from the
/// latest delivery) is over. Only the seller, only while `Delivered`, and never on a deal the buyer rejected once.
/// Logs `Released` with the seller as `by`.
#[receive(
    contract = "playdeck_escrow",
    name = "claim",
    parameter = "u64",
    error = "EscrowError",
    mutable,
    enable_logger
)]
fn claim(ctx: &ReceiveContext, host: &mut Host<State>, logger: &mut Logger) -> EscrowResult<()> {
    let id: u64 = ctx.parameter_cursor().get()?;
    let deal = deal_of(host, id)?;
    ensure!(ctx.sender() == Address::Account(deal.seller), EscrowError::NotSeller);
    ensure!(deal.state.is_open(), EscrowError::NotFunded);
    ensure!(deal.state != DealState::Disputed, EscrowError::InDispute);
    ensure!(deal.state == DealState::Delivered, EscrowError::NotDelivered);
    ensure!(!deal.disputed_once, EscrowError::InDisputeEver);
    let end = review_end(&deal).ok_or(EscrowError::ReviewNotOver)?;
    ensure!(ctx.metadata().slot_time() >= end, EscrowError::ReviewNotOver);
    pay_seller(host, logger, id, &deal, deal.seller)
}

/// Give the deal's amount back to the buyer. The seller may at any time while the deal is open. The buyer may only
/// while nothing was delivered (`Funded`), and only once the block time has reached the deadline. Logs `Refunded`.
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
    ensure!(deal.state.is_open(), EscrowError::NotFunded);
    if by == deal.buyer {
        ensure!(deal.state == DealState::Funded, EscrowError::AlreadyDelivered);
        ensure!(ctx.metadata().slot_time() >= deal.deadline, EscrowError::TooEarly);
    }
    pay_buyer(host, logger, id, &deal, by)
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
