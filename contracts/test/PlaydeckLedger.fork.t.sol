// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {Test} from "forge-std/Test.sol";
import {IOwnerCredential, PlaydeckLedger} from "../src/PlaydeckLedger.sol";

/// Runs the ledger against the real Agent ID token on BNB Chain. Reads only: nothing is sent to the chain.
///
///   BNB_RPC_URL=<a BNB Chain endpoint> AGENT_ID_HOLDER=<an address that holds an Agent ID> \
///     forge test --match-contract PlaydeckLedgerForkTest
///
/// Without both settings the tests pass without checking anything, so the ordinary run needs no network.
contract PlaydeckLedgerForkTest is Test {
    // "SPACE ID Agent ID" (symbol AI), the ERC-721 the Agent ID Hackathon names. One per user, not transferable.
    address private constant AGENT_ID = 0x60B9262456dE011F7d15a54CdD8c48bAaa8B022F;
    uint256 private constant BNB_CHAIN_ID = 56;

    PlaydeckLedger private ledger;
    address private holder;
    bool private live;

    function setUp() public {
        string memory rpc = vm.envOr("BNB_RPC_URL", string(""));
        holder = vm.envOr("AGENT_ID_HOLDER", address(0));
        live = bytes(rpc).length > 0 && holder != address(0);
        if (!live) return;
        vm.createSelectFork(rpc);
        assertEq(block.chainid, BNB_CHAIN_ID, "BNB_RPC_URL is not BNB Chain");
        ledger = new PlaydeckLedger(IOwnerCredential(AGENT_ID));
    }

    function _proof(uint256 secret, address owner, address key, uint256 deadline) private view returns (bytes memory) {
        bytes32 statement = keccak256(abi.encode(ledger.BIND_TYPEHASH(), owner, key, ledger.nonces(key), deadline));
        bytes32 digest = keccak256(abi.encodePacked("\x19\x01", ledger.domainSeparator(), statement));
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(secret, digest);
        return abi.encodePacked(r, s, v);
    }

    function test_fork_anAgentIdHolderCanStandBehindAKey() public {
        if (!live) return;
        // given an address that holds a real Agent ID, and a key that signed for it
        assertGt(IOwnerCredential(AGENT_ID).balanceOf(holder), 0, "AGENT_ID_HOLDER holds no Agent ID");
        (address key, uint256 secret) = makeAddrAndKey("persona key");
        uint256 deadline = block.timestamp + 1 hours;
        bytes memory signature = _proof(secret, holder, key, deadline);
        // when the holder binds the key
        vm.prank(holder);
        ledger.bind(key, deadline, signature);
        // then the ledger calls the key verified, naming the holder
        (bool verified, address owner) = ledger.isVerified(key);
        assertTrue(verified);
        assertEq(owner, holder);
    }

    function test_fork_anAddressWithoutAnAgentIdIsRefused() public {
        if (!live) return;
        // given a fresh address, which holds no Agent ID
        address nobody = makeAddr("nobody");
        (address key, uint256 secret) = makeAddrAndKey("persona key");
        uint256 deadline = block.timestamp + 1 hours;
        bytes memory signature = _proof(secret, nobody, key, deadline);
        // then it cannot stand behind a key
        vm.expectRevert(abi.encodeWithSelector(PlaydeckLedger.NoCredential.selector, nobody));
        vm.prank(nobody);
        ledger.bind(key, deadline, signature);
    }
}
