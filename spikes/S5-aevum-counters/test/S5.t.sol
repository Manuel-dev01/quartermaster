// SPDX-License-Identifier: MIT
pragma solidity 0.8.23;

import { Test } from "forge-std/Test.sol";
import { console2 } from "forge-std/console2.sol";
import { KeccakLoop, WotsPlus, WotsVerifier } from "../src/CounterProbes.sol";

/// Local (no fork) correctness and gas for the S5 probes. Real-chain acceptance is the script's job.
contract S5Test is Test {
    KeccakLoop internal loop;
    WotsVerifier internal wots;

    function setUp() public {
        loop = new KeccakLoop();
        wots = new WotsVerifier();
    }

    function test_S5_keccakLoopGas() public {
        uint256[4] memory ns = [uint256(100), 1000, 2500, 5000];
        for (uint256 i; i < ns.length; ++i) {
            uint256 g = gasleft();
            loop.run(ns[i]);
            console2.log("keccak loop n / gas:", ns[i], g - gasleft());
        }
    }

    function test_S5_wotsRoundTrip() public {
        bytes32 skSeed = keccak256("spike-sk");
        bytes32 seed = keccak256("spike-pub-seed");
        bytes32 pkHash = WotsPlus.publicKeyHash(skSeed, seed);
        bytes32 m = keccak256("root grant: Growth agent, 50 tUSD8/week");
        bytes32[67] memory sig = WotsPlus.sign(skSeed, seed, m);

        uint256 g = gasleft();
        bool ok = wots.verifyAndSeal(pkHash, seed, m, sig);
        console2.log("WOTS+ verifyAndSeal gas:", g - gasleft());
        assertTrue(ok);

        // A different message with the same signature fails.
        assertFalse(wots.verifyAndSeal(pkHash, seed, keccak256("pay 0xBAD"), sig));
        // A tampered chain element fails.
        sig[10] = bytes32(uint256(sig[10]) ^ 1);
        assertFalse(wots.verifyAndSeal(pkHash, seed, m, sig));
    }

    /// Worst-case message for verification: every digit 0 → 15 steps per message chain.
    function test_S5_wotsWorstCaseGas() public {
        bytes32 skSeed = keccak256("spike-sk");
        bytes32 seed = keccak256("spike-pub-seed");
        bytes32 pkHash = WotsPlus.publicKeyHash(skSeed, seed);
        bytes32 m = bytes32(0); // digits all 0, checksum 960 = 0x3c0 → digits 3,12,0
        bytes32[67] memory sig = WotsPlus.sign(skSeed, seed, m);
        uint256 g = gasleft();
        assertTrue(wots.verifyAndSeal(pkHash, seed, m, sig));
        console2.log("WOTS+ worst-case verify gas (~1,000 keccaks):", g - gasleft());
    }

    function testFuzz_S5_wotsDigitsChecksum(bytes32 m) public pure {
        uint8[67] memory d = WotsPlus.digits(m);
        uint256 csum;
        for (uint256 i; i < 64; ++i) {
            assertLe(d[i], 15);
            csum += 15 - d[i];
        }
        assertEq(csum, (uint256(d[64]) << 8) | (uint256(d[65]) << 4) | uint256(d[66]));
    }
}
