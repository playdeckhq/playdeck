// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {Test} from "forge-std/Test.sol";
import {TestOwnerId} from "../src/TestOwnerId.sol";
import {PlaydeckLedger, IOwnerCredential} from "../src/PlaydeckLedger.sol";

contract TestOwnerIdTest is Test {
    TestOwnerId private ids;

    function setUp() public {
        ids = new TestOwnerId();
    }

    function test_the_issuer_hands_out_one_identity_per_address() public {
        address holder = makeAddr("holder");
        assertEq(ids.balanceOf(holder), 0);
        ids.issue(holder);
        assertEq(ids.balanceOf(holder), 1);
        vm.expectRevert(abi.encodeWithSelector(TestOwnerId.AlreadyIssued.selector, holder));
        ids.issue(holder);
    }

    function test_nobody_but_the_issuer_can_hand_one_out(address caller) public {
        vm.assume(caller != address(this));
        vm.prank(caller);
        vm.expectRevert(abi.encodeWithSelector(TestOwnerId.NotIssuer.selector, caller));
        ids.issue(caller);
    }

    function test_the_zero_address_cannot_hold_one() public {
        vm.expectRevert(TestOwnerId.ZeroHolder.selector);
        ids.issue(address(0));
    }

    function test_the_ledger_refuses_an_owner_without_one_and_accepts_one_with_one() public {
        PlaydeckLedger ledger = new PlaydeckLedger(IOwnerCredential(address(ids)));
        (address key, uint256 keySecret) = makeAddrAndKey("key");
        address owner = makeAddr("owner");
        uint256 deadline = block.timestamp + 1 hours;
        bytes memory proof = _proof(ledger, keySecret, owner, key, deadline);

        vm.prank(owner);
        vm.expectRevert(abi.encodeWithSelector(PlaydeckLedger.NoCredential.selector, owner));
        ledger.bind(key, deadline, proof);

        ids.issue(owner);
        vm.prank(owner);
        ledger.bind(key, deadline, proof);
        (bool verified, address boundOwner) = ledger.isVerified(key);
        assertTrue(verified);
        assertEq(boundOwner, owner);
    }

    function _proof(PlaydeckLedger ledger, uint256 keySecret, address owner, address key, uint256 deadline)
        private
        view
        returns (bytes memory)
    {
        bytes32 domain = keccak256(
            abi.encode(
                keccak256("EIP712Domain(string name,string version,uint256 chainId,address verifyingContract)"),
                keccak256("PlaydeckLedger"),
                keccak256("1"),
                block.chainid,
                address(ledger)
            )
        );
        bytes32 structHash = keccak256(abi.encode(ledger.BIND_TYPEHASH(), owner, key, ledger.nonces(key), deadline));
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(keySecret, keccak256(abi.encodePacked("\x19\x01", domain, structHash)));
        return abi.encodePacked(r, s, v);
    }
}
