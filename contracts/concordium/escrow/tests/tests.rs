//! Tests of `playdeck_escrow` against the module as built: run `cargo concordium test --out concordium_out/module.wasm.v1`.
use concordium_smart_contract_testing::*;
use concordium_std::{to_bytes, Deserial, HashSha2256};
use playdeck_escrow::*;

const BUYER: AccountAddress = AccountAddress([1; 32]);
const SELLER: AccountAddress = AccountAddress([2; 32]);
const STRANGER: AccountAddress = AccountAddress([3; 32]);
const OTHER_BUYER: AccountAddress = AccountAddress([4; 32]);
const SIGNER: Signer = Signer::with_one_key();
const START_BALANCE: Amount = Amount::from_ccd(100_000);
const ENERGY: Energy = Energy { energy: 30_000 };
/// The block time the tests start at: 9 Dec 2026, in milliseconds.
const NOW_MS: u64 = 1_796_774_400_000;
const DAY_MS: u64 = 24 * 60 * 60 * 1000;
const LISTING: &str = "lst_0123456789abcdef";
const PRICE: Amount = Amount::from_ccd(40);
const FILE: HashSha2256 = HashSha2256([0xab; 32]);
const REVISED: HashSha2256 = HashSha2256([0xcd; 32]);

struct Market {
    chain: Chain,
    escrow: ContractAddress,
}

fn market() -> Market {
    let mut chain = Chain::builder()
        .block_time(Timestamp::from_timestamp_millis(NOW_MS))
        .build()
        .expect("a chain");
    for account in [BUYER, SELLER, STRANGER, OTHER_BUYER] {
        chain.create_account(Account::new(account, START_BALANCE));
    }
    let module = module_load_v1("concordium_out/module.wasm.v1").expect("the built module; run cargo concordium build first");
    let deployed = chain.module_deploy_v1(SIGNER, STRANGER, module).expect("deploy");
    let init = chain
        .contract_init(
            SIGNER,
            STRANGER,
            ENERGY,
            InitContractPayload {
                amount: Amount::zero(),
                mod_ref: deployed.module_reference,
                init_name: OwnedContractName::new_unchecked("init_playdeck_escrow".to_string()),
                param: OwnedParameter::empty(),
            },
        )
        .expect("init");
    Market { chain, escrow: init.contract_address }
}

fn days_from_now(days: u64) -> Timestamp {
    Timestamp::from_timestamp_millis(NOW_MS + days * DAY_MS)
}

fn params(seller: AccountAddress, listing: &str, deadline: Timestamp) -> OpenParams {
    OpenParams { seller, listing: listing.to_string(), deadline }
}

impl Market {
    fn call(&mut self, from: Address, invoker: AccountAddress, entrypoint: &str, amount: Amount, message: OwnedParameter) -> Result<ContractInvokeSuccess, ContractInvokeError> {
        self.chain.contract_update(
            SIGNER,
            invoker,
            from,
            ENERGY,
            UpdateContractPayload {
                amount,
                address: self.escrow,
                receive_name: OwnedReceiveName::new_unchecked(format!("playdeck_escrow.{entrypoint}")),
                message,
            },
        )
    }

    fn open_with(&mut self, buyer: AccountAddress, amount: Amount, open: &OpenParams) -> Result<ContractInvokeSuccess, ContractInvokeError> {
        self.call(Address::Account(buyer), buyer, "open", amount, OwnedParameter::from_serial(open).expect("parameter"))
    }

    fn open(&mut self, amount: Amount) -> u64 {
        let success = self.open_with(BUYER, amount, &params(SELLER, LISTING, days_from_now(14))).expect("open");
        success.parse_return_value::<u64>().expect("an id")
    }

    fn release(&mut self, by: AccountAddress, id: u64) -> Result<ContractInvokeSuccess, ContractInvokeError> {
        self.call(Address::Account(by), by, "release", Amount::zero(), OwnedParameter::from_serial(&id).expect("parameter"))
    }

    fn refund(&mut self, by: AccountAddress, id: u64) -> Result<ContractInvokeSuccess, ContractInvokeError> {
        self.call(Address::Account(by), by, "refund", Amount::zero(), OwnedParameter::from_serial(&id).expect("parameter"))
    }

    fn deliver(&mut self, by: AccountAddress, id: u64, hash: HashSha2256) -> Result<ContractInvokeSuccess, ContractInvokeError> {
        self.call(Address::Account(by), by, "deliver", Amount::zero(), OwnedParameter::from_serial(&DeliverParams { id, hash }).expect("parameter"))
    }

    fn claim(&mut self, by: AccountAddress, id: u64) -> Result<ContractInvokeSuccess, ContractInvokeError> {
        self.call(Address::Account(by), by, "claim", Amount::zero(), OwnedParameter::from_serial(&id).expect("parameter"))
    }

    fn reject(&mut self, by: AccountAddress, id: u64) -> Result<ContractInvokeSuccess, ContractInvokeError> {
        self.call(Address::Account(by), by, "reject", Amount::zero(), OwnedParameter::from_serial(&id).expect("parameter"))
    }

    /// A deal delivered and then rejected by the buyer.
    fn disputed(&mut self) -> u64 {
        let id = self.open(PRICE);
        self.deliver(SELLER, id, FILE).expect("deliver");
        self.reject(BUYER, id).expect("reject");
        id
    }

    fn state_of(&self, id: u64) -> Result<DealState, EscrowError> {
        self.view(id).map(|deal| deal.state)
    }

    fn wait(&mut self, millis: u64) {
        self.chain.tick_block_time(Duration::from_millis(millis)).expect("time moves");
    }

