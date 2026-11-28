// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {Script, console} from "forge-std/Script.sol";
import {TestOwnerId} from "../src/TestOwnerId.sol";
import {PlaydeckLedger, IOwnerCredential} from "../src/PlaydeckLedger.sol";

/// @notice Deploys TestOwnerId and a PlaydeckLedger that requires it, on BNB Chain's test network only, and hands
/// the deployer a test identity so the first bind can be shown. The key comes from DEPLOYER_KEY in the environment.
contract DeployTestnet is Script {
    // BNB Chain test network. TestOwnerId hands out identities at will, so on any other chain it would make
    // "verified owner" mean nothing.
    uint256 private constant BNB_TESTNET = 97;

    error NotTestnet(uint256 chainId);

    function run() external returns (TestOwnerId ids, PlaydeckLedger ledger) {
        if (block.chainid != BNB_TESTNET) revert NotTestnet(block.chainid);
        uint256 deployerKey = vm.envUint("DEPLOYER_KEY");
        address deployer = vm.addr(deployerKey);

        vm.startBroadcast(deployerKey);
        ids = new TestOwnerId();
        ledger = new PlaydeckLedger(IOwnerCredential(address(ids)));
        ids.issue(deployer);
        vm.stopBroadcast();

        require(address(ledger.CREDENTIAL()) == address(ids), "credential mismatch");
        require(ids.balanceOf(deployer) == 1, "deployer holds no test identity");
        console.log("TestOwnerId", address(ids));
        console.log("PlaydeckLedger", address(ledger));
        console.log("test holder", deployer);
    }
}
