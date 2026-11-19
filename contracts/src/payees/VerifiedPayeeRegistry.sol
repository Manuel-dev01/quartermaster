// SPDX-License-Identifier: MIT
pragma solidity 0.8.23;

import { Ownable2Step, Ownable } from "@openzeppelin/contracts/access/Ownable2Step.sol";
import { IERC8004Identity, IERC8004Reputation } from "../interfaces/IERC8004.sol";

/// @title VerifiedPayeeRegistry
/// @notice Confirmation of Payee for machines, backed by ERC-8004. A payee is verified for an agent when it is
///         that agent's *current* ERC-8004 agentWallet (bound by an EIP-712/ERC-1271 proof, cleared on transfer)
///         and the agent's cached reputation from trusted reviewers meets the caller's bar.
/// @dev ERC-8004 `getSummary` loops over every feedback entry (S4: ~2k gas per entry, unbounded), so it must not
///      run inside each payment. `refresh(agentId)` is permissionless and caches a 0–100 score; payments read the
///      cache in O(1) and can demand a maximum age. The curator only chooses whose reviews count.
contract VerifiedPayeeRegistry is Ownable2Step {
    struct Score {
        uint8 score; // 0..100, summary value clipped
        uint64 count; // feedback entries counted
        uint40 updatedAt;
    }

    IERC8004Identity public immutable identity;
    IERC8004Reputation public immutable reputation;

    address[] internal _reviewers;
    string public tag;
    mapping(uint256 agentId => Score) public scores;

    event ReviewersSet(address[] reviewers, string tag);
    event ScoreRefreshed(uint256 indexed agentId, uint8 score, uint64 count);

    error NoReviewers();

    constructor(address owner_, IERC8004Identity identity_, IERC8004Reputation reputation_) Ownable(owner_) {
        identity = identity_;
        reputation = reputation_;
    }

    function setReviewers(address[] calldata reviewers_, string calldata tag_) external onlyOwner {
        _reviewers = reviewers_;
        tag = tag_;
        emit ReviewersSet(reviewers_, tag_);
    }

    function reviewers() external view returns (address[] memory) {
        return _reviewers;
    }

    /// @notice Recompute an agent's cached score from the ERC-8004 Reputation registry. Anyone may call it.
    function refresh(uint256 agentId) external returns (uint8 score) {
        if (_reviewers.length == 0) revert NoReviewers();
        (uint64 count, int128 value, uint8 decimals) = reputation.getSummary(agentId, _reviewers, tag, "");
        score = _normalise(value, decimals);
        scores[agentId] = Score(score, count, uint40(block.timestamp));
        emit ScoreRefreshed(agentId, score, count);
    }

    /// @notice True if `payee` is agent `agentId`'s current agentWallet and its cached score passes the bar.
    /// @param maxAge seconds; 0 = any age.
    function isVerified(address payee, uint256 agentId, uint8 minScore, uint64 minCount, uint40 maxAge)
        public
        view
        returns (bool)
    {
        if (payee == address(0)) return false;
        Score memory s = scores[agentId];
        if (s.updatedAt == 0 || s.score < minScore || s.count < minCount) return false;
        if (maxAge != 0 && block.timestamp - s.updatedAt > maxAge) return false;
        try identity.getAgentWallet(agentId) returns (address wallet) {
            return wallet == payee;
        } catch {
            return false; // nonexistent agent
        }
    }

    function _normalise(int128 value, uint8 decimals) internal pure returns (uint8) {
        if (value <= 0) return 0;
        uint256 whole = uint256(uint128(value)) / (10 ** uint256(decimals));
        return whole >= 100 ? 100 : uint8(whole);
    }
}
