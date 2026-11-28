// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {Test} from "forge-std/Test.sol";
import {IOwnerCredential, PlaydeckLedger} from "../src/PlaydeckLedger.sol";

/// An identity token every address holds, so these tests are about the count and nothing else.
contract OpenCredential is IOwnerCredential {
    function balanceOf(address) external pure returns (uint256) {
        return 1;
    }
}

/// Signs and sends binds and releases for a fixed set of owners and keys, in whatever order the fuzzer picks.
contract CountHandler is Test {
    PlaydeckLedger private immutable LEDGER;

    address[] public owners;
    address[] public keys;
    mapping(address key => uint256 secret) private _secretOf;

    constructor(PlaydeckLedger ledger) {
        LEDGER = ledger;
        for (uint256 i = 0; i < 4; i++) {
            owners.push(makeAddr(string.concat("owner ", vm.toString(i))));
        }
        for (uint256 i = 0; i < 7; i++) {
            (address key, uint256 secret) = makeAddrAndKey(string.concat("key ", vm.toString(i)));
            keys.push(key);
            _secretOf[key] = secret;
        }
    }

    function ownersLength() external view returns (uint256) {
        return owners.length;
    }

    function keysLength() external view returns (uint256) {
        return keys.length;
    }

    function bind(uint256 ownerSeed, uint256 keySeed) external {
        address owner = owners[ownerSeed % owners.length];
        address key = keys[keySeed % keys.length];
        if (LEDGER.ownerOf(key) != address(0)) return;

        uint256 deadline = block.timestamp + 1 hours;
        bytes32 statement = keccak256(abi.encode(LEDGER.BIND_TYPEHASH(), owner, key, LEDGER.nonces(key), deadline));
        bytes32 digest = keccak256(abi.encodePacked("\x19\x01", LEDGER.domainSeparator(), statement));
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(_secretOf[key], digest);
        vm.prank(owner);
        LEDGER.bind(key, deadline, abi.encodePacked(r, s, v));
    }

    function release(uint256 keySeed, bool byTheKey) external {
        address key = keys[keySeed % keys.length];
        address owner = LEDGER.ownerOf(key);
        if (owner == address(0)) return;
        vm.prank(byTheKey ? key : owner);
        LEDGER.release(key);
    }
}

