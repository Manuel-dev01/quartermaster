import { type Address, type Hex, encodeAbiParameters, encodeEventTopics, getAddress, pad } from "viem";
import { describe, expect, it } from "vitest";
import { tokenAbi } from "../src/abi.ts";
import { MAX_LOG_RANGE, TUSD8 } from "../src/chains.ts";
import { decodeReceipts } from "../src/decode.ts";
import { ROOT_AUTHORITY, decodeTerms, delegationHash } from "../src/delegation.ts";
import type { RawLog, RawReceipt } from "../src/types.ts";
import { FUND, PAY1, PAY2, RESEARCH_LINK, REVOKE, ROOT_HASH, TRANSLATOR_LINK, TREASURY, TRIP, ctx } from "./fixtures.ts";

const MARKETDATA = getAddress("0xfd0f2b2d6f0396ac8d2551bca376c211f19d4c29");
const RELAYER = getAddress("0x1dd58fb4531b58dc4c84b7beb2f4f693eebf5acd");

describe("chain constants", () => {
  it("match the starter kit's @aevum-kit/aevum", async () => {
    const kitName = "@aevum-kit/aevum"; // non-literal so tsc doesn't type-check the kit's sources under our settings
    const kit = (await import(kitName)) as { MAX_LOG_RANGE: bigint; aevumTestnet: { id: number; rpcUrls: { default: { http: string[] } } }; AEVUM_FORK_CHAIN_ID: number };
    expect(kit.MAX_LOG_RANGE).toBe(MAX_LOG_RANGE);
    expect(kit.aevumTestnet.id).toBe(44005);
    expect(kit.aevumTestnet.rpcUrls.default.http[0]).toBe("https://rpc-test.qday.info");
    expect(kit.AEVUM_FORK_CHAIN_ID).toBe(440050);
  });
});

describe("delegation hashing (EncoderLib mirror)", () => {
  it("reproduces the on-chain hashes of the G1 chain", () => {
    const d = decodeReceipts([PAY1], ctx());
    const p = d.payments[0]!;
    // root and the Research link are recorded in docs/evidence/g1-44005-a.json; the leaf hash is in IncreasedSpentMap.
    expect(p.chain).toHaveLength(3);
    expect(p.chain[1]).toBe(RESEARCH_LINK);
    expect(p.chain[2]).toBe(ROOT_HASH);
    const spentHashes = d.spends.filter((s) => s.kind === "lifetime").map((s) => s.delegationHash);
    expect(spentHashes).toEqual(p.chain); // enforcer hooks run leaf → root
    const root = d.links.find((l) => l.hash === ROOT_HASH)!;
    expect(root.authority).toBe(ROOT_AUTHORITY);
    expect(delegationHash({ ...root, salt: BigInt(root.salt), caveats: root.caveats.map((c) => ({ ...c, args: "0x" })) })).toBe(ROOT_HASH);
  });

  it("decodes caveat terms for our enforcers", () => {
    expect(decodeTerms("ERC20TransferAmountEnforcer", `${TUSD8.toLowerCase()}${(20000n).toString(16).padStart(64, "0")}` as Hex)).toEqual({ token: TUSD8, maxAmount: "20000" });
    expect(decodeTerms("TimestampEnforcer", `0x${"0".repeat(31)}1${"0".repeat(24)}6aff615c` as Hex)).toEqual({ validAfter: 1, validUntil: 0x6aff615c });
    expect(decodeTerms("LimitedCallsEnforcer", pad("0x1"))).toEqual({ limit: 1 });
    expect(decodeTerms("AllowedMethodsEnforcer", "0xa9059cbb")).toEqual({ selectors: ["0xa9059cbb"] });
    expect(decodeTerms("PurposeTagEnforcer", "0x")).toEqual({ purpose: "any" });
    expect(decodeTerms("ERC20TransferAmountEnforcer", "0x1234").error).toMatch(/52 bytes/);
  });
});