    fn read<T: Deserial>(&self, entrypoint: &str, message: OwnedParameter) -> Result<T, EscrowError> {
        let answer = self.chain.contract_invoke(
            STRANGER,
            Address::Account(STRANGER),
            ENERGY,
            UpdateContractPayload {
                amount: Amount::zero(),
                address: self.escrow,
                receive_name: OwnedReceiveName::new_unchecked(format!("playdeck_escrow.{entrypoint}")),
                message,
            },
        );
        match answer {
            Ok(success) => Ok(success.parse_return_value::<T>().expect("a return value")),
            Err(error) => Err(refusal(&error)),
        }
    }

    fn view(&self, id: u64) -> Result<DealView, EscrowError> {
        self.read("view", OwnedParameter::from_serial(&id).expect("parameter"))
    }

    fn count(&self) -> u64 {
        self.read("count", OwnedParameter::empty()).expect("count")
    }

    fn balance(&self) -> Amount {
        self.chain.contract_balance(self.escrow).expect("the escrow exists")
    }

    fn account(&self, account: AccountAddress) -> Amount {
        self.chain.account_balance_available(account).expect("the account exists")
    }

    /// The invariant: the escrow holds exactly the sum of its open (funded, delivered or disputed) deals.
    fn assert_holds_funded(&self) {
        let open = (0..self.count())
            .map(|id| self.view(id).expect("every id below count is a deal"))
            .filter(|deal| deal.state.is_open())
            .fold(Amount::zero(), |sum, deal| sum + deal.amount);
        assert_eq!(self.balance(), open, "the escrow's balance must equal the sum of funded, delivered and disputed deals");
    }
}

fn refusal(error: &ContractInvokeError) -> EscrowError {
    error.parse_return_value::<EscrowError>().expect("the contract's own error")
}

fn events(success: &ContractInvokeSuccess) -> Vec<Event> {
    success
        .events()
        .flat_map(|(_, events)| events.iter().map(|event| event.parse::<Event>().expect("an escrow event")))
        .collect()
}

#[test]
fn happy_path_open_then_release_pays_the_seller() {
    let mut market = market();
    let seller_before = market.account(SELLER);
    let opened = market.open_with(BUYER, PRICE, &params(SELLER, LISTING, days_from_now(14))).expect("open");
    let id = opened.parse_return_value::<u64>().expect("an id");
    assert_eq!(id, 0);
    assert_eq!(
        events(&opened),
        vec![Event::Opened { id, buyer: BUYER, seller: SELLER, amount: PRICE, listing: LISTING.to_string(), deadline: days_from_now(14) }]
    );
    assert_eq!(market.balance(), PRICE);
    assert_eq!(
        market.view(id),
        Ok(DealView {
            id,
            buyer: BUYER,
            seller: SELLER,
            amount: PRICE,
            listing: LISTING.to_string(),
            deadline: days_from_now(14),
            state: DealState::Funded,
            delivered_at: None,
            delivery: None,
            disputed_once: false,
        })
    );

    let released = market.release(BUYER, id).expect("release");
    assert_eq!(events(&released), vec![Event::Released { id, buyer: BUYER, seller: SELLER, amount: PRICE, by: BUYER }]);
    assert_eq!(market.balance(), Amount::zero());
    assert_eq!(market.account(SELLER), seller_before + PRICE);
    assert_eq!(market.view(id).map(|deal| deal.state), Ok(DealState::Released));
    // The transfer out shows on chain as one transfer to the seller.
    let transfers: Vec<_> = released.account_transfers().collect();
    assert_eq!(transfers, vec![(market.escrow, PRICE, SELLER)]);
}

#[test]
fn ids_count_up_from_zero() {
    let mut market = market();
    assert_eq!(market.open(PRICE), 0);
    assert_eq!(market.open(PRICE), 1);
    assert_eq!(market.open(PRICE), 2);
    assert_eq!(market.count(), 3);
}

#[test]
fn release_by_seller_or_stranger_is_refused() {
    let mut market = market();
    let id = market.open(PRICE);
    for who in [SELLER, STRANGER] {
        let refused = market.release(who, id).expect_err("only the buyer releases");
        assert_eq!(refusal(&refused), EscrowError::NotBuyer);
    }
    assert_eq!(market.balance(), PRICE);
    assert_eq!(market.view(id).map(|deal| deal.state), Ok(DealState::Funded));
}

#[test]
fn refund_by_buyer_before_the_deadline_is_refused_and_allowed_from_it() {
    let mut market = market();
    let id = market.open(PRICE);
    let buyer_after_open = market.account(BUYER);

    let early = market.refund(BUYER, id).expect_err("too early");
    assert_eq!(refusal(&early), EscrowError::TooEarly);

    // One millisecond before the deadline: still too early.
    market.chain.tick_block_time(Duration::from_millis(14 * DAY_MS - 1)).expect("time moves");
    assert_eq!(refusal(&market.refund(BUYER, id).expect_err("still too early")), EscrowError::TooEarly);

    // At the deadline itself the buyer may take the money back.
    market.chain.tick_block_time(Duration::from_millis(1)).expect("time moves");
    let buyer_before_refund = market.account(BUYER);
    let refunded = market.refund(BUYER, id).expect("refund at the deadline");
    assert_eq!(events(&refunded), vec![Event::Refunded { id, buyer: BUYER, seller: SELLER, amount: PRICE, by: BUYER }]);
    assert_eq!(market.balance(), Amount::zero());
    // The buyer paid the fees of the refused tries and of this call; the price itself comes back whole.
    assert!(market.account(BUYER) < buyer_after_open + PRICE);
    assert_eq!(market.account(BUYER), buyer_before_refund + PRICE - refunded.transaction_fee);
    assert_eq!(market.view(id).map(|deal| deal.state), Ok(DealState::Refunded));
}

