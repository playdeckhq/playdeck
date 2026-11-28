// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {Test} from "forge-std/Test.sol";
import {IOwnerCredential, PlaydeckLedger} from "../src/PlaydeckLedger.sol";

/// An identity token reduced to the one question the ledger asks of it.
contract CredentialStub is IOwnerCredential {
    mapping(address => uint256) public balanceOf;

    function give(address to) external {
        balanceOf[to] = 1;
    }

    function take(address from) external {
        balanceOf[from] = 0;
    }
}

/// An owner whose address refuses money.
contract RefusingOwner {
    function bindKey(PlaydeckLedger ledger, address key, uint256 deadline, bytes calldata signature) external {
        ledger.bind(key, deadline, signature);
    }
}

/// An owner that calls back into the ledger while being paid.
contract ReenteringOwner {
    PlaydeckLedger private immutable LEDGER;
    address private immutable KEY;
    bool public released;

    constructor(PlaydeckLedger ledger, address key) {
        LEDGER = ledger;
        KEY = key;
    }

    function bindKey(uint256 deadline, bytes calldata signature) external {
        LEDGER.bind(KEY, deadline, signature);
    }

    receive() external payable {
        LEDGER.release(KEY);
        released = true;
    }
}

contract PlaydeckLedgerTest is Test {
    // secp256k1 order. s and (order - s) sign the same message.
    uint256 private constant CURVE_ORDER = 0xFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFEBAAEDCE6AF48A03BBFD25E8CD0364141;

    event Bound(address indexed owner, address indexed key);
    event Released(address indexed owner, address indexed key, address indexed by);
    event Anchored(address indexed key, bytes32 head, uint64 count);
    event Paid(address indexed key, address indexed owner, address indexed payer, uint256 amount, bytes32 request);

    CredentialStub private credential;
    PlaydeckLedger private ledger;

    address private owner = makeAddr("owner");
    address private stranger = makeAddr("stranger");
    uint256 private keySecret;
    address private key;
    uint256 private deadline;

    function setUp() public {
        credential = new CredentialStub();
        ledger = new PlaydeckLedger(credential);
        credential.give(owner);
        (key, keySecret) = makeAddrAndKey("persona key");
        deadline = block.timestamp + 1 hours;
    }

    function _proof(
        PlaydeckLedger target,
        uint256 secret,
        address forOwner,
        address forKey,
        uint256 nonce,
        uint256 until
    ) private view returns (bytes memory) {
        bytes32 statement = keccak256(abi.encode(target.BIND_TYPEHASH(), forOwner, forKey, nonce, until));
        bytes32 digest = keccak256(abi.encodePacked("\x19\x01", target.domainSeparator(), statement));
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(secret, digest);
        return abi.encodePacked(r, s, v);
    }

    function _proof() private view returns (bytes memory) {
        return _proof(ledger, keySecret, owner, key, ledger.nonces(key), deadline);
    }

    function _bind() private {
        bytes memory signature = _proof();
        vm.prank(owner);
        ledger.bind(key, deadline, signature);
    }

    // ── bind ────────────────────────────────────────────────────────────

    function test_bind_recordsTheOwnerBehindTheKey() public {
        // given a key that signed for this owner
        bytes memory signature = _proof();
        // when the owner binds it
        vm.expectEmit(address(ledger));
        emit Bound(owner, key);
        vm.prank(owner);
        ledger.bind(key, deadline, signature);
        // then the ledger names the owner and calls the key verified
        (bool verified, address named) = ledger.isVerified(key);
        assertEq(ledger.ownerOf(key), owner);
        assertTrue(verified);
        assertEq(named, owner);
        assertEq(ledger.nonces(key), 1);
    }

    function test_bind_refusesAnOwnerWithoutTheCredential() public {
        // given a key that signed for someone who holds no identity token
        bytes memory signature = _proof(ledger, keySecret, stranger, key, 0, deadline);
        // then the bind is refused
        vm.expectRevert(abi.encodeWithSelector(PlaydeckLedger.NoCredential.selector, stranger));
        vm.prank(stranger);
        ledger.bind(key, deadline, signature);
    }

    function test_bind_refusesASignatureMadeForAnotherOwner() public {
        // given a second credential holder who got hold of the signature made for the first
        credential.give(stranger);
        bytes memory signature = _proof();
        // then they cannot claim the key with it
        vm.expectRevert(PlaydeckLedger.BadKeyProof.selector);
        vm.prank(stranger);
        ledger.bind(key, deadline, signature);
    }

    function test_bind_refusesAKeyTheCallerDoesNotHold() public {
        // given a signature by some other key
        (, uint256 otherSecret) = makeAddrAndKey("other key");
        bytes memory signature = _proof(ledger, otherSecret, owner, key, 0, deadline);
        // then the owner cannot bind the key it names
        vm.expectRevert(PlaydeckLedger.BadKeyProof.selector);
        vm.prank(owner);
        ledger.bind(key, deadline, signature);
    }

    function test_bind_refusesAnExpiredSignature() public {
        bytes memory signature = _proof();
        vm.warp(deadline + 1);
        vm.expectRevert(abi.encodeWithSelector(PlaydeckLedger.ProofExpired.selector, deadline));
        vm.prank(owner);
        ledger.bind(key, deadline, signature);
    }

    function test_bind_refusesAKeyThatIsAlreadyBound() public {
        _bind();
        credential.give(stranger);
        bytes memory signature = _proof(ledger, keySecret, stranger, key, ledger.nonces(key), deadline);
        vm.expectRevert(abi.encodeWithSelector(PlaydeckLedger.KeyAlreadyBound.selector, key, owner));
        vm.prank(stranger);
        ledger.bind(key, deadline, signature);
    }

    function test_bind_refusesTheZeroKey() public {
        vm.expectRevert(PlaydeckLedger.ZeroKey.selector);
        vm.prank(owner);
        ledger.bind(address(0), deadline, new bytes(65));
    }

    function test_bind_refusesASignatureOfTheWrongLength() public {
        vm.expectRevert(PlaydeckLedger.BadKeyProof.selector);
        vm.prank(owner);
        ledger.bind(key, deadline, new bytes(64));
    }

    function test_bind_refusesTheMirroredSignature() public {
        // given the second signature that exists for every valid one: s mirrored, v flipped
        bytes32 statement = keccak256(abi.encode(ledger.BIND_TYPEHASH(), owner, key, uint256(0), deadline));
        bytes32 digest = keccak256(abi.encodePacked("\x19\x01", ledger.domainSeparator(), statement));
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(keySecret, digest);
        bytes memory mirrored = abi.encodePacked(r, bytes32(CURVE_ORDER - uint256(s)), v == 27 ? uint8(28) : uint8(27));
        // then it is refused, although it recovers to the same key
        vm.expectRevert(PlaydeckLedger.BadKeyProof.selector);
        vm.prank(owner);
        ledger.bind(key, deadline, mirrored);
    }

    function test_bind_refusesASignatureMadeForAnotherLedger() public {
        // given the same key signed for a different deployment
        PlaydeckLedger other = new PlaydeckLedger(credential);
        bytes memory signature = _proof(other, keySecret, owner, key, 0, deadline);
        vm.expectRevert(PlaydeckLedger.BadKeyProof.selector);
        vm.prank(owner);
        ledger.bind(key, deadline, signature);
    }

    function test_bind_refusesASignatureFromBeforeAChainSplit() public {
        // given a signature made on the chain the ledger was deployed on
        bytes memory signature = _proof();
        // when the chain id changes under it
        vm.chainId(block.chainid + 1);
        // then the old signature no longer binds
        vm.expectRevert(PlaydeckLedger.BadKeyProof.selector);
        vm.prank(owner);
        ledger.bind(key, deadline, signature);
    }

    function test_bind_asksForNoCredentialWhenTheLedgerHasNone() public {
        // given a ledger deployed without a credential, as on a chain where identity is checked off chain
        PlaydeckLedger open = new PlaydeckLedger(IOwnerCredential(address(0)));
        bytes memory signature = _proof(open, keySecret, stranger, key, 0, deadline);
        // when anyone binds a key they hold
        vm.prank(stranger);
        open.bind(key, deadline, signature);
        // then the key is bound and reads as verified
        (bool verified, address named) = open.isVerified(key);
        assertTrue(verified);
        assertEq(named, stranger);
    }

    // ── release ─────────────────────────────────────────────────────────

    function test_release_byTheOwnerTurnsTheKeyOff() public {
        _bind();
        vm.expectEmit(address(ledger));
        emit Released(owner, key, owner);
        vm.prank(owner);
        ledger.release(key);
        (bool verified, address named) = ledger.isVerified(key);
        assertFalse(verified);
        assertEq(named, address(0));
    }

    function test_release_byTheKeyItself() public {
        _bind();
        vm.expectEmit(address(ledger));
        emit Released(owner, key, key);
        vm.prank(key);
        ledger.release(key);
        assertEq(ledger.ownerOf(key), address(0));
    }

    function test_release_refusesAStranger() public {
        _bind();
        vm.expectRevert(abi.encodeWithSelector(PlaydeckLedger.NotKeyOrOwner.selector, stranger));
        vm.prank(stranger);
        ledger.release(key);
    }

    function test_release_refusesAKeyThatIsNotBound() public {
        vm.expectRevert(abi.encodeWithSelector(PlaydeckLedger.KeyNotBound.selector, key));
        vm.prank(owner);
        ledger.release(key);
    }

    function test_release_makesTheOldSignatureUseless() public {
        // given a key that left its owner
        bytes memory signature = _proof();
        vm.prank(owner);
        ledger.bind(key, deadline, signature);
        vm.prank(key);
        ledger.release(key);
        // then the owner cannot take it back with the signature from the first binding
        vm.expectRevert(PlaydeckLedger.BadKeyProof.selector);
        vm.prank(owner);
        ledger.bind(key, deadline, signature);
    }

    function test_release_thenTheKeyCanBeBoundAgainWithAFreshSignature() public {
        _bind();
        vm.prank(owner);
        ledger.release(key);
        _bind();
        assertEq(ledger.ownerOf(key), owner);
        assertEq(ledger.nonces(key), 3);
    }

    // ── isVerified ──────────────────────────────────────────────────────

    function test_isVerified_stopsWhenTheOwnerLosesTheCredential() public {
        _bind();
        credential.take(owner);
        (bool verified, address named) = ledger.isVerified(key);
        assertFalse(verified);
        assertEq(named, owner);
    }

    function test_isVerified_isFalseForAnAddressNobodyBound() public view {
        (bool verified, address named) = ledger.isVerified(stranger);
        assertFalse(verified);
        assertEq(named, address(0));
    }

    function test_isVerified_doesNotCountHoldingTheCredentialAsBeingBound() public view {
        // the owner holds the token, but nobody bound the owner's own address as a key
        (bool verified,) = ledger.isVerified(owner);
        assertFalse(verified);
    }

    // ── anchor ──────────────────────────────────────────────────────────

    function test_anchor_byTheKeyWritesTheRecord() public {
        _bind();
        bytes32 head = keccak256("receipt 3");
        vm.expectEmit(address(ledger));
        emit Anchored(key, head, 3);
        vm.prank(key);
        ledger.anchor(key, head, 3);
        PlaydeckLedger.Anchor memory stored = ledger.anchorOf(key);
        assertEq(stored.head, head);
        assertEq(stored.count, 3);
        assertEq(stored.at, block.timestamp);
    }

    function test_anchor_byTheOwner() public {
        _bind();
        vm.prank(owner);
        ledger.anchor(key, keccak256("receipt 1"), 1);
        assertEq(ledger.anchorOf(key).count, 1);
    }

    function test_anchor_refusesAStranger() public {
        _bind();
        vm.expectRevert(abi.encodeWithSelector(PlaydeckLedger.NotKeyOrOwner.selector, stranger));
        vm.prank(stranger);
        ledger.anchor(key, keccak256("receipt 1"), 1);
    }

    function test_anchor_refusesAKeyThatIsNotBound() public {
        vm.expectRevert(abi.encodeWithSelector(PlaydeckLedger.KeyNotBound.selector, key));
        vm.prank(key);
        ledger.anchor(key, keccak256("receipt 1"), 1);
    }

    function test_anchor_refusesAnEmptyHead() public {
        _bind();
        vm.expectRevert(PlaydeckLedger.EmptyHead.selector);
        vm.prank(key);
        ledger.anchor(key, bytes32(0), 1);
    }

    function test_anchor_refusesGoingBackOrStandingStill() public {
        _bind();
        vm.startPrank(key);
        ledger.anchor(key, keccak256("receipt 5"), 5);
        vm.expectRevert(abi.encodeWithSelector(PlaydeckLedger.AnchorNotForward.selector, uint64(5), uint64(5)));
        ledger.anchor(key, keccak256("another receipt 5"), 5);
        vm.expectRevert(abi.encodeWithSelector(PlaydeckLedger.AnchorNotForward.selector, uint64(5), uint64(4)));
        ledger.anchor(key, keccak256("receipt 4"), 4);
        vm.stopPrank();
    }

    function test_anchor_staysReadableAfterRelease() public {
        _bind();
        vm.prank(key);
        ledger.anchor(key, keccak256("receipt 2"), 2);
        vm.prank(owner);
        ledger.release(key);
        assertEq(ledger.anchorOf(key).count, 2);
    }

    function testFuzz_anchor_onlyEverMovesForward(uint64 first, uint64 second) public {
        first = uint64(bound(first, 1, type(uint64).max));
        _bind();
        vm.startPrank(key);
        ledger.anchor(key, keccak256("first"), first);
        if (second <= first) {
            vm.expectRevert(abi.encodeWithSelector(PlaydeckLedger.AnchorNotForward.selector, first, second));
            ledger.anchor(key, keccak256("second"), second);
            assertEq(ledger.anchorOf(key).count, first);
        } else {
            ledger.anchor(key, keccak256("second"), second);
            assertEq(ledger.anchorOf(key).count, second);
        }
        vm.stopPrank();
    }

    // ── pay ─────────────────────────────────────────────────────────────

    function test_pay_sendsTheWholeAmountToTheOwner() public {
        _bind();
        bytes32 request = keccak256("GET /ask");
        vm.deal(stranger, 1 ether);
        vm.expectEmit(address(ledger));
        emit Paid(key, owner, stranger, 0.01 ether, request);
        vm.prank(stranger);
        ledger.pay{value: 0.01 ether}(key, request);
        assertEq(owner.balance, 0.01 ether);
        assertEq(address(ledger).balance, 0);
    }

    function test_pay_refusesAnEmptyPayment() public {
        _bind();
        vm.expectRevert(PlaydeckLedger.NothingSent.selector);
        vm.prank(stranger);
        ledger.pay(key, keccak256("request"));
    }

    function test_pay_refusesAKeyThatIsNotBound() public {
        vm.deal(stranger, 1 ether);
        vm.expectRevert(abi.encodeWithSelector(PlaydeckLedger.KeyNotBound.selector, key));
        vm.prank(stranger);
        ledger.pay{value: 1 wei}(key, keccak256("request"));
    }

    function test_pay_movesNothingWhenTheOwnerRefusesMoney() public {
        // given a key bound by a contract that cannot receive money
        RefusingOwner refusing = new RefusingOwner();
        credential.give(address(refusing));
        refusing.bindKey(ledger, key, deadline, _proof(ledger, keySecret, address(refusing), key, 0, deadline));
        vm.deal(stranger, 1 ether);
        // then the payment reverts and the payer keeps the money
        vm.expectRevert(abi.encodeWithSelector(PlaydeckLedger.PaymentRefused.selector, address(refusing)));
        vm.prank(stranger);
        ledger.pay{value: 0.5 ether}(key, keccak256("request"));
        assertEq(stranger.balance, 1 ether);
        assertEq(address(ledger).balance, 0);
    }

    function test_pay_keepsNothingWhenTheOwnerCallsBackIn() public {
        // given an owner that releases its key while it is being paid
        ReenteringOwner reentering = new ReenteringOwner(ledger, key);
        credential.give(address(reentering));
        reentering.bindKey(deadline, _proof(ledger, keySecret, address(reentering), key, 0, deadline));
        vm.deal(stranger, 1 ether);
        // when it is paid
        vm.prank(stranger);
        ledger.pay{value: 0.2 ether}(key, keccak256("request"));
        // then the owner has the money, the key is released, and the ledger holds nothing
        assertTrue(reentering.released());
        assertEq(address(reentering).balance, 0.2 ether);
        assertEq(ledger.ownerOf(key), address(0));
        assertEq(address(ledger).balance, 0);
    }

    function testFuzz_pay_neverKeepsMoney(uint96 amount, bytes32 request) public {
        amount = uint96(bound(amount, 1, type(uint96).max));
        _bind();
        vm.deal(stranger, amount);
        vm.prank(stranger);
        ledger.pay{value: amount}(key, request);
        assertEq(owner.balance, amount);
        assertEq(address(ledger).balance, 0);
    }

    function test_plainTransfersToTheLedgerAreRefused() public {
        // the ledger has no way to give money back, so it must not accept any outside of pay
        vm.deal(stranger, 1 ether);
        vm.prank(stranger);
        (bool sent,) = address(ledger).call{value: 1 wei}("");
        assertFalse(sent);
    }
}
