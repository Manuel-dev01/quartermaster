import { describe, expect, it } from "vitest";
import { concat, encodeAbiParameters, getAddress, keccak256, recoverAddress, recoverTypedDataAddress, toHex, type Address, type Hex } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import {
  ROOT_AUTHORITY,
  TUSD8,
  caveatArgs,
  caveats,
  decodePermissionContext,
  delegationDigest,
  delegationHash,
  encodePermissionContext,
  kernelV31WrappedHash,
  payeeLeaf,
  payeeMerkleTree,
  paymentKey,
  randomNonce,
  signAsKernelV31,
  signDelegationEoa,
  transferExecution,
  transferWithAuthorizationDigest,
  transferWithAuthorizationTypedData,
  withCaveatArgs,
  type Delegation,
} from "../../src";

// anvil's public test keys: never use them on a real network
const K1 = keccak256(toHex("quartermaster-test:alice"));
const K2 = keccak256(toHex("quartermaster-test:bob"));
const alice = privateKeyToAccount(K1);
const bob = privateKeyToAccount(K2);
const DM: Address = "0xD2cB139905fbe06fc8770905D8ba3d77D9e98008";
const E: Address = "0x8281C487392089f8f750E1fee6cEf09DafBDE4F7";

describe("eip3009", () => {
  it("signs TransferWithAuthorization that recovers to the payer", async () => {
    const msg = { from: alice.address, to: bob.address, value: 10_000n, validAfter: 0n, validBefore: 2_000_000_000n, nonce: randomNonce() };
    const td = transferWithAuthorizationTypedData(TUSD8, 440050, msg);
    expect(td.domain).toEqual({ name: "tUSD8", version: "2", chainId: 440050, verifyingContract: TUSD8.address });
    const sig = await alice.signTypedData(td);
    expect(await recoverTypedDataAddress({ ...td, signature: sig })).toBe(alice.address);
    // the digest differs per chain id, so fork signatures never work on the testnet
    expect(transferWithAuthorizationDigest(TUSD8, 440050, msg)).not.toBe(transferWithAuthorizationDigest(TUSD8, 44005, msg));
  });

  it("random nonces are 32 bytes and distinct", () => {
    const a = randomNonce();
    expect(a).toMatch(/^0x[0-9a-f]{64}$/);
    expect(a).not.toBe(randomNonce());
  });
});

describe("Kernel v3.1 ERC-1271 wrapping", () => {
  it("uses the wrapper type hash from G1.s.sol", () => {
    expect(keccak256(toHex("Kernel(bytes32 hash)"))).toBe("0x1547321c374afde8a591d972a084b071c594c275e36724931ff96c25f2999c83");
  });

  it("prefixes 0x00 and signs the wrapped hash", async () => {
    const kernel: Address = "0xC19314F353a846E5E3332c69B596CC7731295A68";
    const h = keccak256(toHex("digest"));
    const sig = await signAsKernelV31(alice, kernel, 44005, h);
    expect(sig.slice(0, 4)).toBe("0x00");
    expect(sig.length).toBe(2 + 66 * 2);
    const raw = `0x${sig.slice(4)}` as Hex;
    expect(await recoverAddress({ hash: kernelV31WrappedHash(h, kernel, 44005), signature: raw })).toBe(alice.address);
  });
});

function sample(): Delegation[] {
  const root: Delegation = {
    delegate: alice.address,
    delegator: "0xC19314F353a846E5E3332c69B596CC7731295A68",
    authority: ROOT_AUTHORITY,
    caveats: [caveats.erc20TransferAmount(E, TUSD8.address, 150_000n), caveats.circuitBreaker(E, "0xC19314F353a846E5E3332c69B596CC7731295A68")],
    salt: 1n,
    signature: "0x1234",
  };
  const leaf: Delegation = {
    delegate: bob.address,
    delegator: alice.address,
    authority: delegationHash(root),
    caveats: [caveats.limitedCalls(E, 1n), caveats.purposeTag(E, keccak256(toHex("inv-1")))],
    salt: 7n,
    signature: "0x",
  };
  return [leaf, root];
}

