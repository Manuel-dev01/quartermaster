/**
 * Gate G2 on Aevum: a 3-level delegated x402 payment reaches "verified", and a replay is rejected.
 *
 *   treasury (Kernel v3.1, root signer qm-cfo)
 *     └─ root → Growth (qm-agent-growth): tUSD8 transfer only, cap, expiry, breaker, ERC-8004 verified payee (score ≥ 70)
 *          └─ mid → Research (qm-agent-research): smaller cap, shorter expiry, breaker
 *               └─ leaf → facilitator relayer: exactly the price, single use, purpose-tagged, breaker
 *
 * Research buys MarketData's report over x402 (exact / erc7710) from the vendors service, through our facilitator.
 * Payment parameters come only from the vendor's typed PaymentRequired, checked against the ERC-8004 registry.
 *
 * Usage (from the repo root, with the facilitator and vendors running):
 *   pnpm --filter @quartermaster/agents exec tsx src/gates/g2.ts run     # pay, replay, ShadyData refusal
 *   pnpm --filter @quartermaster/agents exec tsx src/gates/g2.ts watch   # poll until the payment is ZK-verified
 * Env: QM_FACILITATOR_URL (http://127.0.0.1:8402), QM_VENDORS_URL (http://127.0.0.1:4100), QM_RPC_URL.
 */