#[test]
fn seller_may_refund_at_any_time() {
    let mut market = market();
    let id = market.open(PRICE);
    let buyer_after_open = market.account(BUYER);
    let refunded = market.refund(SELLER, id).expect("the seller gives it back at once");
    assert_eq!(events(&refunded), vec![Event::Refunded { id, buyer: BUYER, seller: SELLER, amount: PRICE, by: SELLER }]);
    assert_eq!(market.account(BUYER), buyer_after_open + PRICE);
    assert_eq!(market.balance(), Amount::zero());
}

#[test]
fn refund_by_stranger_is_refused_even_after_the_deadline() {
    let mut market = market();
    let id = market.open(PRICE);
    market.chain.tick_block_time(Duration::from_millis(15 * DAY_MS)).expect("time moves");
    assert_eq!(refusal(&market.refund(STRANGER, id).expect_err("a stranger")), EscrowError::NotSeller);
    assert_eq!(market.balance(), PRICE);
}

#[test]
fn a_deal_ends_once() {
    let mut market = market();
    let released = market.open(PRICE);
    market.release(BUYER, released).expect("release");
    assert_eq!(refusal(&market.release(BUYER, released).expect_err("again")), EscrowError::NotFunded);
    assert_eq!(refusal(&market.refund(SELLER, released).expect_err("refund after release")), EscrowError::NotFunded);

    let refunded = market.open(PRICE);
    market.refund(SELLER, refunded).expect("refund");
    assert_eq!(refusal(&market.refund(SELLER, refunded).expect_err("again")), EscrowError::NotFunded);
    assert_eq!(refusal(&market.release(BUYER, refunded).expect_err("release after refund")), EscrowError::NotFunded);
    market.chain.tick_block_time(Duration::from_millis(15 * DAY_MS)).expect("time moves");
    assert_eq!(refusal(&market.refund(BUYER, refunded).expect_err("buyer after refund")), EscrowError::NotFunded);
    assert_eq!(market.balance(), Amount::zero());
}

#[test]
fn unknown_ids_are_not_found() {
    let mut market = market();
    assert_eq!(refusal(&market.release(BUYER, 7).expect_err("no deal")), EscrowError::NotFound);
    assert_eq!(refusal(&market.refund(SELLER, 7).expect_err("no deal")), EscrowError::NotFound);
    assert_eq!(market.view(7), Err(EscrowError::NotFound));
}

#[test]
fn opening_with_no_ccd_is_refused() {
    let mut market = market();
    let refused = market.open_with(BUYER, Amount::zero(), &params(SELLER, LISTING, days_from_now(14))).expect_err("no money");
    assert_eq!(refusal(&refused), EscrowError::ZeroAmount);
    assert_eq!(market.count(), 0);
}

#[test]
fn buyer_cannot_sell_to_themselves() {
    let mut market = market();
    let refused = market.open_with(BUYER, PRICE, &params(BUYER, LISTING, days_from_now(14))).expect_err("same party");
    assert_eq!(refusal(&refused), EscrowError::SameParty);
}

#[test]
fn deadline_edges() {
    let mut market = market();
    let now = Timestamp::from_timestamp_millis(NOW_MS);
    let latest = days_from_now(60);
    for bad in [Timestamp::from_timestamp_millis(NOW_MS - 1), now, Timestamp::from_timestamp_millis(latest.timestamp_millis() + 1)] {
        let refused = market.open_with(BUYER, PRICE, &params(SELLER, LISTING, bad)).expect_err("bad deadline");
        assert_eq!(refusal(&refused), EscrowError::BadDeadline, "deadline {bad:?}");
    }
    for good in [Timestamp::from_timestamp_millis(NOW_MS + 1), latest] {
        market.open_with(BUYER, PRICE, &params(SELLER, LISTING, good)).expect("good deadline");
    }
    assert_eq!(market.count(), 2);
}

#[test]
fn listing_length_is_counted_in_bytes() {
    let mut market = market();
    let longest = "a".repeat(MAX_LISTING_BYTES);
    market.open_with(BUYER, PRICE, &params(SELLER, &longest, days_from_now(14))).expect("64 bytes");
    let too_long = "a".repeat(MAX_LISTING_BYTES + 1);
    assert_eq!(
        refusal(&market.open_with(BUYER, PRICE, &params(SELLER, &too_long, days_from_now(14))).expect_err("65 bytes")),
        EscrowError::ListingTooLong
    );
    // 22 three-byte characters are 66 bytes, though only 22 characters.
    let wide = "€".repeat(22);
    assert_eq!(
        refusal(&market.open_with(BUYER, PRICE, &params(SELLER, &wide, days_from_now(14))).expect_err("66 bytes")),
        EscrowError::ListingTooLong
    );
}

#[test]
fn a_contract_cannot_be_the_buyer() {
    let mut market = market();
    let from_contract = Address::Contract(market.escrow);
    let refused = market
        .call(from_contract, BUYER, "open", Amount::zero(), OwnedParameter::from_serial(&params(SELLER, LISTING, days_from_now(14))).expect("parameter"))
        .expect_err("a contract sender");
    assert_eq!(refusal(&refused), EscrowError::OnlyAccounts);
}