contract PlaydeckLedgerCountTest is Test {
    PlaydeckLedger private ledger;
    CountHandler private handler;

    address private owner = makeAddr("owner");
    address private other = makeAddr("other owner");
    address private firstKey;
    uint256 private firstSecret;
    address private secondKey;
    uint256 private secondSecret;

    function setUp() public {
        ledger = new PlaydeckLedger(new OpenCredential());
        handler = new CountHandler(ledger);
        (firstKey, firstSecret) = makeAddrAndKey("first key");
        (secondKey, secondSecret) = makeAddrAndKey("second key");

        targetContract(address(handler));
    }

    function _bind(address as_, address key, uint256 secret) private {
        uint256 deadline = block.timestamp + 1 hours;
        bytes32 statement = keccak256(abi.encode(ledger.BIND_TYPEHASH(), as_, key, ledger.nonces(key), deadline));
        bytes32 digest = keccak256(abi.encodePacked("\x19\x01", ledger.domainSeparator(), statement));
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(secret, digest);
        vm.prank(as_);
        ledger.bind(key, deadline, abi.encodePacked(r, s, v));
    }

    function test_count_startsAtNobody() public view {
        assertEq(ledger.ownerCount(), 0);
        assertEq(ledger.keyCountOf(owner), 0);
    }

    function test_bind_countsAnOwnerWithTheirFirstKey() public {
        _bind(owner, firstKey, firstSecret);
        assertEq(ledger.ownerCount(), 1);
        assertEq(ledger.keyCountOf(owner), 1);
    }

    function test_bind_aSecondKeyOfTheSameOwnerDoesNotCountThemTwice() public {
        _bind(owner, firstKey, firstSecret);
        _bind(owner, secondKey, secondSecret);
        assertEq(ledger.ownerCount(), 1);
        assertEq(ledger.keyCountOf(owner), 2);
    }

    function test_bind_anotherOwnerIsCountedToo() public {
        _bind(owner, firstKey, firstSecret);
        _bind(other, secondKey, secondSecret);
        assertEq(ledger.ownerCount(), 2);
        assertEq(ledger.keyCountOf(owner), 1);
        assertEq(ledger.keyCountOf(other), 1);
    }

    function test_bind_thatRevertsCountsNobody() public {
        _bind(owner, firstKey, firstSecret);
        vm.expectRevert(abi.encodeWithSelector(PlaydeckLedger.KeyAlreadyBound.selector, firstKey, owner));
        vm.prank(other);
        ledger.bind(firstKey, block.timestamp + 1 hours, new bytes(65));
        assertEq(ledger.ownerCount(), 1);
        assertEq(ledger.keyCountOf(other), 0);
    }

    function test_release_ofTheOnlyKeyStopsCountingTheOwner() public {
        _bind(owner, firstKey, firstSecret);
        vm.prank(owner);
        ledger.release(firstKey);
        assertEq(ledger.ownerCount(), 0);
        assertEq(ledger.keyCountOf(owner), 0);
    }

    function test_release_ofOneOfTwoKeysKeepsCountingTheOwner() public {
        _bind(owner, firstKey, firstSecret);
        _bind(owner, secondKey, secondSecret);
        vm.prank(owner);
        ledger.release(firstKey);
        assertEq(ledger.ownerCount(), 1);
        assertEq(ledger.keyCountOf(owner), 1);

        // The key itself may release, and the last release is the one that takes the owner out of the count.
        vm.prank(secondKey);
        ledger.release(secondKey);
        assertEq(ledger.ownerCount(), 0);
        assertEq(ledger.keyCountOf(owner), 0);
    }

    function test_release_thatRevertsChangesNothing() public {
        _bind(owner, firstKey, firstSecret);
        vm.expectRevert(abi.encodeWithSelector(PlaydeckLedger.NotKeyOrOwner.selector, other));
        vm.prank(other);
        ledger.release(firstKey);
        vm.expectRevert(abi.encodeWithSelector(PlaydeckLedger.KeyNotBound.selector, secondKey));
        ledger.release(secondKey);
        assertEq(ledger.ownerCount(), 1);
        assertEq(ledger.keyCountOf(owner), 1);
    }

    function test_rebind_afterReleaseCountsTheOwnerAgainOnce() public {
        _bind(owner, firstKey, firstSecret);
        vm.prank(owner);
        ledger.release(firstKey);
        _bind(owner, firstKey, firstSecret);
        assertEq(ledger.ownerCount(), 1);
        assertEq(ledger.keyCountOf(owner), 1);
    }

    function test_rebind_toAnotherOwnerMovesTheCount() public {
        _bind(owner, firstKey, firstSecret);
        vm.prank(firstKey);
        ledger.release(firstKey);
        _bind(other, firstKey, firstSecret);
        assertEq(ledger.ownerCount(), 1);
        assertEq(ledger.keyCountOf(owner), 0);
        assertEq(ledger.keyCountOf(other), 1);
    }

    /// The counter is the number of owners with a live binding, and each owner's count is their live keys,
    /// whatever order binds and releases came in. Both are recounted here from `ownerOf` alone.
    /// Four owners and seven keys are a small space, so 128 runs of 200 calls cover it without slowing the suite.
    /// forge-config: default.invariant.runs = 128
    /// forge-config: default.invariant.depth = 200
    function invariant_ownerCountIsTheOwnersWithALiveBinding() public view {
        uint256 ownersLength = handler.ownersLength();
        uint256 keysLength = handler.keysLength();
        uint256 withALiveBinding;
        uint256 liveKeys;
        for (uint256 i = 0; i < ownersLength; i++) {
            address counted = handler.owners(i);
            uint256 theirKeys;
            for (uint256 j = 0; j < keysLength; j++) {
                if (ledger.ownerOf(handler.keys(j)) == counted) theirKeys += 1;
            }
            assertEq(ledger.keyCountOf(counted), theirKeys);
            if (theirKeys > 0) withALiveBinding += 1;
            liveKeys += theirKeys;
        }
        assertEq(ledger.ownerCount(), withALiveBinding);

        uint256 bound;
        for (uint256 j = 0; j < keysLength; j++) {
            if (ledger.ownerOf(handler.keys(j)) != address(0)) bound += 1;
        }
        // Every bound key belongs to one of the handler's owners, so nothing is counted outside this recount.
        assertEq(liveKeys, bound);
    }
}
