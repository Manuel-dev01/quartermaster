// SPDX-License-Identifier: MIT
pragma solidity 0.8.23;

import { IERC20 } from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import { SafeERC20 } from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import { IERC3009 } from "../interfaces/IERC3009.sol";
import { IERC8004Validation } from "../interfaces/IERC8004.sol";

/// @title EngagementEscrow
/// @notice Holds a hired agent's fee until the work is validated. The buyer funds it with one tUSD8
///         `receiveWithAuthorization` signature (EOA or ERC-1271 smart account). Release happens when the named
///         ERC-8004 validator responds ≥ the threshold for the agreed request, or when the buyer accepts early.
///         The buyer is refunded after the deadline, or as soon as the validator scores the work below threshold.
/// @dev The EIP-3009 nonce *is* the engagement id: keccak256 of every term. So the buyer's signature commits to the
///      payee, amount, deadline, validator and threshold, and nobody can fund different terms with it. Only the
///      escrow can pull a receiveWithAuthorization (FiatToken checks caller == payee), so it can't be front-run
///      into a plain transfer. Conservation (I7): totalFunded == totalReleased + totalRefunded + totalHeld.
contract EngagementEscrow {
    using SafeERC20 for IERC20;

    enum Status {
        None,
        Funded,
        Released,
        Refunded
    }

    struct Terms {
        address buyer;
        address payee; // provider's payout wallet
        uint256 providerAgentId; // ERC-8004 agent id of the provider
        uint128 amount;
        uint40 deadline;
        address validator; // ERC-8004 validator expected to answer requestHash
        bytes32 requestHash; // ERC-8004 validation request for the deliverable
        uint8 minResponse; // 0..100
        bytes32 salt;
    }

    struct Engagement {
        Terms terms;
        Status status;
    }

    bytes32 public constant TERMS_TYPEHASH = keccak256(
        "Engagement(address buyer,address payee,uint256 providerAgentId,uint128 amount,uint40 deadline,address validator,bytes32 requestHash,uint8 minResponse,bytes32 salt)"
    );

    address public immutable token;
    IERC8004Validation public immutable validation;

    mapping(bytes32 id => Engagement) internal _engagements;
    uint256 public totalFunded;
    uint256 public totalReleased;
    uint256 public totalRefunded;
    uint256 public totalHeld;

    event Funded(bytes32 indexed id, address indexed buyer, address indexed payee, uint256 amount, uint40 deadline);
    event Released(bytes32 indexed id, address indexed payee, uint256 amount, uint8 response, bool byBuyer);
    event Refunded(bytes32 indexed id, address indexed buyer, uint256 amount, bool failedValidation);

    error AlreadyExists(bytes32 id);
    error NotFunded(bytes32 id);
    error NotBuyer();
    error NotValidated();
    error NotRefundable();
    error BadTerms();

    constructor(address token_, IERC8004Validation validation_) {
        if (token_ == address(0)) revert BadTerms();
        token = token_;
        validation = validation_;
    }

    function engagementId(Terms calldata t) public view returns (bytes32) {
        return keccak256(abi.encode(TERMS_TYPEHASH, block.chainid, address(this), t));
    }

    function getEngagement(bytes32 id) external view returns (Terms memory terms, Status status) {
        Engagement storage e = _engagements[id];
        return (e.terms, e.status);
    }

    /// @notice Fund an engagement. `signature` is the buyer's EIP-3009 ReceiveWithAuthorization over
    ///         (buyer → this, amount, validAfter, validBefore, nonce = engagementId(terms)).
    function fund(Terms calldata t, uint256 validAfter, uint256 validBefore, bytes calldata signature)
        external
        returns (bytes32 id)
    {
        if (t.amount == 0 || t.payee == address(0) || t.buyer == address(0) || t.minResponse > 100) revert BadTerms();
        if (t.deadline <= block.timestamp) revert BadTerms();
        id = engagementId(t);
        Engagement storage e = _engagements[id];
        if (e.status != Status.None) revert AlreadyExists(id);
        e.terms = t;
        e.status = Status.Funded;
        totalFunded += t.amount;
        totalHeld += t.amount;
        emit Funded(id, t.buyer, t.payee, t.amount, t.deadline);
        // Last: if the authorization is invalid the whole call reverts, event included.
        IERC3009(token).receiveWithAuthorization(t.buyer, address(this), t.amount, validAfter, validBefore, id, signature);
    }

    /// @notice Pay the provider once the agreed validator has scored the deliverable ≥ minResponse. Anyone may call.
    function release(bytes32 id) external {
        Engagement storage e = _funded(id);
        (bool answered, uint8 response) = _validationResult(e.terms);
        if (!answered || response < e.terms.minResponse) revert NotValidated();
        _release(id, e, response, false);
    }

    /// @notice The buyer accepts the work without waiting for a validator.
    function accept(bytes32 id) external {
        Engagement storage e = _funded(id);
        if (msg.sender != e.terms.buyer) revert NotBuyer();
        _release(id, e, 0, true);
    }

    /// @notice Return the fee to the buyer after the deadline, or immediately if the validator failed the work.
    ///         Anyone may call; funds only ever go back to the buyer. Work the agreed validator has passed is never
    ///         refundable, even after the deadline: it can only be released (Phase 5 fix, see
    ///         docs/security/slither-phase5.md, finding QM-01).
    function refund(bytes32 id) external {
        Engagement storage e = _funded(id);
        (bool answered, uint8 response) = _validationResult(e.terms);
        if (answered && response >= e.terms.minResponse) revert NotRefundable();
        bool failed = answered;
        if (!failed && block.timestamp <= e.terms.deadline) revert NotRefundable();
        e.status = Status.Refunded;
        uint256 amount = e.terms.amount;
        totalHeld -= amount;
        totalRefunded += amount;
        IERC20(token).safeTransfer(e.terms.buyer, amount);
        emit Refunded(id, e.terms.buyer, amount, failed);
    }

    // ---------------------------------------------------------------- internal

    function _funded(bytes32 id) internal view returns (Engagement storage e) {
        e = _engagements[id];
        if (e.status != Status.Funded) revert NotFunded(id);
    }

    function _release(bytes32 id, Engagement storage e, uint8 response, bool byBuyer) internal {
        e.status = Status.Released;
        uint256 amount = e.terms.amount;
        totalHeld -= amount;
        totalReleased += amount;
        IERC20(token).safeTransfer(e.terms.payee, amount);
        emit Released(id, e.terms.payee, amount, response, byBuyer);
    }

    /// @dev Answered only if the agreed validator answered for the agreed provider. Unknown requests count as
    ///      unanswered (the registry reverts on them).
    ///      The ERC-8004 v1 ValidationRegistry stamps `lastUpdate` on the *request* (response 0, no hash, no tag)
    ///      and exposes no `hasResponse` getter, so `lastUpdate != 0` alone would read a pending request as a
    ///      failing score and let anyone refund the buyer before the validator answers. A response counts once it
    ///      carries a non-zero score, a responseHash or a tag. A bare 0 with neither is indistinguishable from
    ///      pending: it stays unanswered and the buyer is refunded after the deadline. Validators that fail work
    ///      early must post a responseHash (Quartermaster's validators always do).
    function _validationResult(Terms storage t) internal view returns (bool answered, uint8 response) {
        if (address(validation) == address(0)) return (false, 0);
        try validation.getValidationStatus(t.requestHash) returns (
            address validator, uint256 agentId, uint8 resp, bytes32 responseHash, string memory tag, uint256 lastUpdate
        ) {
            bool responded = resp != 0 || responseHash != bytes32(0) || bytes(tag).length != 0;
            if (validator == t.validator && agentId == t.providerAgentId && lastUpdate != 0 && responded) {
                return (true, resp);
            }
        } catch { }
        return (false, 0);
    }
}