describe("decodeReceipts on real G1 receipts", () => {
  it("PAY1: a 3-link erc7710 payment with full lineage", () => {
    const d = decodeReceipts([PAY1], ctx());
    expect(d.payments).toHaveLength(1);
    const p = d.payments[0]!;
    expect(p).toMatchObject({
      kind: "erc7710",
      txHash: PAY1.transactionHash,
      logIndex: 4,
      blockNumber: 3606416,
      rootDelegator: TREASURY,
      leafDelegator: getAddress("0x3ab772fb4c81a80db24631155d06372b6e5facaf"),
      leafDelegate: RELAYER,
      redeemer: RELAYER,
      txFrom: RELAYER,
      payee: MARKETDATA,
      amount: "10000",
      asset: TUSD8,
      nonce: null,
    });
    expect(p.purpose).toMatch(/^0x045bb39a/);
    expect(d.realms).toEqual([TREASURY]);
    expect(d.spends.map((s) => s.kind)).toEqual(["lifetime", "calls", "lifetime", "lifetime"]);
    expect(d.transfers).toHaveLength(1);
    expect(d.links).toHaveLength(3);
    expect(d.events.map((e) => e.name)).toEqual([
      "IncreasedSpentMap", "IncreasedCount", "IncreasedSpentMap", "IncreasedSpentMap", "Transfer", "PurposeTagged",
      "RedeemedDelegation", "RedeemedDelegation", "RedeemedDelegation",
    ]);
    // signatures are dropped from stored event args
    expect(JSON.stringify(d.events.at(-1)!.args)).not.toContain("signature\":\"0x");
  });

  it("PAY2: the Translator branch pays WebResearch through the same root", () => {
    const p = decodeReceipts([PAY2], ctx()).payments[0]!;
    expect(p.amount).toBe("5000");
    expect(p.chain[1]).toBe(TRANSLATOR_LINK);
    expect(p.chain[2]).toBe(ROOT_HASH);
  });

  it("breaker trip and root revocation (via a CFO UserOp)", () => {
    const d = decodeReceipts([TRIP, REVOKE], ctx());
    expect(d.breaker).toHaveLength(1);
    expect(d.breaker[0]).toMatchObject({ kind: "DelegationTripped", realm: TREASURY, delegationHash: RESEARCH_LINK });
    expect(d.breaker[0]!.reason).toBe("watchtower: Research agent tried an unverified payee");
    expect(d.revocations).toEqual([expect.objectContaining({ kind: "disabled", delegationHash: ROOT_HASH, delegator: TREASURY })]);
    expect(d.userops).toHaveLength(1);
    expect(d.userops[0]).toMatchObject({ sender: TREASURY, success: true });
    expect(d.payments).toHaveLength(0);
  });

  it("keeps token transfers and UserOps only for watched addresses", () => {
    expect(decodeReceipts([FUND], ctx()).transfers).toHaveLength(1);
    expect(decodeReceipts([FUND], ctx([])).transfers).toHaveLength(0);
    expect(decodeReceipts([REVOKE], ctx([])).userops).toHaveLength(0);
    // ...but our own contracts' events are always kept
    expect(decodeReceipts([REVOKE], ctx([])).revocations).toHaveLength(1);
  });

  it("ignores enforcer events raised through another DelegationManager", () => {
    const forged: RawReceipt = {
      ...PAY1,
      logs: PAY1.logs
        .filter((l) => l.logIndex <= 5)
        .map((l) => (l.logIndex === 4 ? l : { ...l, topics: [l.topics[0]!, pad("0x000000000000000000000000000000000000dead"), ...l.topics.slice(2)] })),
    };
    const d = decodeReceipts([forged], ctx());
    expect(d.spends).toHaveLength(0);
    expect(d.payments).toHaveLength(0); // no RedeemedDelegation from our manager → no erc7710 payment
  });

  it("assigns transfers to chains in batch order when one tx redeems two chains", () => {
    // Synthesise a 2-entry batch: execution logs of PAY1 then PAY2, then all RedeemedDelegation events in batch order.
    const exec = (r: RawReceipt) => r.logs.filter((l) => l.logIndex <= 5);
    const reds = (r: RawReceipt) => r.logs.filter((l) => l.logIndex > 5);
    const logs: RawLog[] = [...exec(PAY1), ...exec(PAY2), ...reds(PAY1), ...reds(PAY2)].map((l, i) => ({ ...l, logIndex: i, transactionHash: PAY1.transactionHash, blockNumber: PAY1.blockNumber, blockHash: PAY1.blockHash }));
    const d = decodeReceipts([{ ...PAY1, logs }], ctx());
    expect(d.payments.map((p) => [p.amount, p.chain[1]])).toEqual([["10000", RESEARCH_LINK], ["5000", TRANSLATOR_LINK]]);
    expect(d.payments.map((p) => p.purpose?.slice(0, 10))).toEqual(["0x045bb39a", "0x33293bf0"]);
  });

  it("decodes an EIP-3009 (x402 exact/eip3009) payment with its nonce", () => {
    const payer: Address = TREASURY;
    const nonce = pad("0xabc", { size: 32 });
    const mk = (logIndex: number, topics: Hex[], data: Hex): RawLog => ({ address: TUSD8, topics, data, blockNumber: 10n, blockHash: pad("0x10"), transactionHash: pad("0x77"), transactionIndex: 0, logIndex });
    const auth = mk(0, encodeEventTopics({ abi: tokenAbi, eventName: "AuthorizationUsed", args: { authorizer: payer, nonce } }) as Hex[], "0x");
    const xfer = mk(1, encodeEventTopics({ abi: tokenAbi, eventName: "Transfer", args: { from: payer, to: MARKETDATA } }) as Hex[], encodeAbiParameters([{ type: "uint256" }], [2500n]));
    const r: RawReceipt = { transactionHash: pad("0x77"), transactionIndex: 0, blockNumber: 10n, blockHash: pad("0x10"), from: RELAYER, to: TUSD8, status: "success", gasUsed: 1n, logs: [auth, xfer] };
    const d = decodeReceipts([r], ctx());
    expect(d.payments).toEqual([expect.objectContaining({ kind: "eip3009", rootDelegator: payer, payee: MARKETDATA, amount: "2500", nonce, chain: [], redeemer: RELAYER })]);
    expect(d.authorizations).toHaveLength(1);
    expect(decodeReceipts([r], ctx([])).payments).toHaveLength(0); // neither side watched
  });

  it("skips reverted receipts", () => {
    expect(decodeReceipts([{ ...PAY1, status: "reverted" }], ctx()).payments).toHaveLength(0);
  });
});
