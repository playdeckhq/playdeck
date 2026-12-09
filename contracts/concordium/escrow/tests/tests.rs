//! Tests of `playdeck_escrow` against the module as built: run `cargo concordium test --out concordium_out/module.wasm.v1`.
use concordium_smart_contract_testing::*;
use concordium_std::{to_bytes, Deserial};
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

    /// The invariant: the escrow holds exactly the sum of its funded deals.
    fn assert_holds_funded(&self) {
        let funded = (0..self.count())
            .map(|id| self.view(id).expect("every id below count is a deal"))
            .filter(|deal| deal.state == DealState::Funded)
            .fold(Amount::zero(), |sum, deal| sum + deal.amount);
        assert_eq!(self.balance(), funded, "the escrow's balance must equal the sum of funded deals");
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
        Ok(DealView { id, buyer: BUYER, seller: SELLER, amount: PRICE, listing: LISTING.to_string(), deadline: days_from_now(14), state: DealState::Funded })
    );

    let released = market.release(BUYER, id).expect("release");
    assert_eq!(events(&released), vec![Event::Released { id, buyer: BUYER, seller: SELLER, amount: PRICE }]);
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
    for entrypoint in ["release", "refund", "view", "viewMany", "count"] {
        let message = if entrypoint == "viewMany" {
            OwnedParameter::from_serial(&vec![id]).expect("parameter")
        } else {
            OwnedParameter::from_serial(&id).expect("parameter")
        };
        let refused = market.call(Address::Account(BUYER), BUYER, entrypoint, Amount::from_ccd(1), message);
        assert!(refused.is_err(), "{entrypoint} must not take CCD");
    }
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
fn balance_equals_funded_deals_after_every_step_of_a_random_sequence() {
    let parties = [BUYER, SELLER, STRANGER, OTHER_BUYER];
    for seed in [0x9E37_79B9_7F4A_7C15_u64, 42, 7_777_777, 0xDEAD_BEEF] {
        let mut market = market();
        let mut steps = Steps(seed);
        let mut succeeded = 0;
        for _ in 0..200 {
            let actor = parties[steps.below(parties.len() as u64) as usize];
            let count = market.count();
            // Some ids past the end, so refusals for unknown deals are part of the sequence too.
            let id = steps.below(count + 2);
            let worked = match steps.below(5) {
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
                _ => {
                    market.chain.tick_block_time(Duration::from_millis(steps.below(3 * DAY_MS))).expect("time moves");
                    false
                }
            };
            if worked {
                succeeded += 1;
            }
            market.assert_holds_funded();
        }
        assert!(succeeded > 50, "seed {seed}: the sequence should exercise successful calls, got {succeeded}");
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
    let released = market.release(BUYER, id).expect("release");
    let other = market.open(PRICE);
    let refunded = market.refund(SELLER, other).expect("refund");
    for (name, used) in [("open", opened.energy_used), ("release", released.energy_used), ("refund", refunded.energy_used)] {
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
    let released = Event::Released { id: 7, buyer, seller, amount };
    assert_eq!(hex(&to_bytes(&released)), format!("01{id_hex}{ones}{twos}{amount_hex}"));
    let refunded = Event::Refunded { id: 7, buyer, seller, amount, by: seller };
    assert_eq!(hex(&to_bytes(&refunded)), format!("02{id_hex}{ones}{twos}{amount_hex}{twos}"));
    let view = DealView { id: 7, buyer, seller, amount, listing: listing.clone(), deadline, state: DealState::Released };
    assert_eq!(hex(&to_bytes(&view)), format!("{id_hex}{ones}{twos}{amount_hex}{listing_hex}{deadline_hex}01"));
    let open = OpenParams { seller, listing, deadline };
    assert_eq!(hex(&to_bytes(&open)), format!("{twos}{listing_hex}{deadline_hex}"));
    assert_eq!(hex(&to_bytes(&7u64)), id_hex);
}