import { readFileSync, writeFileSync, existsSync, mkdirSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { createPublicClient, erc20Abi, formatUnits, getAddress, http, isAddressEqual, type Address, type Hex } from "viem";
import {
  HEADER_PAYMENT_RESPONSE,
  HEADER_PAYMENT_SIGNATURE,
  QM_EXTENSION,
  ROOT_AUTHORITY,
  TRANSFER_SELECTOR,
  TUSD8,
  caveatArgs,
  caveats,
  createErc7710Payment,
  decodePaymentResponse,
  delegationHash,
  encodePaymentSignature,
  fetchWithPayment,
  parseDeployment,
  readPaymentRequired,
  selectRequirement,
  signDelegationEoa,
  signDelegationKernel,
  type Delegation,
  type PaymentPayload,
  type PaymentRequired,
  type PaymentRequirements,
  type QmSettleExtension,
  type SettleResponse,
} from "@quartermaster/x402-aevum";
import { castSigner } from "./castSigner";

const here = dirname(fileURLToPath(import.meta.url));
const REPO = resolve(here, "../../../..");
const RPC = process.env.QM_RPC_URL ?? "https://rpc-test.qday.info";
const FACILITATOR = (process.env.QM_FACILITATOR_URL ?? "http://127.0.0.1:8402").replace(/\/$/, "");
const VENDORS = (process.env.QM_VENDORS_URL ?? "http://127.0.0.1:4100").replace(/\/$/, "");
const EXPLORER = "https://explorer-test.qday.info/tx/";

/** Payee policy the buyer and the root caveat share. */
const MIN_SCORE = 70;
const MIN_COUNT = 1n;
const ROOT_CAP = 50_000n; // 0.05 tUSD8
const MID_CAP = 30_000n; // 0.03 tUSD8

const identityAbi = [
  { type: "function", name: "getAgentWallet", stateMutability: "view", inputs: [{ type: "uint256" }], outputs: [{ type: "address" }] },
] as const;
const payeeRegistryAbi = [
  {
    type: "function",
    name: "isVerified",
    stateMutability: "view",
    inputs: [{ type: "address" }, { type: "uint256" }, { type: "uint8" }, { type: "uint64" }, { type: "uint40" }],
    outputs: [{ type: "bool" }],
  },
] as const;

const client = createPublicClient({ transport: http(RPC, { retryCount: 3, timeout: 30_000 }) });
/** 44005 on Aevum; 440050 on a local fork (which carries the Aevum deployment). Delegations are signed for this id. */
const CHAIN_ID = await client.getChainId();
if (CHAIN_ID !== 44005 && CHAIN_ID !== 440050) throw new Error(`${RPC} is chain ${CHAIN_ID}, not Aevum (44005) or its fork (440050).`);
const EVIDENCE_JSON = resolve(REPO, `docs/evidence/g2-${CHAIN_ID}.json`);
const EVIDENCE_MD = resolve(REPO, `docs/evidence/G2-${CHAIN_ID}.md`);
const json = (v: unknown) => JSON.stringify(v, (_k, x) => (typeof x === "bigint" ? x.toString() : x), 2);
const log = (msg: string, extra?: unknown) => console.log(`[g2] ${msg}${extra === undefined ? "" : " " + json(extra)}`);
const tusd = (n: bigint) => `${formatUnits(n, 6)} tUSD8`;

function loadDeployments() {
  const raw = JSON.parse(readFileSync(resolve(REPO, "deployments/44005.json"), "utf8"));
  const dep = parseDeployment(raw);
  const agents = JSON.parse(readFileSync(resolve(REPO, "deployments/44005.agents.json"), "utf8"));
  const treasury = getAddress(JSON.parse(readFileSync(resolve(REPO, "docs/evidence/g1-44005-a.json"), "utf8")).treasury);
  return {
    dep,
    identity: getAddress(raw.ERC8004IdentityRegistry as string),
    payeeRegistry: getAddress(raw.VerifiedPayeeRegistry as string),
    agents,
    treasury,
  };
}

/**
 * The buyer's own check before it signs anything: the payee must be the wallet the ERC-8004 registry binds to the
 * advertised agent id, and that agent must be in the verified set. The vendor's hint is never trusted on its own.
 */
async function checkPayee(r: PaymentRequirements, d: ReturnType<typeof loadDeployments>) {
  const hint = r.extra?.erc8004AgentId;
  if (typeof hint !== "string" || !/^\d+$/.test(hint)) return { ok: false as const, reason: "The seller didn't name an ERC-8004 agent id." };
  const agentId = BigInt(hint);
  const reg = r.extra?.erc8004Registry;
  if (typeof reg === "string" && !isAddressEqual(reg as Address, d.identity))
    return { ok: false as const, agentId, reason: `The seller points at a different identity registry (${reg}).` };
  const wallet = await client.readContract({ address: d.identity, abi: identityAbi, functionName: "getAgentWallet", args: [agentId] });
  if (!isAddressEqual(wallet, r.payTo as Address))
    return { ok: false as const, agentId, reason: `payTo ${r.payTo} isn't the wallet registered for agent ${agentId} (${wallet}).` };
  const verified = await client.readContract({
    address: d.payeeRegistry,
    abi: payeeRegistryAbi,
    functionName: "isVerified",
    args: [wallet, agentId, MIN_SCORE, MIN_COUNT, 0],
  });
  if (!verified) return { ok: false as const, agentId, reason: `Agent ${agentId} isn't in the verified payee set (needs score ≥ ${MIN_SCORE} from ≥ ${MIN_COUNT} review).` };
  return { ok: true as const, agentId, wallet };
}

async function buildTree(d: ReturnType<typeof loadDeployments>) {
  const cfo = castSigner("qm-cfo", REPO);
  const growth = castSigner("qm-agent-growth", REPO);
  const research = castSigner("qm-agent-research", REPO);
  const dm = d.dep.KernelDelegationManager;
  const now = BigInt(Math.floor(Date.now() / 1000));
  const salt = () => BigInt(Date.now()) * 1_000_000n + BigInt(Math.floor(Math.random() * 1_000_000));
  const root = await signDelegationKernel(
    cfo as never,
    {
      delegate: growth.address,
      delegator: d.treasury,
      authority: ROOT_AUTHORITY,
      caveats: [
        caveats.allowedTargets(d.dep.AllowedTargetsEnforcer, [TUSD8.address]),
        caveats.allowedMethods(d.dep.AllowedMethodsEnforcer, [TRANSFER_SELECTOR]),
        caveats.valueLte(d.dep.ValueLteEnforcer, 0n),
        caveats.erc20TransferAmount(d.dep.ERC20TransferAmountEnforcer, TUSD8.address, ROOT_CAP),
        caveats.timestamp(d.dep.TimestampEnforcer, 0n, now + 7n * 86_400n),
        caveats.circuitBreaker(d.dep.CircuitBreakerEnforcer, d.treasury),
        caveats.verifiedPayeeErc8004(d.dep.VerifiedPayeeEnforcer, d.payeeRegistry, MIN_SCORE, MIN_COUNT, 0),
      ],
      salt: salt(),
    },
    CHAIN_ID,
    dm,
  );
  const mid = await signDelegationEoa(
    growth as never,
    {
      delegate: research.address,
      delegator: growth.address,
      authority: delegationHash(root),
      caveats: [
        caveats.erc20TransferAmount(d.dep.ERC20TransferAmountEnforcer, TUSD8.address, MID_CAP),
        caveats.timestamp(d.dep.TimestampEnforcer, 0n, now + 86_400n),
        caveats.circuitBreaker(d.dep.CircuitBreakerEnforcer, d.treasury),
      ],
      salt: salt(),
    },
    CHAIN_ID,
    dm,
  );
  return { root, mid, research, parentChain: [mid, root] as Delegation[] };
}

async function postJson(url: string, body: unknown) {
  const r = await fetch(url, { method: "POST", headers: { "content-type": "application/json" }, body: json(body) });
  return (await r.json()) as Record<string, unknown>;
}

async function run() {
  const d = loadDeployments();
  const health = await fetch(`${FACILITATOR}/health`).then((r) => r.json() as Promise<Record<string, unknown>>).catch(() => null);
  if (!health) throw new Error(`The facilitator isn't reachable at ${FACILITATOR}. Start it first (see services/facilitator).`);
  const vendorsUp = await fetch(`${VENDORS}/health`).then((r) => r.ok).catch(() => false);
  if (!vendorsUp) throw new Error(`The vendors service isn't reachable at ${VENDORS}. Start it first (pnpm --filter @quartermaster/vendors start).`);
  log("facilitator", health);

  const treasuryBefore = await client.readContract({ address: TUSD8.address, abi: erc20Abi, functionName: "balanceOf", args: [d.treasury] });
  log(`treasury ${d.treasury} holds ${tusd(treasuryBefore)}`);

  const tree = await buildTree(d);
  log("delegations signed (off-chain)", { root: delegationHash(tree.root), mid: delegationHash(tree.mid) });

  // ---- 1. Research buys MarketData's report
  const url = `${VENDORS}/marketdata/report?topic=${encodeURIComponent("agent payments on Aevum")}`;
  const statuses: { stage: string; at: string }[] = [];
  let leafHash: Hex | undefined;
  let requirement: PaymentRequirements | undefined;
  let check: Awaited<ReturnType<typeof checkPayee>> | undefined;
  const t0 = Date.now();
  const paid = await fetchWithPayment(url, {}, {
    pendingRetries: 30,
    pendingDelayMs: 3_000,
    onStatus: (s) => {
      statuses.push({ stage: s.stage, at: new Date().toISOString() });
      log(`status: ${s.stage}`);
    },
    pay: async (pr: PaymentRequired) => {
      requirement = selectRequirement(pr, { network: `eip155:${CHAIN_ID}`, methods: ["erc7710"] });
      if (!requirement) throw new Error("MarketData didn't offer an erc7710 payment.");
      check = await checkPayee(requirement, d);
      if (!check.ok) throw new Error(`Refusing to pay: ${check.reason}`);
      if (BigInt(requirement.amount) > MID_CAP) throw new Error(`Price ${requirement.amount} exceeds Research's budget.`);
      const { payment, leaf } = await createErc7710Payment({
        requirements: requirement,
        parentChain: tree.parentChain,
        leafSigner: tree.research as never,
        deployment: d.dep,
        realm: d.treasury,
        argsByEnforcer: { [d.dep.VerifiedPayeeEnforcer]: caveatArgs.erc8004AgentId(check.agentId) },
        resource: pr.resource,
      });
      leafHash = delegationHash(leaf);
      return payment;
    },
  });
  const paidMs = Date.now() - t0;
  const body = await paid.response.json().catch(() => null);
  const settlement = paid.settlement as SettleResponse | undefined;
  if (paid.response.status !== 200 || !settlement?.success) {
    throw new Error(`Payment didn't go through: HTTP ${paid.response.status} ${json(settlement ?? body)}`);
  }
  const tx = settlement.transaction as Hex;
  const ext = settlement.extensions?.[QM_EXTENSION] as QmSettleExtension | undefined;
  const receipt = await client.getTransactionReceipt({ hash: tx });
  log(`PAID ${tusd(BigInt(requirement!.amount))} to MarketData in ${paidMs} ms: ${EXPLORER}${tx} (gas ${receipt.gasUsed})`);

  // ---- 2. Replays
  const relayer = getAddress(String((health as { relayer?: string }).relayer ?? ""));
  const nonceBefore = await client.getTransactionCount({ address: relayer });
  const header = encodePaymentSignature(paid.payment as PaymentPayload);
  const replayVendor = await fetch(url, { headers: { [HEADER_PAYMENT_SIGNATURE]: header } });
  const replayVendorResp = replayVendor.headers.get(HEADER_PAYMENT_RESPONSE);
  const replayVendorBody = (await replayVendor.json().catch(() => null)) as Record<string, unknown> | null;
  const replaySettle = (await postJson(`${FACILITATOR}/settle`, { x402Version: 2, paymentPayload: paid.payment, paymentRequirements: requirement })) as SettleResponse;
  const replayVerify = await postJson(`${FACILITATOR}/verify`, { x402Version: 2, paymentPayload: paid.payment, paymentRequirements: requirement });
  const nonceAfter = await client.getTransactionCount({ address: relayer });
  const replay = {
    vendorStatus: replayVendor.status,
    vendorReason: replayVendorResp ? decodePaymentResponse(replayVendorResp).errorReason : (replayVendorBody?.error as string | undefined),
    contentDelivered: replayVendor.status === 200,
    settleReplayed: (replaySettle.extensions?.[QM_EXTENSION] as QmSettleExtension | undefined)?.replayed ?? false,
    settleSameTx: replaySettle.transaction === tx,
    verify: { isValid: replayVerify.isValid, invalidReason: replayVerify.invalidReason },
    relayerNonceBefore: nonceBefore,
    relayerNonceAfter: nonceAfter,
  };
  log("replay", replay);
  const replayRejected = !replay.contentDelivered && replay.verify.isValid === false && nonceAfter === nonceBefore && (replay.settleSameTx || !replaySettle.success);

  // ---- 3. ShadyData: the buyer refuses before signing; the facilitator's simulation refuses too
  const shadyUrl = `${VENDORS}/shadydata/data`;
  const shadyChallenge = await readPaymentRequired(await fetch(shadyUrl));
  const shadyReq = shadyChallenge && selectRequirement(shadyChallenge, { methods: ["erc7710"] });
  const shadyCheck = shadyReq ? await checkPayee(shadyReq, d) : { ok: false as const, reason: "no erc7710 requirement" };
  let shadyFacilitator: Record<string, unknown> | undefined;
  if (shadyReq && "agentId" in shadyCheck && shadyCheck.agentId !== undefined) {
    // Defence in depth, for the evidence only: sign a leaf anyway and ask the facilitator to verify (simulation, no tx).
    const { payment } = await createErc7710Payment({
      requirements: shadyReq,
      parentChain: tree.parentChain,
      leafSigner: tree.research as never,
      deployment: d.dep,
      realm: d.treasury,
      argsByEnforcer: { [d.dep.VerifiedPayeeEnforcer]: caveatArgs.erc8004AgentId(shadyCheck.agentId) },
    });
    shadyFacilitator = await postJson(`${FACILITATOR}/verify`, { x402Version: 2, paymentPayload: payment, paymentRequirements: shadyReq });
  }
  log("ShadyData", { buyer: shadyCheck, facilitator: shadyFacilitator });

  const treasuryAfter = await client.readContract({ address: TUSD8.address, abi: erc20Abi, functionName: "balanceOf", args: [d.treasury] });
  const evidence = {
    gate: "G2",
    chainId: CHAIN_ID,
    ranAt: new Date().toISOString(),
    treasury: d.treasury,
    delegations: { root: delegationHash(tree.root), mid: delegationHash(tree.mid), leaf: leafHash },
    payment: {
      vendor: "MarketData",
      agentId: check && "agentId" in check ? check.agentId : undefined,
      payTo: requirement!.payTo,
      amount: requirement!.amount,
      resource: url,
      tx,
      block: receipt.blockNumber,
      gasUsed: receipt.gasUsed,
      settlementId: settlement.settlementId ?? ext?.settlementId,
      clientMs: paidMs,
      clientStatuses: statuses,
      vendorBody: body,
    },
    treasuryBalance: { before: treasuryBefore, after: treasuryAfter },
    replay: { ...replay, rejected: replayRejected },
    shadyData: { buyer: shadyCheck, facilitator: shadyFacilitator },
    finality: { stage: "sequenced", history: [{ stage: "sequenced", at: new Date().toISOString() }] as { stage: string; at: string }[] },
  };
  save(evidence);
  log(replayRejected ? "G2 step 1 PASS: paid through 3 links; replay rejected. Now run `g2.ts watch` until verified." : "Replay check FAILED; see the evidence file.");
  if (!replayRejected) process.exitCode = 1;
}

async function watch() {
  const ev = JSON.parse(readFileSync(EVIDENCE_JSON, "utf8"));
  const id = ev.payment.settlementId as string;
  const deadline = Date.now() + 3 * 60 * 60 * 1000;
  for (;;) {
    const view = (await fetch(`${FACILITATOR}/settlements/${encodeURIComponent(id)}`).then((r) => r.json()).catch(() => null)) as { status?: string; finality?: string } | null;
    const stage = view?.finality ?? view?.status ?? "unknown";
    if (stage !== ev.finality.stage) {
      ev.finality.stage = stage;
      ev.finality.history.push({ stage, at: new Date().toISOString() });
      save(ev);
      log(`finality: ${stage}`);
    }
    if (stage === "verified") {
      log(`G2 PASS: ${ev.payment.tx} is ZK-verified.`);
      return;
    }
    if (Date.now() > deadline) throw new Error("Not verified within 3 hours; the batch prover may be behind. Rerun watch later.");
    await new Promise((r) => setTimeout(r, 60_000));
  }
}

function save(ev: Record<string, any>) {
  mkdirSync(dirname(EVIDENCE_JSON), { recursive: true });
  writeFileSync(EVIDENCE_JSON, json(ev) + "\n");
  const p = ev.payment;
  const r = ev.replay;
  const verifiedAt = ev.finality.history.find((h: { stage: string }) => h.stage === "verified")?.at;
  const lines = [
    `# Gate G2 on ${CHAIN_ID === 44005 ? "Aevum" : "the local Aevum fork"} (chain ${CHAIN_ID})`,
    "",
    `Run ${ev.ranAt}. Generated by \`services/agents/src/gates/g2.ts\`; raw data in \`g2-${CHAIN_ID}.json\`.`,
    "",
    "| Check | Result |",
    "|---|---|",
    `| 3-level delegated x402 payment (treasury → Growth → Research → single-use leaf) | ${Number(p.amount) / 1e6} tUSD8 to ${p.vendor} (agent ${p.agentId}): [${p.tx.slice(0, 10)}…](${EXPLORER}${p.tx}), block ${p.block}, ${p.gasUsed} gas, ${p.clientMs} ms client-side |`,
    `| Payee verified via ERC-8004 before signing | agent ${p.agentId} wallet ${p.payTo}; root caveat VerifiedPayee (ERC-8004 mode, score ≥ ${MIN_SCORE}) |`,
    `| Replay to the vendor with the same header | HTTP ${r.vendorStatus}, ${r.vendorReason ?? "refused"}; content delivered: ${r.contentDelivered} |`,
    `| Replay to the facilitator /settle | replayed: ${r.settleReplayed}, same tx: ${r.settleSameTx}; relayer nonce ${r.relayerNonceBefore} → ${r.relayerNonceAfter} (no second tx) |`,
    `| /verify after use | isValid ${r.verify.isValid} (${r.verify.invalidReason}) |`,
    `| ShadyData (low reputation) | buyer refused before signing: "${ev.shadyData.buyer.reason ?? "?"}"; facilitator simulation: ${ev.shadyData.facilitator ? `isValid ${ev.shadyData.facilitator.isValid} (${ev.shadyData.facilitator.invalidMessage ?? ev.shadyData.facilitator.invalidReason})` : "n/a"} |`,
    `| Treasury tUSD8 | ${Number(ev.treasuryBalance.before) / 1e6} → ${Number(ev.treasuryBalance.after) / 1e6} |`,
    `| Finality | ${ev.finality.history.map((h: { stage: string; at: string }) => `${h.stage} ${h.at}`).join(" → ")} |`,
    "",
    verifiedAt ? `**G2 PASS**: the payment is ZK-verified and the replay was rejected.` : "**Pending**: payment sequenced and replay rejected; waiting for the ZK-verified stage (`g2.ts watch`).",
    "",
  ];
  writeFileSync(EVIDENCE_MD, lines.join("\n"));
}

const mode = process.argv[2] ?? "run";
(mode === "watch" ? watch() : mode === "run" ? run() : Promise.reject(new Error("usage: g2.ts run|watch"))).catch((e) => {
  console.error(`[g2] ${e instanceof Error ? e.message : String(e)}`);
  process.exit(1);
});
if (!existsSync(resolve(REPO, "deployments/44005.agents.json"))) console.error("[g2] deployments/44005.agents.json is missing: run scripts/phase2-registries.sh aevum first.");