#[test]
fn only_open_takes_ccd() {
    let mut market = market();
    let id = market.open(PRICE);
    for entrypoint in ["deliver", "reject", "release", "claim", "refund", "view", "viewMany", "count"] {
        let message = match entrypoint {
            "viewMany" => OwnedParameter::from_serial(&vec![id]).expect("parameter"),
            "deliver" => OwnedParameter::from_serial(&DeliverParams { id, hash: FILE }).expect("parameter"),
            _ => OwnedParameter::from_serial(&id).expect("parameter"),
        };
        let refused = market.call(Address::Account(BUYER), BUYER, entrypoint, Amount::from_ccd(1), message);
        assert!(refused.is_err(), "{entrypoint} must not take CCD");
    }
    // The seller cannot send CCD with a delivery either.
    let message = OwnedParameter::from_serial(&DeliverParams { id, hash: FILE }).expect("parameter");
    assert!(market.call(Address::Account(SELLER), SELLER, "deliver", Amount::from_ccd(1), message).is_err());
    assert_eq!(market.balance(), PRICE);
}

#[test]
fn bad_parameters_are_refused() {
    let mut market = market();
    let refused = market.call(Address::Account(BUYER), BUYER, "open", PRICE, OwnedParameter::new_unchecked(vec![1, 2, 3])).expect_err("garbage");
    assert_eq!(refusal(&refused), EscrowError::ParseParams);
    let refused = market.call(Address::Account(BUYER), BUYER, "release", Amount::zero(), OwnedParameter::empty()).expect_err("no id");
    assert_eq!(refusal(&refused), EscrowError::ParseParams);
}

#[test]
fn view_many_answers_in_order_and_caps_the_list() {
    let mut market = market();
    let first = market.open(PRICE);
    let second = market.open(Amount::from_ccd(5));
    market.release(BUYER, second).expect("release");
    let seen: Vec<Option<DealView>> = market.read("viewMany", OwnedParameter::from_serial(&vec![second, 99, first]).expect("parameter")).expect("viewMany");
    assert_eq!(seen.len(), 3);
    assert_eq!(seen[0].as_ref().map(|deal| (deal.id, deal.state)), Some((second, DealState::Released)));
    assert_eq!(seen[1], None);
    assert_eq!(seen[2].as_ref().map(|deal| (deal.id, deal.amount)), Some((first, PRICE)));

    let fifty: Vec<u64> = (0..MAX_VIEW_MANY as u64).collect();
    let answered: Vec<Option<DealView>> = market.read("viewMany", OwnedParameter::from_serial(&fifty).expect("parameter")).expect("50 ids");
    assert_eq!(answered.len(), MAX_VIEW_MANY);
    let fifty_one: Vec<u64> = (0..=MAX_VIEW_MANY as u64).collect();
    assert_eq!(
        market.read::<Vec<Option<DealView>>>("viewMany", OwnedParameter::from_serial(&fifty_one).expect("parameter")),
        Err(EscrowError::TooMany)
    );
}

#[test]
fn deals_of_different_buyers_stay_apart() {
    let mut market = market();
    let mine = market.open(PRICE);
    let theirs = market
        .open_with(OTHER_BUYER, Amount::from_ccd(7), &params(SELLER, "lst_ffffffffffffffff", days_from_now(3)))
        .expect("open")
        .parse_return_value::<u64>()
        .expect("an id");
    assert_eq!(refusal(&market.release(BUYER, theirs).expect_err("not my deal")), EscrowError::NotBuyer);
    market.release(OTHER_BUYER, theirs).expect("their own deal");
    assert_eq!(market.balance(), PRICE);
    assert_eq!(market.view(mine).map(|deal| deal.state), Ok(DealState::Funded));
}

/// A small deterministic generator (xorshift64), so a failing sequence can be run again exactly.
struct Steps(u64);

impl Steps {
    fn next(&mut self) -> u64 {
        self.0 ^= self.0 << 13;
        self.0 ^= self.0 >> 7;
        self.0 ^= self.0 << 17;
        self.0
    }

    fn below(&mut self, limit: u64) -> u64 {
        self.next() % limit
    }
}

#[test]
fn balance_equals_open_deals_after_every_step_of_a_random_sequence() {
    let parties = [BUYER, SELLER, STRANGER, OTHER_BUYER];
    for seed in [0x9E37_79B9_7F4A_7C15_u64, 42, 7_777_777, 0xDEAD_BEEF] {
        let mut market = market();
        let mut steps = Steps(seed);
        let mut succeeded = 0;
        let mut seen: Vec<DealState> = Vec::new();
        for _ in 0..500 {
            let count = market.count();
            // Some ids past the end, so refusals for unknown deals are part of the sequence too.
            let id = steps.below(count + 2);
            // Half the time someone the deal names, so calls that need the right party get made often enough; the
            // other half anyone, so refusals are part of the sequence too.
            let named: Vec<AccountAddress> = market
                .view(id)
                .map(|deal| vec![deal.buyer, deal.seller])
                .unwrap_or_default();
            let actor = if !named.is_empty() && steps.below(2) == 0 {
                named[steps.below(named.len() as u64) as usize]
            } else {
                parties[steps.below(parties.len() as u64) as usize]
            };
            let worked = match steps.below(10) {
                0 | 1 => {
                    let seller = parties[steps.below(parties.len() as u64) as usize];
                    // Zero now and then, which must be refused.
                    let amount = Amount::from_micro_ccd(steps.below(5_000_000));
                    // Up to 70 days from the block time: past 60 must be refused.
                    let ahead = Duration::from_millis(1 + steps.below(70 * DAY_MS));
                    let deadline = market.chain.block_time().checked_add(ahead).expect("a time");
                    market.open_with(actor, amount, &params(seller, LISTING, deadline)).is_ok()
                }
                2 => market.release(actor, id).is_ok(),
                3 => market.refund(actor, id).is_ok(),
                4 | 5 => market.deliver(actor, id, HashSha2256([steps.below(256) as u8; 32])).is_ok(),
                6 => {
                    let rejected_before = market.view(id).map(|deal| deal.disputed_once).unwrap_or(false);
                    let claimed = market.claim(actor, id).is_ok();
                    assert!(!(claimed && rejected_before), "seed {seed}: a deal the buyer rejected was claimed");
                    claimed
                }
                7 | 8 => market.reject(actor, id).is_ok(),
                _ => {
                    market.wait(steps.below(2 * DAY_MS));
                    false
                }
            };
            if worked {
                succeeded += 1;
            }
            market.assert_holds_funded();
            for state in (0..market.count()).filter_map(|id| market.state_of(id).ok()) {
                if !seen.contains(&state) {
                    seen.push(state);
                }
            }
        }
        assert!(succeeded > 50, "seed {seed}: the sequence should exercise successful calls, got {succeeded}");
        for kind in [DealState::Funded, DealState::Delivered, DealState::Disputed, DealState::Released, DealState::Refunded] {
            assert!(seen.contains(&kind), "seed {seed}: the sequence should reach a deal {kind:?}");
        }
    }
}

