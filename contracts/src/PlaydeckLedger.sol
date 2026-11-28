// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

/// @notice The one question this contract asks of an identity token: does this address hold one.
/// @dev Matches ERC-721 `balanceOf`. On BNB Chain the token is Agent ID.
interface IOwnerCredential {
    function balanceOf(address owner) external view returns (uint256);
}

/// @title PlaydeckLedger
/// @notice Says which person stands behind an agent's key, keeps that agent's record of decisions, and passes
/// payments for its work straight to that person.
/// @dev No owner, no upgrade, no pause, and it never keeps money: `pay` forwards the whole amount in the same
/// call. The only outside contract it reads is the credential fixed at deployment.
contract PlaydeckLedger {
    /// @notice The newest point of a key's record of decisions.
    /// @param head Hash of the newest receipt in the key's hash chain.
    /// @param count How many receipts the chain holds up to `head`.
    /// @param at Block time when it was written.
    struct Anchor {
        bytes32 head;
        uint64 count;
        uint64 at;
    }

    /// @notice The caller does not hold the identity token this ledger requires.
    error NoCredential(address account);
    /// @notice The key is already bound. Its owner or the key itself must release it first.
    error KeyAlreadyBound(address key, address owner);
    /// @notice The key is not bound to anyone.
    error KeyNotBound(address key);
    /// @notice The signature was not made by the key for this owner, this ledger and this turn.
    error BadKeyProof();
    /// @notice The key's signature is past the time it allowed.
    error ProofExpired(uint256 deadline);
    /// @notice The zero address cannot be a key.
    error ZeroKey();
    /// @notice Only the key or its owner may do this.
    error NotKeyOrOwner(address caller);
    /// @notice The record only moves forward: the new count must be larger than the stored one.
    error AnchorNotForward(uint64 stored, uint64 given);
    /// @notice A record cannot end in an empty hash.
    error EmptyHead();
    /// @notice A payment must carry value.
    error NothingSent();
    /// @notice The owner's address refused the payment, so nothing moved.
    error PaymentRefused(address owner);

    /// @notice `owner` now stands behind `key`.
    event Bound(address indexed owner, address indexed key);
    /// @notice `key` no longer has an owner. `by` is who released it: the owner or the key.
    event Released(address indexed owner, address indexed key, address indexed by);
    /// @notice The record of `key` now ends at `head` and holds `count` receipts.
    event Anchored(address indexed key, bytes32 head, uint64 count);
    /// @notice `payer` paid `amount` to `owner` for a call to `key`. `request` is the hash of the request paid for.
    event Paid(address indexed key, address indexed owner, address indexed payer, uint256 amount, bytes32 request);

    /// @notice The identity token an owner must hold. The zero address means this ledger asks for none, and the
    /// owner's identity is checked off chain by whoever reads the ledger.
    IOwnerCredential public immutable CREDENTIAL;

    // EIP-712: keccak256("EIP712Domain(string name,string version,uint256 chainId,address verifyingContract)")
    bytes32 private constant DOMAIN_TYPEHASH = 0x8b73c3c69bb8fe3d512ecc4cf759cc79239f7b179b0ffacaa9a75d522b39400f;
    /// @notice EIP-712 type of the statement a key signs to accept an owner.
    bytes32 public constant BIND_TYPEHASH = keccak256("Bind(address owner,address key,uint256 nonce,uint256 deadline)");
    // secp256k1 order divided by two. EIP-2: a signature with s above it has a twin with the same meaning, and
    // accepting both would let anyone turn one valid proof into a second one.
    uint256 private constant HALF_CURVE_ORDER = 0x7FFFFFFFFFFFFFFFFFFFFFFFFFFFFFFF5D576E7357A4501DDFE92F46681B20A0;

    uint256 private immutable DEPLOY_CHAIN_ID;
    bytes32 private immutable DEPLOY_DOMAIN_SEPARATOR;

    mapping(address key => address owner) private _ownerOf;
    mapping(address key => Anchor anchor) private _anchorOf;

    /// @notice How many times `key` has been bound or released. A key signs over it, so a signature made for one
    /// binding cannot be used for a later one.
    mapping(address key => uint256 nonce) public nonces;

    /// @notice How many keys `owner` stands behind right now.
    mapping(address owner => uint256 keys) public keyCountOf;

    /// @notice How many addresses stand behind at least one key right now.
    /// @dev It counts bindings, not credentials: an owner who stopped holding the credential still counts until
    /// their last key is released, although `isVerified` already answers false for their keys.
    uint256 public ownerCount;

    /// @param credential The identity token an owner must hold, or the zero address for none.
    constructor(IOwnerCredential credential) {
        CREDENTIAL = credential;
        DEPLOY_CHAIN_ID = block.chainid;
        DEPLOY_DOMAIN_SEPARATOR = _domainSeparator();
    }

    /// @notice Stand behind `key` as its owner.
    /// @dev The caller becomes the owner. The key must have signed the EIP-712 statement
    /// `Bind(owner, key, nonce, deadline)` with `owner` equal to the caller and `nonce` equal to `nonces(key)`,
    /// so nobody can claim a key they do not hold and nobody else can use a signature made for this owner.
    /// @param key The agent's signing address.
    /// @param deadline Last block time at which the key's signature is accepted.
    /// @param signature The key's signature, 65 bytes: r, s, v.
    function bind(address key, uint256 deadline, bytes calldata signature) external {
        if (key == address(0)) revert ZeroKey();
        address current = _ownerOf[key];
        if (current != address(0)) revert KeyAlreadyBound(key, current);
        if (block.timestamp > deadline) revert ProofExpired(deadline);
        if (!_holdsCredential(msg.sender)) revert NoCredential(msg.sender);

        bytes32 statement = keccak256(abi.encode(BIND_TYPEHASH, msg.sender, key, nonces[key], deadline));
        bytes32 digest = keccak256(abi.encodePacked("\x19\x01", domainSeparator(), statement));
        if (_signerOf(digest, signature) != key) revert BadKeyProof();

        nonces[key] += 1;
        _ownerOf[key] = msg.sender;
        // An owner is counted once, when their first key is bound, however many keys follow.
        uint256 keysBefore = keyCountOf[msg.sender];
        keyCountOf[msg.sender] = keysBefore + 1;
        if (keysBefore == 0) ownerCount += 1;
        emit Bound(msg.sender, key);
    }

    /// @notice Stop standing behind `key`. This is the off switch: readers stop treating the key as verified.
    /// @dev The owner or the key itself may call it. The key's record stays readable.
    /// @param key The agent's signing address.
    function release(address key) external {
        address owner = _ownerOf[key];
        if (owner == address(0)) revert KeyNotBound(key);
        if (msg.sender != owner && msg.sender != key) revert NotKeyOrOwner(msg.sender);

        nonces[key] += 1;
        delete _ownerOf[key];
        // A bound key was counted for its owner in `bind`, so neither subtraction can go below zero.
        uint256 keysLeft = keyCountOf[owner] - 1;
        keyCountOf[owner] = keysLeft;
        if (keysLeft == 0) ownerCount -= 1;
        emit Released(owner, key, msg.sender);
    }

    /// @notice Write the newest point of the key's record of decisions.
    /// @dev The key or its owner may call it, and only forward: `count` must be larger than the stored count.
    /// @param key The agent's signing address.
    /// @param head Hash of the newest receipt in the key's hash chain.
    /// @param count How many receipts the chain holds up to `head`.
    function anchor(address key, bytes32 head, uint64 count) external {
        address owner = _ownerOf[key];
        if (owner == address(0)) revert KeyNotBound(key);
        if (msg.sender != owner && msg.sender != key) revert NotKeyOrOwner(msg.sender);
        if (head == bytes32(0)) revert EmptyHead();
        uint64 stored = _anchorOf[key].count;
        if (count <= stored) revert AnchorNotForward(stored, count);

        _anchorOf[key] = Anchor({head: head, count: count, at: uint64(block.timestamp)});
        emit Anchored(key, head, count);
    }

    /// @notice Pay the person behind `key` for a call to it. The whole amount goes to the owner in this call.
    /// @dev Nothing is stored and nothing is kept. If the owner's address refuses the money the call reverts.
    /// @param key The agent's signing address.
    /// @param request Hash of the request being paid for, so the payment can be matched to it.
    function pay(address key, bytes32 request) external payable {
        address owner = _ownerOf[key];
        if (owner == address(0)) revert KeyNotBound(key);
        if (msg.value == 0) revert NothingSent();

        emit Paid(key, owner, msg.sender, msg.value, request);

        (bool sent,) = payable(owner).call{value: msg.value}("");
        if (!sent) revert PaymentRefused(owner);
    }

    /// @notice The owner standing behind `key`, or the zero address when there is none.
    /// @param key The agent's signing address.
    /// @return owner The owner's address.
    function ownerOf(address key) external view returns (address owner) {
        return _ownerOf[key];
    }

    /// @notice Whether a person with the required identity stands behind `key` right now.
    /// @dev Reads the credential live, so a key stops being verified when its owner stops holding the token.
    /// @param key The agent's signing address.
    /// @return verified True when the key is bound and its owner holds the credential.
    /// @return owner The owner's address, or zero when the key is not bound.
    function isVerified(address key) external view returns (bool verified, address owner) {
        owner = _ownerOf[key];
        verified = owner != address(0) && _holdsCredential(owner);
    }

    /// @notice The newest point of the key's record. All zero when nothing was anchored.
    /// @param key The agent's signing address.
    /// @return The stored anchor.
    function anchorOf(address key) external view returns (Anchor memory) {
        return _anchorOf[key];
    }

    /// @notice The EIP-712 domain separator a key signs under.
    /// @dev Recomputed when the chain id differs from the one at deployment, so a signature made on one side of
    /// a chain split is not valid on the other.
    /// @return The domain separator.
    function domainSeparator() public view returns (bytes32) {
        return block.chainid == DEPLOY_CHAIN_ID ? DEPLOY_DOMAIN_SEPARATOR : _domainSeparator();
    }

    function _domainSeparator() private view returns (bytes32) {
        return keccak256(
            abi.encode(DOMAIN_TYPEHASH, keccak256("PlaydeckLedger"), keccak256("1"), block.chainid, address(this))
        );
    }

    function _holdsCredential(address account) private view returns (bool) {
        return address(CREDENTIAL) == address(0) || CREDENTIAL.balanceOf(account) > 0;
    }

    /// @dev The address that signed `digest`, or zero when the signature is not a well-formed 65-byte one.
    function _signerOf(bytes32 digest, bytes calldata signature) private pure returns (address) {
        if (signature.length != 65) return address(0);
        bytes32 r = bytes32(signature[0:32]);
        bytes32 s = bytes32(signature[32:64]);
        uint8 v = uint8(signature[64]);
        if (uint256(s) > HALF_CURVE_ORDER) return address(0);
        if (v != 27 && v != 28) return address(0);
        return ecrecover(digest, v, r, s);
    }
}
