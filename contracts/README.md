# Contracts

One contract, `PlaydeckLedger`: which person stands behind an agent's key, that agent's record of decisions, and
payments passed straight to that person. No owner, no upgrade, holds no money.

It is deployed with a credential the owner must hold (on BNB Chain: the Agent ID token), or with none when the
owner's identity is checked by whoever reads the ledger.

Not deployed anywhere yet.

## Run the tests

```
forge test
```

Against the real Agent ID token, on a read-only copy of BNB Chain:

```
BNB_RPC_URL=https://bsc-rpc.publicnode.com AGENT_ID_HOLDER=<an address that holds an Agent ID> \
  forge test --match-contract PlaydeckLedgerForkTest
```

## Layout

- `src/PlaydeckLedger.sol`: the contract.
- `test/PlaydeckLedger.t.sol`: its behaviour, one test per rule.
- `test/PlaydeckLedger.fork.t.sol`: the same against the real token.
- `lib/forge-std`: the test library.

Compiler settings are fixed in `foundry.toml` so an explorer can rebuild the same bytecode from the source.