describe("delegations", () => {
  it("permission context round-trips abi.encode(Delegation[])", () => {
    const chain = sample();
    const ctx = encodePermissionContext(chain);
    expect(decodePermissionContext(ctx)).toEqual(chain.map((d) => ({ ...d, delegate: getAddress(d.delegate), delegator: getAddress(d.delegator) })));
  });

  it("hash ignores args and signature (redeemer args never break a signature)", () => {
    const [leaf] = sample();
    const h = delegationHash(leaf!);
    const withArgs = withCaveatArgs([leaf!], { [E]: caveatArgs.purposeTag(keccak256(toHex("x"))) })[0]!;
    expect(withArgs.caveats[0]!.args).not.toBe("0x");
    expect(delegationHash({ ...withArgs, signature: "0xdead" })).toBe(h);
    expect(delegationHash({ ...leaf!, salt: 8n })).not.toBe(h);
  });

  it("hash matches the typed-data struct hash the delegator signs", async () => {
    const [leaf] = sample();
    const signed = await signDelegationEoa(alice, leaf!, 440050, DM);
    const digest = delegationDigest(leaf!, 440050, DM);
    expect(await recoverAddress({ hash: digest, signature: signed.signature })).toBe(alice.address);
    // EIP-712 digest = keccak(0x1901 ‖ domainSeparator ‖ structHash), structHash = delegationHash
    const domainSep = keccak256(
      encodeAbiParameters(
        [{ type: "bytes32" }, { type: "bytes32" }, { type: "bytes32" }, { type: "uint256" }, { type: "address" }],
        [
          keccak256(toHex("EIP712Domain(string name,string version,uint256 chainId,address verifyingContract)")),
          keccak256(toHex("DelegationManager")),
          keccak256(toHex("1")),
          440050n,
          DM,
        ],
      ),
    );
    expect(keccak256(concat(["0x1901", domainSep, delegationHash(leaf!)]))).toBe(digest);
  });

  it("refuses to sign as someone else", async () => {
    const [leaf] = sample();
    await expect(signDelegationEoa(bob, leaf!, 440050, DM)).rejects.toThrow(/not this delegation's delegator/);
  });

  it("caveat terms have the lengths the enforcers require", () => {
    expect((caveats.erc20TransferAmount(E, TUSD8.address, 1n).terms.length - 2) / 2).toBe(52);
    expect((caveats.circuitBreaker(E, alice.address).terms.length - 2) / 2).toBe(20);
    expect((caveats.verifiedPayeeMerkle(E, keccak256("0x01")).terms.length - 2) / 2).toBe(192);
    expect((caveats.timestamp(E, 0n, 10n).terms.length - 2) / 2).toBe(32);
    expect((caveats.limitedCalls(E, 1n).terms.length - 2) / 2).toBe(32);
    expect((caveats.redeemer(E, [alice.address, bob.address]).terms.length - 2) / 2).toBe(40);
  });

  it("transferExecution is target ‖ value ‖ transfer(payTo, amount)", () => {
    const x = transferExecution(TUSD8.address, bob.address, 5n);
    expect(x.slice(0, 42).toLowerCase()).toBe(TUSD8.address.toLowerCase());
    expect(x.slice(42 + 64, 42 + 64 + 8)).toBe("a9059cbb");
    expect((x.length - 2) / 2).toBe(20 + 32 + 68);
  });

  it("paymentKey matches the leaf hash and the EIP-3009 (payer, nonce)", () => {
    const chain = sample();
    const accepted = { scheme: "exact", network: "eip155:440050", amount: "1", asset: TUSD8.address, payTo: bob.address, maxTimeoutSeconds: 60 };
    const k = paymentKey({
      x402Version: 2,
      accepted: { ...accepted, extra: { assetTransferMethod: "erc7710" } },
      payload: { delegationManager: DM, permissionContext: encodePermissionContext(chain), delegator: chain[1]!.delegator },
    });
    expect(k).toBe(`erc7710:${delegationHash(chain[0]!).toLowerCase()}`);
    const nonce = randomNonce();
    const k2 = paymentKey({
      x402Version: 2,
      accepted,
      payload: { signature: "0x00", authorization: { from: alice.address, to: bob.address, value: "1", validAfter: "0", validBefore: "9", nonce } },
    });
    expect(k2).toBe(`eip3009:${alice.address.toLowerCase()}:${nonce}`);
  });
});

/** OpenZeppelin MerkleProof.verify (commutative keccak). */
function ozVerify(proof: Hex[], root: Hex, leaf: Hex): boolean {
  let h = leaf;
  for (const p of proof) h = BigInt(h) < BigInt(p) ? keccak256(concat([h, p])) : keccak256(concat([p, h]));
  return h === root;
}

describe("payee Merkle tree", () => {
  const payees = Array.from({ length: 5 }, (_, i) => privateKeyToAccount(keccak256(toHex(`payee-${i}`))).address);

  it("every member verifies; outsiders don't", () => {
    const t = payeeMerkleTree(payees);
    for (const p of payees) expect(ozVerify(t.proof(p), t.root, payeeLeaf(p))).toBe(true);
    expect(() => t.proof(alice.address)).toThrow(/not in the payee allowlist/);
    expect(ozVerify(t.proof(payees[0]!), t.root, payeeLeaf(alice.address))).toBe(false);
  });

  it("two-payee root equals G1.s.sol's _merkleRoot", () => {
    const [x, y] = [payeeLeaf(payees[0]!), payeeLeaf(payees[1]!)];
    const expected = BigInt(x) < BigInt(y) ? keccak256(concat([x, y])) : keccak256(concat([y, x]));
    expect(payeeMerkleTree(payees.slice(0, 2)).root).toBe(expected);
  });
});