/// The gate co-signs a sponsored call only below 30,000 energy (services/gateway/src/sponsor.ts MAX_SPONSORED_ENERGY).
#[test]
fn every_paying_call_fits_the_sponsors_energy_cap() {
    let cap = Energy::from(30_000);
    let mut market = market();
    let longest = "a".repeat(MAX_LISTING_BYTES);
    let opened = market.open_with(BUYER, PRICE, &params(SELLER, &longest, days_from_now(14))).expect("open");
    let id = opened.parse_return_value::<u64>().expect("an id");
    let delivered = market.deliver(SELLER, id, FILE).expect("deliver");
    let released = market.release(BUYER, id).expect("release");
    let other = market.open(PRICE);
    let refunded = market.refund(SELLER, other).expect("refund");
    let third = market.open(PRICE);
    market.deliver(SELLER, third, FILE).expect("deliver");
    market.wait(REVIEW_DAYS * DAY_MS);
    let claimed = market.claim(SELLER, third).expect("claim");
    let fourth = market.open(PRICE);
    market.deliver(SELLER, fourth, FILE).expect("deliver");
    let rejected = market.reject(BUYER, fourth).expect("reject");
    for (name, used) in [
        ("open", opened.energy_used),
        ("deliver", delivered.energy_used),
        ("release", released.energy_used),
        ("claim", claimed.energy_used),
        ("refund", refunded.energy_used),
        ("reject", rejected.energy_used),
    ] {
        println!("{name} used {} energy", used.energy);
        assert!(used < cap, "{name} used {} energy", used.energy);
    }
}

fn hex(bytes: &[u8]) -> String {
    bytes.iter().map(|byte| format!("{byte:02x}")).collect()
}

/// The bytes the gateway and the scripts read and write by hand (services/gateway/src/escrow.ts,
/// scripts/escrow-codec.mjs). Their tests use these same strings, so a change on either side fails both.
#[test]
fn wire_format_is_what_the_gateway_reads() {
    let buyer = AccountAddress([1; 32]);
    let seller = AccountAddress([2; 32]);
    let deadline = Timestamp::from_timestamp_millis(1_797_984_000_000);
    let amount = Amount::from_micro_ccd(40_000_000);
    let listing = "lst_0123456789abcdef".to_string();
    let ones = "01".repeat(32);
    let twos = "02".repeat(32);
    let amount_hex = "005a620200000000";
    let listing_hex = "140000006c73745f30313233343536373839616263646566";
    let deadline_hex = "009832a0a2010000";
    let id_hex = "0700000000000000";

    let opened = Event::Opened { id: 7, buyer, seller, amount, listing: listing.clone(), deadline };
    assert_eq!(hex(&to_bytes(&opened)), format!("00{id_hex}{ones}{twos}{amount_hex}{listing_hex}{deadline_hex}"));
    let released = Event::Released { id: 7, buyer, seller, amount, by: buyer };
    assert_eq!(hex(&to_bytes(&released)), format!("01{id_hex}{ones}{twos}{amount_hex}{ones}"));
    let refunded = Event::Refunded { id: 7, buyer, seller, amount, by: seller };
    assert_eq!(hex(&to_bytes(&refunded)), format!("02{id_hex}{ones}{twos}{amount_hex}{twos}"));
    let hash = HashSha2256([0xab; 32]);
    let hash_hex = "ab".repeat(32);
    let at = Timestamp::from_timestamp_millis(1_797_552_000_000);
    let at_hex = "00cc7286a2010000";
    let delivered = Event::Delivered { id: 7, seller, hash, at };
    assert_eq!(hex(&to_bytes(&delivered)), format!("03{id_hex}{twos}{hash_hex}{at_hex}"));
    let view = DealView {
        id: 7,
        buyer,
        seller,
        amount,
        listing: listing.clone(),
        deadline,
        state: DealState::Released,
        delivered_at: None,
        delivery: None,
        disputed_once: false,
    };
    assert_eq!(hex(&to_bytes(&view)), format!("{id_hex}{ones}{twos}{amount_hex}{listing_hex}{deadline_hex}01000000"));
    let view = DealView {
        id: 7,
        buyer,
        seller,
        amount,
        listing: listing.clone(),
        deadline,
        state: DealState::Disputed,
        delivered_at: Some(at),
        delivery: Some(hash),
        disputed_once: true,
    };
    assert_eq!(hex(&to_bytes(&view)), format!("{id_hex}{ones}{twos}{amount_hex}{listing_hex}{deadline_hex}0401{at_hex}01{hash_hex}01"));
    assert_eq!(hex(&to_bytes(&DeliverParams { id: 7, hash })), format!("{id_hex}{hash_hex}"));
    assert_eq!(hex(&to_bytes(&Event::Disputed { id: 7, by: buyer })), format!("04{id_hex}{ones}"));
    let open = OpenParams { seller, listing, deadline };
    assert_eq!(hex(&to_bytes(&open)), format!("{twos}{listing_hex}{deadline_hex}"));
    assert_eq!(hex(&to_bytes(&7u64)), id_hex);
}

