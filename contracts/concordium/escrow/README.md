# playdeck_escrow

The escrow behind Playdeck Market's commissions, on Concordium testnet. A commission is custom digital work made
after the purchase (a logo, a translation, a research report, code). Ready-made digital items do not use the escrow;
they are paid directly over x402.

## The rules

The buyer opens a deal and pays the price into the contract. From then on:

| State | Buyer | Seller |
|---|---|---|
| `Funded` (paid in, nothing delivered) | `release`: pay the seller. `refund` from the deadline on. | `deliver` before the deadline. `refund` at any time. |
| `Delivered` (a file's SHA-256 and time on record) | `release`. `reject` during the 3-day review. No refund. | `deliver` again before the deadline (replaces the file, new review), or at any time once the buyer has rejected the deal. `claim` once the review is over, only if the buyer never rejected the deal. `refund` at any time. |
| `Disputed` (the buyer rejected the work) | `release`. No refund. | `deliver` again, even after the deadline (→ `Delivered`, new review). `refund` at any time. No claim, now or later. |
| `Released` / `Refunded` | final | final |

Nobody else can act on a deal: there is no admin and no arbiter.

In words:

1. The seller must deliver before the deadline. If nothing was delivered by then, the buyer takes the money back.
2. Once work is delivered the buyer can no longer refund on their own. A buyer cannot download the work, wait out the
   deadline and take the money back.
3. The buyer has 3 days from the latest delivery to accept (`release`) or reject (`reject`). Silence counts as
   acceptance: after the review the seller can `claim`. A seller cannot deliver junk and claim, because the buyer can
   reject it.
4. Once the buyer rejects a deal, the seller can never `claim` it, not even after delivering again and waiting out a
   new review (`disputed_once` stays true). Otherwise a seller could redeliver junk until the buyer once missed a
   review. After a dispute only the buyer's `release` pays the seller; the seller can still deliver new work for the
   buyer to look at, or give in (`refund`).
5. A late answer to a dispute is allowed: the buyer could no longer refund anyway, and can reject the new file too.

Guarantees:

- No admin, no fee, no upgrade. Nobody can move a deal's money except as above.
- `open` is the only entrypoint that takes CCD. `release`, `claim` and `refund` are the only ones that pay any out,
  each exactly one deal's amount, to that deal's seller or buyer.
- Invariant, tested after every step of random sequences of all calls: the contract's balance equals the sum of the
  amounts of all deals in state `Funded`, `Delivered` or `Disputed`.

**Disputes: no arbiter yet.** A disputed payment stays locked until the buyer releases it or the seller refunds it;
neither side can take it alone. The hash on chain proves which file was delivered and when, not that it is good. A
seller-accepted arbiter is the next step. An arbiter chosen by the buyer alone is not safe: it could be the buyer's
own second account and take the payment for delivered work back.

## Entrypoints

| Entrypoint | Parameter | Who | What |
|---|---|---|---|
| `init` | none | anyone | An empty escrow. |
| `open` (payable) | `OpenParams { seller: AccountAddress, listing: String, deadline: Timestamp }` | the buyer, an account | Takes the CCD sent as a new `Funded` deal. Amount > 0, seller ≠ buyer, `listing` ≤ 64 bytes (Playdeck sends its deal id, `dl_` + 16 hex), deadline after the block time and at most 60 days after it (Playdeck asks for 7 days by default). Returns the new `u64` id (0, 1, 2, …). Logs `Opened`. |
| `deliver` | `DeliverParams { id: u64, hash: HashSha2256 }` | the seller | While open: before the deadline, or at any time once the buyer has rejected the deal: state `Delivered`, `delivered_at` = block time, `delivery` = hash. Logs `Delivered`. |
| `reject` | `u64` id | the buyer | While `Delivered` and block time < `delivered_at` + 3 days: state `Disputed`, `disputed_once` = true for good. Logs `Disputed`. |
| `release` | `u64` id | the buyer | While `Funded`, `Delivered` or `Disputed`: pays the seller, state `Released`. Logs `Released` with `by` = buyer. |
| `claim` | `u64` id | the seller | While `Delivered`, `disputed_once` false and block time ≥ `delivered_at` + 3 days: pays the seller, state `Released`. Logs `Released` with `by` = seller. |
| `refund` | `u64` id | the seller while `Funded`, `Delivered` or `Disputed`; the buyer only while `Funded` and block time ≥ deadline | Pays the buyer back, state `Refunded`. Logs `Refunded`. |
| `view` | `u64` id | anyone | `DealView { id, buyer, seller, amount, listing, deadline, state, delivered_at, delivery, disputed_once }`. |
| `viewMany` | `Vec<u64>`, at most 50 | anyone | `Vec<Option<DealView>>` in the order asked; an unknown id is `None`. |
| `count` | none | anyone | The next id: how many deals were ever opened. |

A claim is logged as `Released`, not as an event of its own: either way the seller was paid, and `by` tells a
release (the buyer) from a claim (the seller).

Energy used (measured in the tests): `open` about 1,200, `deliver` 1,115, `reject` 1,020, `release` 1,415, `claim`
1,380, `refund` 1,320. Well under the gate's sponsored-call cap of 30,000.

### Errors

The reject code is minus the position in this list. New errors are added at the end, so every code keeps its meaning.

| Code | Error | When |
|---|---|---|
| -1 | `NotBuyer` | `release` or `reject` by anyone but the buyer |
| -2 | `NotSeller` | `deliver` or `claim` by anyone but the seller; `refund` by anyone but the seller or the buyer |
| -3 | `NotFunded` | the deal is over: already released or refunded |
| -4 | `TooEarly` | the buyer's `refund` before the deadline |
| -5 | `ZeroAmount` | `open` with no CCD |
| -6 | `BadDeadline` | deadline not after the block time, or more than 60 days after it |
| -7 | `SameParty` | seller = buyer |
| -8 | `ListingTooLong` | listing over 64 bytes |
| -9 | `OnlyAccounts` | `open` called by a contract |
| -10 | `NotFound` | no deal with this id |
| -11 | `TooMany` | `viewMany` with more than 50 ids |
| -12 | `ParseParams` | the parameter could not be read |
| -13 | `LogFailed` | the event could not be logged |
| -14 | `TransferFailed` | the transfer out failed (the whole call is undone) |
| -15 | `IdOverflow` | ids are spent |
| -16 | `NotDelivered` | `claim` or `reject` on a deal that is not `Delivered` |
| -17 | `ReviewNotOver` | `claim` less than 3 days after the latest delivery |
| -18 | `AlreadyDelivered` | the buyer's `refund` after work was delivered |
| -19 | `TooLate` | `deliver` at or after the deadline on a deal the buyer never rejected |
| -20 | `ReviewOver` | `reject` 3 days or more after the latest delivery |
| -21 | `InDispute` | `claim` on a disputed deal |
| -22 | `InDisputeEver` | `claim` on a deal the buyer rejected once, after the seller delivered again |

### Bytes

concordium-std serialization, integers little-endian. AccountAddress is 32 bytes, Amount a `u64` of micro CCD,
Timestamp a `u64` of milliseconds, String a `u32` length then UTF-8, HashSha2256 32 bytes, `Option<T>` one byte (0
none, 1 some) then `T` when some, an enum one tag byte.

- `open` parameter: seller (32) · listing (u32 + bytes) · deadline (u64)
- `deliver` parameter: id (u64) · hash (32)
- `reject` / `release` / `claim` / `refund` / `view` parameter: id (u64)
- `DealView`: id · buyer · seller · amount · listing · deadline · state (`Funded` 0, `Released` 1, `Refunded` 2,
  `Delivered` 3, `Disputed` 4) · delivered_at (Option<Timestamp>) · delivery (Option<HashSha2256>) · disputed_once (bool, one byte 0/1)
- Events, first byte the tag:
  - `Opened` 0: id, buyer, seller, amount, listing, deadline
  - `Released` 1: id, buyer, seller, amount, by
  - `Refunded` 2: id, buyer, seller, amount, by
  - `Delivered` 3: id, seller, hash, at
  - `Disputed` 4: id, by

`release`, `claim` and `refund` log before they pay, so on chain their event sits in the transaction's `Interrupted`
entry, not in `Updated`. The gateway's reader (`services/gateway/src/escrow.ts`) and the scripts
(`scripts/escrow-codec.mjs`) read these bytes by hand; the test `wire_format_is_what_the_gateway_reads` pins the same
bytes their tests check.

## Build and test

Needs `cargo-concordium` 5 and the `wasm32v1-none` target (`rustup target add wasm32v1-none`). concordium-std 11:
cargo-concordium 5 builds for `wasm32v1-none`, which concordium-std 10 does not support.

```
cd contracts/concordium/escrow
cargo concordium build --out concordium_out/module.wasm.v1
cargo concordium test --out concordium_out/module.wasm.v1
```

The tests (`tests/tests.rs`) run the built module on `concordium-smart-contract-testing`'s local chain.

## Deploy (testnet)

```
node scripts/escrow-deploy.mjs --export <path to a testnet wallet export>
```

Prints the module reference, the instance and both transaction hashes, and writes them to `DEPLOYED.md`. Then set
`ESCROW_CONTRACT="<index>,<subindex>"` on the gate and the API. A manual check:
`node scripts/escrow-call.mjs open|deliver|reject|release|claim|refund|view …` (usage at the top of that file).

## Credits

While designing this contract we read the escrow contract of
[weilueluo/geo-guard](https://github.com/weilueluo/geo-guard) (`contracts/escrow`, MIT licence) for how a
Concordium escrow lays out deals in a `StateMap` and times refunds against the block time. No code was taken from it:
geo-guard releases through a trusted verifier account set at init; this contract has no verifier, owner, admin or
upgrade path.
