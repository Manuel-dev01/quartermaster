// SPDX-License-Identifier: MIT
pragma solidity 0.8.23;

import { CaveatEnforcer } from "@metamask/delegation-framework/enforcers/CaveatEnforcer.sol";
import { ModeCode } from "@metamask/delegation-framework/utils/Types.sol";
import { BreakerRegistry } from "../breaker/BreakerRegistry.sol";

/// @title CircuitBreakerEnforcer
/// @notice Refuses a redemption while the BreakerRegistry says stop: the realm is tripped, this delegation's hash
///         is tripped, this link's delegator is quarantined, or the redeemer is quarantined.
/// @dev Terms: abi.encodePacked(address realm) — 20 bytes. Put it on the root (the treasury signs it, so every
///      chain from that root is covered by a realm trip and by redeemer quarantine) and on every redelegation
///      (the SDK adds it, and the signer refuses to sign a redelegation without it) so a guardian can trip a
///      single branch by its hash. Stateless and view-only, so anyone calling it directly changes nothing.
contract CircuitBreakerEnforcer is CaveatEnforcer {
    BreakerRegistry public immutable registry;

    constructor(BreakerRegistry registry_) {
        registry = registry_;
    }

    function beforeHook(
        bytes calldata _terms,
        bytes calldata,
        ModeCode,
        bytes calldata,
        bytes32 _delegationHash,
        address _delegator,
        address _redeemer
    )
        public
        view
        override
    {
        uint8 code = registry.check(getTermsInfo(_terms), _delegationHash, _delegator, _redeemer);
        if (code == 0) return;
        if (code == 1) revert("CircuitBreakerEnforcer:realm-tripped");
        if (code == 2) revert("CircuitBreakerEnforcer:delegation-tripped");
        if (code == 3) revert("CircuitBreakerEnforcer:delegator-quarantined");
        revert("CircuitBreakerEnforcer:redeemer-quarantined");
    }

    function getTermsInfo(bytes calldata _terms) public pure returns (address realm_) {
        require(_terms.length == 20, "CircuitBreakerEnforcer:invalid-terms-length");
        realm_ = address(bytes20(_terms));
    }
}