#[test]
fn the_seller_delivers_and_the_deal_records_the_file_and_the_time() {
    let mut market = market();
    let id = market.open(PRICE);
    market.wait(DAY_MS);
    let at = market.chain.block_time();
    let delivered = market.deliver(SELLER, id, FILE).expect("deliver");
    assert_eq!(events(&delivered), vec![Event::Delivered { id, seller: SELLER, hash: FILE, at }]);
    let deal = market.view(id).expect("the deal");
    assert_eq!((deal.state, deal.delivered_at, deal.delivery), (DealState::Delivered, Some(at), Some(FILE)));
    // Delivering moves no money.
    assert_eq!(market.balance(), PRICE);
    assert!(delivered.account_transfers().next().is_none());
}

#[test]
fn only_the_seller_delivers_and_only_while_the_deal_is_open() {
    let mut market = market();
    let id = market.open(PRICE);
    for who in [BUYER, STRANGER] {
        assert_eq!(refusal(&market.deliver(who, id, FILE).expect_err("not the seller")), EscrowError::NotSeller);
    }
    assert_eq!(market.state_of(id), Ok(DealState::Funded));
    assert_eq!(refusal(&market.deliver(SELLER, 99, FILE).expect_err("no deal")), EscrowError::NotFound);

    market.release(BUYER, id).expect("release");
    assert_eq!(refusal(&market.deliver(SELLER, id, FILE).expect_err("after release")), EscrowError::NotFunded);
    let cancelled = market.open(PRICE);
    market.refund(SELLER, cancelled).expect("cancel");
    assert_eq!(refusal(&market.deliver(SELLER, cancelled, FILE).expect_err("after refund")), EscrowError::NotFunded);
}

#[test]
fn a_revised_file_replaces_the_first_and_restarts_the_review() {
    let mut market = market();
    let id = market.open(PRICE);
    market.deliver(SELLER, id, FILE).expect("deliver");
    market.wait(2 * DAY_MS);
    let revised_at = market.chain.block_time();
    let revised = market.deliver(SELLER, id, REVISED).expect("deliver again");
    assert_eq!(events(&revised), vec![Event::Delivered { id, seller: SELLER, hash: REVISED, at: revised_at }]);
    let deal = market.view(id).expect("the deal");
    assert_eq!((deal.state, deal.delivered_at, deal.delivery), (DealState::Delivered, Some(revised_at), Some(REVISED)));
    // Three days after the first file but not after the revised one: the review is not over.
    market.wait(DAY_MS + 1);
    assert_eq!(refusal(&market.claim(SELLER, id).expect_err("review restarted")), EscrowError::ReviewNotOver);
    market.wait(2 * DAY_MS);
    market.claim(SELLER, id).expect("three days after the revised file");
}

/// The hole escrow v2 closes: with v1 a buyer could download the work, wait out the deadline and take the money back.
#[test]
fn a_buyer_cannot_refund_delivered_work_even_after_the_deadline() {
    let mut market = market();
    let id = market.open(PRICE);
    market.deliver(SELLER, id, FILE).expect("deliver");
    assert_eq!(refusal(&market.refund(BUYER, id).expect_err("before the deadline")), EscrowError::AlreadyDelivered);
    market.wait(30 * DAY_MS);
    assert_eq!(refusal(&market.refund(BUYER, id).expect_err("after the deadline")), EscrowError::AlreadyDelivered);
    assert_eq!(market.balance(), PRICE);
    assert_eq!(market.state_of(id), Ok(DealState::Delivered));
}

#[test]
fn work_cannot_be_delivered_from_the_deadline_on() {
    let mut market = market();
    let id = market.open(PRICE);
    market.wait(14 * DAY_MS - 1);
    market.deliver(SELLER, id, FILE).expect("a millisecond before the deadline");
    market.wait(1);
    // At the deadline a revised file is too late as well: it would restart the review on the seller's say.
    assert_eq!(refusal(&market.deliver(SELLER, id, REVISED).expect_err("at the deadline")), EscrowError::TooLate);
    let late = market.open_with(BUYER, PRICE, &params(SELLER, LISTING, days_from_now(15))).expect("open").parse_return_value::<u64>().expect("an id");
    market.wait(DAY_MS);
    assert_eq!(refusal(&market.deliver(SELLER, late, FILE).expect_err("after the deadline")), EscrowError::TooLate);
    // Late work cannot take away the buyer's refund.
    market.refund(BUYER, late).expect("refund after the deadline");
    assert_eq!(market.balance(), PRICE);
}

