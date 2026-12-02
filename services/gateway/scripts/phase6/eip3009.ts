/**
 * Phase 6, item 1: an `exact`/`eip3009` x402 payment to a live vendor, once from an EOA payer and once from the Kernel
 * treasury (ERC-1271, signed by its root owner, the CFO). Payee, amount and asset come only from the vendor's typed
 * 402 PaymentRequired. The facilitator's /verify is called first (read-only simulation); the paid request then goes
 * through `fetchWithPayment`, and the settlement tx is read from PAYMENT-RESPONSE and its receipt.
 *
 * Usage: tsx scripts/phase6/eip3009.ts eoa|kernel   (QM_P6_VENDOR_URL overrides the resource)
 */
import { getAddress, hashTypedData, type Address, type Hex } from "viem";
import { createEip3009Payment, fetchWithPayment, readPaymentRequired, selectRequirement, tusd8Abi, type Eip3009Signer } from "@quartermaster/x402-aevum";
import { castKey, context, done, EXPLORER_TX, recordTx, tusd } from "./lib";

const BACKEND = "https://backend-production-0fb17e65.up.railway.app";
const RESOURCE = process.env.QM_P6_VENDOR_URL ?? `${BACKEND}/vendors/marketdata/tick?symbol=QDAY`;
const TREASURY = getAddress("0xC19314F353a846E5E3332c69B596CC7731295A68");
const MAX_ATOMIC = 10_000n; // 0.01 tUSD8: refuse anything pricier

async function main() {
  const mode = process.argv[2];
  if (mode !== "eoa" && mode !== "kernel") throw new Error("Usage: eip3009.ts eoa|kernel");
  const ctx = await context();
  const item = `eip3009-${mode}`;
  const prev = done(ctx.chainId, item);
  if (prev) return console.log(`${item} already done: ${prev.tx}`);

  const first = await fetch(RESOURCE);
  if (first.status !== 402) throw new Error(`Expected 402 from ${RESOURCE}, got ${first.status}.`);
  const challenge = await readPaymentRequired(first);
  if (!challenge) throw new Error("The vendor's 402 carried no PaymentRequired.");
  const req = selectRequirement(challenge, { network: `eip155:${ctx.chainId === 440050 ? 44005 : ctx.chainId}`, methods: ["eip3009"] });
  if (!req) throw new Error("The vendor offers no exact/eip3009 requirement.");
  const amount = BigInt(req.amount);
  if (amount > MAX_ATOMIC) throw new Error(`The vendor asks ${tusd(amount)}, above this script's 0.01 tUSD8 cap.`);
  console.log(`challenge: ${tusd(amount)} to ${req.payTo} (agent ${String(req.extra?.erc8004AgentId)}), asset ${req.asset}`);

  let signer: Eip3009Signer;
  let payer: Address;
  if (mode === "eoa") {
    const ops = castKey("qm-ops", ctx.chainId);
    payer = ops.address;
    signer = { kind: "eoa", account: { address: ops.address, signTypedData: (td: Parameters<typeof hashTypedData>[0]) => ops.sign({ hash: hashTypedData(td) }) } as never };
  } else {
    const cfo = castKey("qm-cfo", ctx.chainId);
    payer = TREASURY;
    signer = { kind: "kernel", address: TREASURY, owner: { address: cfo.address, sign: cfo.sign } as never };
  }
  const balBefore = await ctx.client.readContract({ address: getAddress(req.asset), abi: tusd8Abi, functionName: "balanceOf", args: [payer] });
  if (balBefore < amount) throw new Error(`${payer} holds ${tusd(balBefore)}, less than ${tusd(amount)}.`);

  const payment = await createEip3009Payment({ signer, requirements: req, resource: challenge.resource });
  const auth = (payment.payload as { authorization: { nonce: Hex } }).authorization;
  console.log(`signed: payer ${payer}, nonce ${auth.nonce}`);

  const verify = await fetch(`${BACKEND}/facilitator/verify`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ x402Version: 2, paymentPayload: payment, paymentRequirements: req }),
  });
  const v = (await verify.json()) as { isValid: boolean; invalidReason?: string; invalidMessage?: string };
  console.log(`facilitator /verify: ${JSON.stringify(v)}`);
  if (!v.isValid) throw new Error(`The facilitator rejected the payment: ${v.invalidReason} ${v.invalidMessage ?? ""}`);
  if (process.env.QM_P6_DRY === "1") return console.log("dry run: stopping before the paid request");

  const paid = await fetchWithPayment(RESOURCE, {}, { pay: async () => payment, pendingRetries: 20, pendingDelayMs: 3_000, onStatus: (s) => console.log(`  status: ${s.stage}`) });
  const s = paid.settlement;
  console.log(`vendor answered ${paid.response.status}; settlement ${JSON.stringify(s)}`);
  if (!s?.transaction) throw new Error(`No settlement transaction in PAYMENT-RESPONSE (body: ${(await paid.response.text()).slice(0, 600)}); reconcile via /facilitator/settlements before retrying.`);
  const body = await paid.response.text();
  const used = await ctx.client.readContract({ address: getAddress(req.asset), abi: tusd8Abi, functionName: "authorizationState", args: [payer, auth.nonce] });
  await recordTx(
    ctx,
    item,
    s.transaction as Hex,
    mode === "eoa"
      ? "x402 exact/eip3009 from an EOA payer: facilitator settled transferWithAuthorization to the vendor's 402 payTo"
      : "x402 exact/eip3009 from the Kernel v3.1 treasury: ERC-1271 (0x00||ECDSA over Kernel-wrapped digest) via tUSD8's bytes-signature overload",
    {
      resource: RESOURCE,
      payer,
      payTo: req.payTo,
      amount: amount.toString(),
      nonce: auth.nonce,
      authorizationUsed: used,
      vendorStatus: paid.response.status,
      vendorBody: body.slice(0, 300),
      settlementId: `eip3009:${payer}:${auth.nonce}`,
      explorer: `${EXPLORER_TX}${s.transaction}`,
    },
  );
}

main().catch((e: unknown) => {
  console.error(e instanceof Error ? e.message : e);
  process.exit(1);
});
