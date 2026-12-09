# playdeck_escrow

The escrow behind Playdeck Market's commissions, on Concordium testnet. A commission is custom digital work made
after the purchase (a logo, a translation, a research report, code). The buyer pays the price into the contract from
their own account. The seller gets it only when the buyer accepts the delivered work; otherwise it goes back to the
buyer: the seller can cancel at any time, the buyer can take it back once the deadline has passed. Ready-made digital
items do not use the escrow; they are paid directly over x402.

- No admin, no fee, no upgrade. Nobody can move a deal's money except as below.
- `open` is the only entrypoint that takes CCD. `release` and `refund` are the only ones that pay any out, each exactly
  one deal's amount, to that deal's seller or buyer.
- Invariant, tested after every step of random sequences: the contract's balance equals the sum of the amounts of all
  deals in state `Funded`.

## Entrypoints

| Entrypoint | Parameter | Who | What |
|---|---|---|---|
| `init` | none | anyone | An empty escrow. |
| `open` (payable) | `OpenParams { seller: AccountAddress, listing: String, deadline: Timestamp }` | the buyer, an account | Takes the CCD sent as a new `Funded` deal. Amount > 0, seller ≠ buyer, `listing` ≤ 64 bytes (Playdeck sends its deal id, `dl_` + 16 hex), deadline after the block time and at most 60 days after it (Playdeck asks for 7 days by default). Returns the new `u64` id (0, 1, 2, …). Logs `Opened`. |
| `release` | `u64` id | the deal's buyer, once they have the delivered work | Pays the amount to the seller, state `Released`. Logs `Released`. |
| `refund` | `u64` id | the seller at any time (cancelling), or the buyer once block time ≥ deadline | Pays the amount back to the buyer, state `Refunded`. Logs `Refunded`. |
| `view` | `u64` id | anyone | `DealView { id, buyer, seller, amount, listing, deadline, state }`. |
| `viewMany` | `Vec<u64>`, at most 50 | anyone | `Vec<Option<DealView>>` in the order asked; an unknown id is `None`. |
| `count` | none | anyone | The next id: how many deals were ever opened. |

Energy used (measured in the tests): `open` about 1,200, `release` about 1,310, `refund` about 1,300. Well under the
gate's sponsored-call cap of 30,000.

### Errors

The reject code is minus the position in this list.

| Code | Error | When |
|---|---|---|
| -1 | `NotBuyer` | `release` by anyone but the buyer |
| -2 | `NotSeller` | `refund` by anyone but the seller or the buyer |
| -3 | `NotFunded` | the deal was already released or refunded |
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

### Bytes

concordium-std serialization, integers little-endian. AccountAddress is 32 bytes, Amount a `u64` of micro CCD,
Timestamp a `u64` of milliseconds, String a `u32` length then UTF-8, an enum one tag byte.

- `open` parameter: seller (32) · listing (u32 + bytes) · deadline (u64)
- `release` / `refund` / `view` parameter: id (u64)
- `DealView`: id · buyer · seller · amount · listing · deadline · state (`Funded` 0, `Released` 1, `Refunded` 2)
- Events, first byte the tag: `Opened` 0 (id, buyer, seller, amount, listing, deadline), `Released` 1 (id, buyer,
  seller, amount), `Refunded` 2 (id, buyer, seller, amount, by)

`release` and `refund` log before they pay, so on chain their event sits in the transaction's `Interrupted` entry, not
in `Updated`. The gateway's reader (`services/gateway/src/escrow.ts`) and the scripts (`scripts/escrow-codec.mjs`)
read these bytes by hand; the test `wire_format_is_what_the_gateway_reads` pins the same bytes their tests check.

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
`ESCROW_CONTRACT="<index>,<subindex>"` on the gate. A manual check: `node scripts/escrow-call.mjs open|release|refund|view …`
(usage at the top of that file).

## Credits

While designing this contract we read the escrow contract of
[weilueluo/geo-guard](https://github.com/weilueluo/geo-guard) (`contracts/escrow`, MIT licence) for how a
Concordium escrow lays out deals in a `StateMap` and times refunds against the block time. No code was taken from it:
geo-guard releases through a trusted verifier account set at init; this contract has no verifier, owner, admin or
upgrade path, and only the buyer can release.
