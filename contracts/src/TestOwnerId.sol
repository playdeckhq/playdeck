// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

/// @title TestOwnerId
/// @notice A test-network stand-in for Agent ID: one non-transferable identity per address, handed out by a single
/// issuer. It exists because Agent ID lives only on BNB Chain's main network, and PlaydeckLedger on the test network
/// still needs a credential to refuse owners who hold none.
/// @dev Answers only `balanceOf`, which is all PlaydeckLedger reads. Never deploy it on a main network.
contract TestOwnerId {
    /// @notice Only the issuer can hand out an identity.
    error NotIssuer(address caller);
    /// @notice The address already holds an identity.
    error AlreadyIssued(address holder);
    /// @notice The zero address cannot hold an identity.
    error ZeroHolder();

    /// @notice `holder` now holds a test identity.
    event Issued(address indexed holder);

    /// @notice The one address allowed to hand out identities, fixed at deployment.
    address public immutable ISSUER;

    mapping(address holder => bool issued) private _issued;

    constructor() {
        ISSUER = msg.sender;
    }

    /// @notice Give `holder` a test identity.
    /// @param holder The address that will hold it.
    function issue(address holder) external {
        if (msg.sender != ISSUER) revert NotIssuer(msg.sender);
        if (holder == address(0)) revert ZeroHolder();
        if (_issued[holder]) revert AlreadyIssued(holder);
        _issued[holder] = true;
        emit Issued(holder);
    }

    /// @notice 1 if `holder` holds a test identity, else 0, as ERC-721 `balanceOf` would answer.
    /// @param holder The address to check.
    function balanceOf(address holder) external view returns (uint256) {
        return _issued[holder] ? 1 : 0;
    }
}
