// SPDX-License-Identifier: MIT
pragma solidity 0.8.23;

/// @notice Burns `n` chained keccak256 hashes in one transaction, so we can see whether Aevum's zkEVM
///         counters (keccak rows in particular) accept it. State-changing so it must be sequenced.
contract KeccakLoop {
    bytes32 public last;
    event Ran(uint256 n, bytes32 result, uint256 gasUsed);

    function run(uint256 n) external returns (bytes32 x) {
        uint256 g = gasleft();
        x = last;
        for (uint256 i; i < n; ++i) {
            x = keccak256(abi.encodePacked(x));
        }
        last = x;
        emit Ran(n, x, g - gasleft());
    }
}

/// @notice One-time WOTS+-style signature over a 32-byte message, verified with keccak256 only.
/// @dev Parameters: n = 32 bytes, w = 16, len1 = 64, len2 = 3, len = 67 chains. The chain step is a
///      tweakable hash F(seed, chain, step, x) = keccak256(seed ‖ uint16 chain ‖ uint8 step ‖ x), as in
///      SPHINCS+/XMSS's WOTS+ (domain-separated per chain position). Verification costs
///      Σ(15 − dᵢ) + 1 keccaks: 0…1006 depending on the message, about 500 on average.
///      Spike only: no key-reuse protection and no Merkle tree (that's XMSS, a later step).
library WotsPlus {
    uint256 internal constant LEN1 = 64;
    uint256 internal constant LEN = 67;
    uint256 internal constant W_MINUS_1 = 15;

    function digits(bytes32 m) internal pure returns (uint8[67] memory d) {
        uint256 csum;
        for (uint256 i; i < LEN1; ++i) {
            uint8 nib = uint8(uint256(m) >> (252 - 4 * i)) & 0x0f;
            d[i] = nib;
            csum += W_MINUS_1 - nib;
        }
        // csum ≤ 64 × 15 = 960 < 4096: three base-16 digits
        d[64] = uint8(csum >> 8) & 0x0f;
        d[65] = uint8(csum >> 4) & 0x0f;
        d[66] = uint8(csum) & 0x0f;
    }

    function chain(bytes32 seed, uint256 idx, bytes32 x, uint256 start, uint256 steps) internal pure returns (bytes32) {
        for (uint256 j = start; j < start + steps; ++j) {
            x = keccak256(abi.encodePacked(seed, uint16(idx), uint8(j), x));
        }
        return x;
    }

    /// @return the public-key hash that `sig` implies for message `m`.
    function recoverPkHash(bytes32 seed, bytes32 m, bytes32[67] memory sig) internal pure returns (bytes32) {
        uint8[67] memory d = digits(m);
        bytes32[67] memory pk;
        for (uint256 i; i < LEN; ++i) {
            pk[i] = chain(seed, i, sig[i], d[i], W_MINUS_1 - d[i]);
        }
        return keccak256(abi.encodePacked(pk));
    }

    // ---- off-chain helpers (used by tests and the S5 script to make a valid vector)

    function secret(bytes32 skSeed, uint256 i) internal pure returns (bytes32) {
        return keccak256(abi.encodePacked(skSeed, uint16(i)));
    }

    function publicKeyHash(bytes32 skSeed, bytes32 seed) internal pure returns (bytes32) {
        bytes32[67] memory pk;
        for (uint256 i; i < LEN; ++i) {
            pk[i] = chain(seed, i, secret(skSeed, i), 0, W_MINUS_1);
        }
        return keccak256(abi.encodePacked(pk));
    }

    function sign(bytes32 skSeed, bytes32 seed, bytes32 m) internal pure returns (bytes32[67] memory sig) {
        uint8[67] memory d = digits(m);
        for (uint256 i; i < LEN; ++i) {
            sig[i] = chain(seed, i, secret(skSeed, i), 0, d[i]);
        }
    }
}

contract WotsVerifier {
    event Verified(bytes32 indexed pkHash, bytes32 message, bool ok, uint256 gasUsed);

    mapping(bytes32 => bool) public isSealed;

    /// State-changing on purpose: it has to go through the sequencer to exercise the counters.
    function verifyAndSeal(bytes32 pkHash, bytes32 seed, bytes32 message, bytes32[67] calldata sig)
        external
        returns (bool ok)
    {
        uint256 g = gasleft();
        ok = WotsPlus.recoverPkHash(seed, message, sig) == pkHash;
        if (ok) isSealed[keccak256(abi.encode(pkHash, message))] = true;
        emit Verified(pkHash, message, ok, g - gasleft());
    }
}