#[test]
fn the_buyer_releases_delivered_work_at_once() {
    let mut market = market();
    let id = market.open(PRICE);
    market.deliver(SELLER, id, FILE).expect("deliver");
    let seller_before = market.account(SELLER);
    let released = market.release(BUYER, id).expect("release");
    assert_eq!(events(&released), vec![Event::Released { id, buyer: BUYER, seller: SELLER, amount: PRICE, by: BUYER }]);
    assert_eq!(market.account(SELLER), seller_before + PRICE);
    let deal = market.view(id).expect("the deal");
    // The delivered file stays on record after the deal ends.
    assert_eq!((deal.state, deal.delivery), (DealState::Released, Some(FILE)));
    assert_eq!(refusal(&market.claim(SELLER, id).expect_err("already paid")), EscrowError::NotFunded);
}

#[test]
fn the_seller_may_still_refund_delivered_work() {
    let mut market = market();
    let id = market.open(PRICE);
    market.deliver(SELLER, id, FILE).expect("deliver");
    let buyer_before = market.account(BUYER);
    let refunded = market.refund(SELLER, id).expect("the seller gives it back");
    assert_eq!(events(&refunded), vec![Event::Refunded { id, buyer: BUYER, seller: SELLER, amount: PRICE, by: SELLER }]);
    assert_eq!(market.account(BUYER), buyer_before + PRICE);
    assert_eq!(refusal(&market.claim(SELLER, id).expect_err("refunded")), EscrowError::NotFunded);
}

#[test]
fn the_seller_claims_once_the_review_is_over() {
    let mut market = market();
    let id = market.open(PRICE);
    assert_eq!(refusal(&market.claim(SELLER, id).expect_err("nothing delivered")), EscrowError::NotDelivered);
    market.deliver(SELLER, id, FILE).expect("deliver");
    for who in [BUYER, STRANGER] {
        assert_eq!(refusal(&market.claim(who, id).expect_err("not the seller")), EscrowError::NotSeller);
    }
    assert_eq!(refusal(&market.claim(SELLER, id).expect_err("at once")), EscrowError::ReviewNotOver);
    market.wait(REVIEW_DAYS * DAY_MS - 1);
    assert_eq!(refusal(&market.claim(SELLER, id).expect_err("a millisecond early")), EscrowError::ReviewNotOver);
    market.wait(1);
    let seller_before = market.account(SELLER);
    let claimed = market.claim(SELLER, id).expect("claim when the review is over");
    assert_eq!(events(&claimed), vec![Event::Released { id, buyer: BUYER, seller: SELLER, amount: PRICE, by: SELLER }]);
    assert_eq!(market.account(SELLER), seller_before + PRICE - claimed.transaction_fee);
    assert_eq!(claimed.account_transfers().collect::<Vec<_>>(), vec![(market.escrow, PRICE, SELLER)]);
    assert_eq!(market.balance(), Amount::zero());
    assert_eq!(market.state_of(id), Ok(DealState::Released));
    assert_eq!(refusal(&market.claim(SELLER, id).expect_err("again")), EscrowError::NotFunded);
    assert_eq!(refusal(&market.release(BUYER, id).expect_err("after the claim")), EscrowError::NotFunded);
}

#[test]
fn unknown_ids_are_not_found_by_the_new_entrypoints() {
    let mut market = market();
    assert_eq!(refusal(&market.claim(SELLER, 7).expect_err("no deal")), EscrowError::NotFound);
    let refused = market.call(Address::Account(SELLER), SELLER, "deliver", Amount::zero(), OwnedParameter::from_serial(&7u64).expect("parameter")).expect_err("short");
    assert_eq!(refusal(&refused), EscrowError::ParseParams);
}

#[test]
fn the_buyer_rejects_during_the_review_only() {
    let mut market = market();
    let id = market.open(PRICE);
    assert_eq!(refusal(&market.reject(BUYER, id).expect_err("nothing delivered")), EscrowError::NotDelivered);
    market.deliver(SELLER, id, FILE).expect("deliver");
    for who in [SELLER, STRANGER] {
        assert_eq!(refusal(&market.reject(who, id).expect_err("not the buyer")), EscrowError::NotBuyer);
    }
    market.wait(REVIEW_DAYS * DAY_MS - 1);
    let rejected = market.reject(BUYER, id).expect("the last millisecond of the review");
    assert_eq!(events(&rejected), vec![Event::Disputed { id, by: BUYER }]);
    assert_eq!(market.state_of(id), Ok(DealState::Disputed));
    assert_eq!(refusal(&market.reject(BUYER, id).expect_err("already disputed")), EscrowError::NotDelivered);
    assert_eq!(market.balance(), PRICE);
    assert!(rejected.account_transfers().next().is_none());

    let late = market.open(PRICE);
    market.deliver(SELLER, late, FILE).expect("deliver");
    market.wait(REVIEW_DAYS * DAY_MS);
    assert_eq!(refusal(&market.reject(BUYER, late).expect_err("review over")), EscrowError::ReviewOver);
    market.claim(SELLER, late).expect("the seller claims");
    assert_eq!(refusal(&market.reject(BUYER, late).expect_err("paid out")), EscrowError::NotFunded);
}

/// The second hole: with only `claim`, a seller could deliver junk and take the money after three days.
#[test]
fn a_disputed_deal_cannot_be_claimed_or_refunded_by_the_buyer() {
    let mut market = market();
    let id = market.open(PRICE);
    market.deliver(SELLER, id, FILE).expect("junk");
    market.reject(BUYER, id).expect("reject");
    market.wait(30 * DAY_MS);
    assert_eq!(refusal(&market.claim(SELLER, id).expect_err("disputed")), EscrowError::InDispute);
    assert_eq!(refusal(&market.refund(BUYER, id).expect_err("disputed")), EscrowError::AlreadyDelivered);
    // There is no arbiter: the money stays locked until one side gives in.
    assert_eq!(market.balance(), PRICE);
    assert_eq!(market.state_of(id), Ok(DealState::Disputed));
}

