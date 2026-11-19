// SPDX-License-Identifier: MIT
pragma solidity 0.8.23;

/// @title BreakerRegistry
/// @notice The second, independent kill switch. A realm is the account whose budget a delegation tree spends
///         (the Kernel treasury). The realm appoints guardians (a watchtower, an on-call human). A guardian can
///         only *stop* things: trip one delegation hash, quarantine one agent, or trip the whole realm. Only the
///         realm itself (its root validator, i.e. the CFO through a UserOp) can resume. Guardians need no access
///         to the smart account or the bundler.
/// @dev Read by `CircuitBreakerEnforcer` on every redemption that carries it.
contract BreakerRegistry {
    mapping(address realm => mapping(address guardian => bool)) public isGuardian;
    mapping(address realm => mapping(bytes32 delegationHash => bool)) public isTripped;
    mapping(address realm => mapping(address agent => bool)) public isQuarantined;
    mapping(address realm => bool) public isRealmTripped;

    event GuardianSet(address indexed realm, address indexed guardian, bool enabled);
    event DelegationTripped(address indexed realm, bytes32 indexed delegationHash, address indexed by, string reason);
    event AgentQuarantined(address indexed realm, address indexed agent, address indexed by, string reason);
    event RealmTripped(address indexed realm, address indexed by, string reason);
    event DelegationReset(address indexed realm, bytes32 indexed delegationHash);
    event AgentReleased(address indexed realm, address indexed agent);
    event RealmReset(address indexed realm);

    error NotGuardian(address realm, address caller);

    modifier onlyGuardianOrRealm(address realm) {
        if (msg.sender != realm && !isGuardian[realm][msg.sender]) revert NotGuardian(realm, msg.sender);
        _;
    }

    // ---------------------------------------------------------------- realm administration (msg.sender = realm)

    function setGuardian(address guardian, bool enabled) external {
        isGuardian[msg.sender][guardian] = enabled;
        emit GuardianSet(msg.sender, guardian, enabled);
    }

    function resetDelegation(bytes32 delegationHash) external {
        isTripped[msg.sender][delegationHash] = false;
        emit DelegationReset(msg.sender, delegationHash);
    }

    function releaseAgent(address agent) external {
        isQuarantined[msg.sender][agent] = false;
        emit AgentReleased(msg.sender, agent);
    }

    function resetRealm() external {
        isRealmTripped[msg.sender] = false;
        emit RealmReset(msg.sender);
    }

    // ---------------------------------------------------------------- stop switches (guardian or realm)

    function tripDelegation(address realm, bytes32 delegationHash, string calldata reason)
        external
        onlyGuardianOrRealm(realm)
    {
        isTripped[realm][delegationHash] = true;
        emit DelegationTripped(realm, delegationHash, msg.sender, reason);
    }

    function quarantineAgent(address realm, address agent, string calldata reason) external onlyGuardianOrRealm(realm) {
        isQuarantined[realm][agent] = true;
        emit AgentQuarantined(realm, agent, msg.sender, reason);
    }

    function tripRealm(address realm, string calldata reason) external onlyGuardianOrRealm(realm) {
        isRealmTripped[realm] = true;
        emit RealmTripped(realm, msg.sender, reason);
    }

    // ---------------------------------------------------------------- read

    /// @return code 0 = ok, 1 = realm tripped, 2 = delegation tripped, 3 = delegator quarantined,
    ///         4 = redeemer quarantined
    function check(address realm, bytes32 delegationHash, address delegator, address redeemer)
        external
        view
        returns (uint8 code)
    {
        if (isRealmTripped[realm]) return 1;
        if (isTripped[realm][delegationHash]) return 2;
        if (isQuarantined[realm][delegator]) return 3;
        if (isQuarantined[realm][redeemer]) return 4;
        return 0;
    }
}