#[test]
fn either_side_can_give_in_on_a_disputed_deal() {
    let mut market = market();
    let released = market.disputed();
    let seller_before = market.account(SELLER);
    market.release(BUYER, released).expect("the buyer gives in");
    assert_eq!(market.account(SELLER), seller_before + PRICE);

    let refunded = market.disputed();
    let buyer_before = market.account(BUYER);
    let back = market.refund(SELLER, refunded).expect("the seller gives in");
    assert_eq!(events(&back), vec![Event::Refunded { id: refunded, buyer: BUYER, seller: SELLER, amount: PRICE, by: SELLER }]);
    assert_eq!(market.account(BUYER), buyer_before + PRICE);
    assert_eq!(market.balance(), Amount::zero());
}

#[test]
fn the_seller_answers_a_dispute_with_new_work_even_after_the_deadline() {
    let mut market = market();
    let id = market.disputed();
    market.wait(20 * DAY_MS);
    let at = market.chain.block_time();
    let answered = market.deliver(SELLER, id, REVISED).expect("a new file for the dispute");
    assert_eq!(events(&answered), vec![Event::Delivered { id, seller: SELLER, hash: REVISED, at }]);
    let deal = market.view(id).expect("the deal");
    assert_eq!((deal.state, deal.delivered_at, deal.delivery), (DealState::Delivered, Some(at), Some(REVISED)));
    assert!(deal.disputed_once, "a new file does not clear the dispute");
    // A new review: the buyer may reject again within it.
    market.reject(BUYER, id).expect("reject again");
    market.deliver(SELLER, id, FILE).expect("and again");
    // The deal is `Delivered` and past its deadline, and the seller may still send a revised file.
    market.wait(DAY_MS);
    market.deliver(SELLER, id, REVISED).expect("a revision after the deadline, once disputed");
    assert_eq!(market.balance(), PRICE);
}

/// The third hole: a seller who could claim after a redelivery would redeliver junk until the buyer once missed a
/// review. Once the buyer rejects, only the buyer's release pays the seller.
#[test]
fn a_rejected_deal_is_never_claimed_even_after_a_new_delivery() {
    let mut market = market();
    // Opened first: the helpers set deadlines from the starting block time, and this test waits past them.
    let cancelled = market.disputed();
    let id = market.open(PRICE);
    assert!(!market.view(id).expect("the deal").disputed_once);
    market.deliver(SELLER, id, FILE).expect("deliver");
    assert!(!market.view(id).expect("the deal").disputed_once, "delivering is not a dispute");
    market.reject(BUYER, id).expect("reject");
    assert!(market.view(id).expect("the deal").disputed_once);
    market.deliver(SELLER, id, REVISED).expect("redeliver");
    market.wait(REVIEW_DAYS * DAY_MS + 1);
    assert_eq!(market.state_of(id), Ok(DealState::Delivered));
    assert_eq!(refusal(&market.claim(SELLER, id).expect_err("rejected once")), EscrowError::InDisputeEver);
    market.wait(60 * DAY_MS);
    assert_eq!(refusal(&market.claim(SELLER, id).expect_err("still rejected once")), EscrowError::InDisputeEver);
    // The review is over, so the buyer cannot reject again, and neither side can take the money alone.
    assert_eq!(refusal(&market.reject(BUYER, id).expect_err("review over")), EscrowError::ReviewOver);
    assert_eq!(refusal(&market.refund(BUYER, id).expect_err("delivered")), EscrowError::AlreadyDelivered);
    assert_eq!(market.balance(), PRICE + PRICE);

    let seller_before = market.account(SELLER);
    let released = market.release(BUYER, id).expect("the buyer still pays");
    assert_eq!(events(&released), vec![Event::Released { id, buyer: BUYER, seller: SELLER, amount: PRICE, by: BUYER }]);
    assert_eq!(market.account(SELLER), seller_before + PRICE);

    market.deliver(SELLER, cancelled, REVISED).expect("redeliver, long after the deadline");
    market.wait(REVIEW_DAYS * DAY_MS);
    assert_eq!(refusal(&market.claim(SELLER, cancelled).expect_err("rejected once")), EscrowError::InDisputeEver);
    let buyer_before = market.account(BUYER);
    market.refund(SELLER, cancelled).expect("the seller gives it back");
    assert_eq!(market.account(BUYER), buyer_before + PRICE);
    assert_eq!(market.balance(), Amount::zero());
}

/// No entrypoint lets anyone but the two sides decide a deal: a third account cannot move a disputed payment.
#[test]
fn nobody_else_can_end_a_dispute() {
    let mut market = market();
    let id = market.disputed();
    market.wait(30 * DAY_MS);
    assert_eq!(refusal(&market.release(STRANGER, id).expect_err("a stranger")), EscrowError::NotBuyer);
    assert_eq!(refusal(&market.refund(STRANGER, id).expect_err("a stranger")), EscrowError::NotSeller);
    assert_eq!(refusal(&market.claim(STRANGER, id).expect_err("a stranger")), EscrowError::NotSeller);
    let settle = market.call(Address::Account(STRANGER), STRANGER, "settle", Amount::zero(), OwnedParameter::from_serial(&id).expect("parameter"));
    assert!(settle.is_err(), "there is no settle entrypoint");
    assert_eq!(market.balance(), PRICE);
}
