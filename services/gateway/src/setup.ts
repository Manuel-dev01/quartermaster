/**
 * The setup wizard: a visitor's own Kernel v3.1 treasury.
 *
 * `plan(owner)` builds one ERC-4337 v0.7 UserOp that (1) deploys the owner's counterfactual Kernel v3.1 straight from
 * the Kernel factory (ECDSA root validator = the owner; no meta-factory, i.e. `useMetaFactory: false`), (2) installs
 * our KernelDelegationManager as an executor and (3) appoints the owner as guardian of the new realm on the
 * BreakerRegistry (so the owner's own kill switch works). Gas prices in the op are 0, so it needs no prefund and no
 * paymaster: our ops relayer pays the outer transaction. The owner's wallet signs the userOpHash (raw ECDSA or
 * personal_sign; Kernel's ECDSA validator accepts both).
 *
 * `submit` relays only plans this gateway built (looked up by hash, claimed once), after checking the signature
 * locally, via `EntryPoint.handleOps` from the ops key with an explicit gas limit (QDay's bundler rejects initCode
 * UserOps, and eth_estimateGas under-sizes handleOps on Aevum).
 */
import {
  concat,
  encodeAbiParameters,
  encodeFunctionData,
  getAddress,
  isAddressEqual,
  pad,
  parseAbi,
  parseEventLogs,
  recoverAddress,
  recoverMessageAddress,
  toHex,
  type Address,
  type Hex,
} from "viem";
import { breakerRegistryAbi, buildRootGrant, describeDelegation, type QmContext } from "@quartermaster/sdk";
import { ERC1271_MAGIC, KERNEL_ECDSA_VALIDATOR, KERNEL_V31_FACTORY, TUSD8, delegationDigest, delegationHash, kernelV31TypedData } from "@quartermaster/x402-aevum";
import type { PolicyPreview, SetupGrantDraft, SetupGrantResult, SetupKernelPlan, SetupTreasury, TxResult } from "@quartermaster/api";
import { assertCanBroadcast } from "./chain";
import { delegationFromJson, delegationToJson, isRoot, type Registry } from "./registry";
import type { SignerHub } from "./signers";
import { TxError, sendTx, simulate } from "./tx";
import { HttpError, WindowLimiter, tusd, txUrl } from "./util";

export const ENTRY_POINT: Address = "0x0000000071727De22E5E9d8BAf0edAc6f37da032";
export const HANDLE_OPS_GAS = 1_500_000n;
const VERIFICATION_GAS = 600_000n;
const CALL_GAS = 400_000n;
const PRE_VERIFICATION_GAS = 60_000n;
const PLAN_TTL_MS = 30 * 60_000;
const EXECUTOR = 2n;
const BATCH_MODE = pad("0x01", { dir: "right", size: 32 });

export const kernelAbi = parseAbi([
  "function initialize(bytes21 rootValidator, address hook, bytes validatorData, bytes hookData, bytes[] initConfig)",
  "function installModule(uint256 moduleType, address module, bytes initData) payable",
  "function execute(bytes32 execMode, bytes executionCalldata) payable",
  "function isModuleInstalled(uint256 moduleType, address module, bytes additionalContext) view returns (bool)",
]);
export const kernelFactoryAbi = parseAbi([
  "function createAccount(bytes data, bytes32 salt) payable returns (address)",
  "function getAddress(bytes data, bytes32 salt) view returns (address)",
]);
const packed = "(address sender, uint256 nonce, bytes initCode, bytes callData, bytes32 accountGasLimits, uint256 preVerificationGas, bytes32 gasFees, bytes paymasterAndData, bytes signature)";
export const entryPointAbi = parseAbi([
  "function getNonce(address sender, uint192 key) view returns (uint256)",
  `function getUserOpHash(${packed} userOp) view returns (bytes32)`,
  `function handleOps(${packed}[] ops, address beneficiary)`,
  "event UserOperationEvent(bytes32 indexed userOpHash, address indexed sender, address indexed paymaster, uint256 nonce, bool success, uint256 actualGasCost, uint256 actualGasUsed)",
  "event UserOperationRevertReason(bytes32 indexed userOpHash, address indexed sender, uint256 nonce, bytes revertReason)",
  "error FailedOp(uint256 opIndex, string reason)",
  "error FailedOpWithRevert(uint256 opIndex, string reason, bytes inner)",
]);

/** v0.7 UserOp in the RPC (unpacked) JSON shape, quantities as hex. */
export interface UserOpJson {
  sender: Address;
  nonce: Hex;
  factory: Address | null;
  factoryData: Hex | null;
  callData: Hex;
  callGasLimit: Hex;
  verificationGasLimit: Hex;
  preVerificationGas: Hex;
  maxFeePerGas: Hex;
  maxPriorityFeePerGas: Hex;
  paymaster: null;
  paymasterData: null;
  signature: Hex;
  entryPoint: Address;
  chainId: number;
}

export function pack(u: UserOpJson, signature: Hex = u.signature) {
  return {
    sender: u.sender,
    nonce: BigInt(u.nonce),
    initCode: u.factory ? concat([u.factory, u.factoryData ?? "0x"]) : ("0x" as Hex),
    callData: u.callData,
    accountGasLimits: concat([pad(toHex(BigInt(u.verificationGasLimit)), { size: 16 }), pad(toHex(BigInt(u.callGasLimit)), { size: 16 })]),
    preVerificationGas: BigInt(u.preVerificationGas),
    gasFees: concat([pad(toHex(BigInt(u.maxPriorityFeePerGas)), { size: 16 }), pad(toHex(BigInt(u.maxFeePerGas)), { size: 16 })]),
    paymasterAndData: "0x" as Hex,
    signature,
  };
}

/** Kernel v3.1 init data: ECDSA root validator (type 0x01 ‖ validator) owned by `owner`, no hook. */
export function kernelInitData(owner: Address): Hex {
  return encodeFunctionData({ abi: kernelAbi, functionName: "initialize", args: [concat(["0x01", KERNEL_ECDSA_VALIDATOR]), "0x0000000000000000000000000000000000000000", owner, "0x", []] });
}

const AA: Record<string, string> = {
  AA10: "That treasury already exists.",
  AA13: "The treasury couldn't be created by the Kernel factory.",
  AA23: "The treasury refused the operation during validation.",
  AA24: "The signature isn't from the owner's key; sign the userOpHash with the owner's wallet.",
  AA25: "The plan is out of date (nonce changed); ask for a new plan.",
  AA95: "The relayer gave the operation too little gas.",
};
const plainAA = (reason: string) => {
  const code = /AA\d\d/.exec(reason)?.[0];
  return code && AA[code] ? `${AA[code]} (${reason})` : reason;
};

export interface SetupDeps {
  ctx: QmContext;
  registry: Registry;
  signers: SignerHub;
  live: boolean;
  /** tx URL prefix; null on chains without an explorer (the local fork). */
  explorerTx: string | null;
  perIpPerHour: number;
  globalPerHour: number;
  now?: () => number;
  /** Additive: called when a first-budget grant is registered (the tree refreshes). */
  onGrant?: (kernel: Address) => void;
}

const erc1271Abi = parseAbi(["function isValidSignature(bytes32 hash, bytes signature) view returns (bytes4)"]);
const erc20BalanceAbi = parseAbi(["function balanceOf(address) view returns (uint256)"]);
const MIN_EXPIRY_S = 60;
const MAX_EXPIRY_S = 365 * 86_400;

export class SetupService {
  private readonly perIp: WindowLimiter;
  private readonly global: WindowLimiter;
  private readonly planIp: WindowLimiter;
  private readonly grantIp: WindowLimiter;
  constructor(private readonly d: SetupDeps) {
    this.grantIp = new WindowLimiter(Math.max(30, d.perIpPerHour * 10), 3_600_000, d.now);
    this.perIp = new WindowLimiter(d.perIpPerHour, 3_600_000, d.now);
    this.global = new WindowLimiter(d.globalPerHour, 3_600_000, d.now);
    this.planIp = new WindowLimiter(Math.max(30, d.perIpPerHour * 10), 3_600_000, d.now);
  }

  private now() {
    return (this.d.now ?? Date.now)();
  }

  async kernelAddress(owner: Address): Promise<Address> {
    return this.d.ctx.client.readContract({ address: KERNEL_V31_FACTORY, abi: kernelFactoryAbi, functionName: "getAddress", args: [kernelInitData(owner), pad("0x00", { size: 32 })] });
  }

  async plan(ownerIn: string, ip: string, initialGrant?: PolicyPreview["policy"]): Promise<SetupKernelPlan> {
    if (!this.planIp.take(ip)) throw new HttpError(429, "Too many setup plans from your network; try again later.");
    const owner = getAddress(ownerIn);
    const { ctx } = this.d;
    const dm = ctx.dep.KernelDelegationManager;
    const kernel = await this.kernelAddress(owner);
    const code = await ctx.client.getCode({ address: kernel });
    const deployed = Boolean(code && code !== "0x");
    const calls: { target: Address; value: bigint; callData: Hex }[] = [];
    let installed = false;
    if (deployed) installed = await ctx.client.readContract({ address: kernel, abi: kernelAbi, functionName: "isModuleInstalled", args: [EXECUTOR, dm, "0x"] }).catch(() => false);
    if (!installed)
      calls.push({ target: kernel, value: 0n, callData: encodeFunctionData({ abi: kernelAbi, functionName: "installModule", args: [EXECUTOR, dm, concat(["0x0000000000000000000000000000000000000000", encodeAbiParameters([{ type: "bytes" }, { type: "bytes" }], ["0x", "0x"])])] }) });
    const isGuardian = deployed
      ? await ctx.client.readContract({ address: ctx.breakerRegistry, abi: breakerRegistryAbi, functionName: "isGuardian", args: [kernel, owner] }).catch(() => false)
      : false;
    if (!isGuardian) calls.push({ target: ctx.breakerRegistry, value: 0n, callData: encodeFunctionData({ abi: breakerRegistryAbi, functionName: "setGuardian", args: [owner, true] }) });
    if (!calls.length) throw new HttpError(409, `This owner's treasury ${kernel} is already set up (deployed, DelegationManager installed, owner is guardian).`, { kernel });
    const callData = encodeFunctionData({
      abi: kernelAbi,
      functionName: "execute",
      args: [BATCH_MODE, encodeAbiParameters([{ type: "tuple[]", components: [{ name: "target", type: "address" }, { name: "value", type: "uint256" }, { name: "callData", type: "bytes" }] }], [calls])],
    });
    const nonce = await ctx.client.readContract({ address: ENTRY_POINT, abi: entryPointAbi, functionName: "getNonce", args: [kernel, 0n] });
    const userOp: UserOpJson = {
      sender: kernel,
      nonce: toHex(nonce),
      factory: deployed ? null : KERNEL_V31_FACTORY,
      factoryData: deployed ? null : encodeFunctionData({ abi: kernelFactoryAbi, functionName: "createAccount", args: [kernelInitData(owner), pad("0x00", { size: 32 })] }),
      callData,
      callGasLimit: toHex(CALL_GAS),
      verificationGasLimit: toHex(VERIFICATION_GAS),
      preVerificationGas: toHex(PRE_VERIFICATION_GAS),
      maxFeePerGas: "0x0",
      maxPriorityFeePerGas: "0x0",
      paymaster: null,
      paymasterData: null,
      signature: "0x",
      entryPoint: ENTRY_POINT,
      chainId: ctx.chainId,
    };
    const userOpHash = await ctx.client.readContract({ address: ENTRY_POINT, abi: entryPointAbi, functionName: "getUserOpHash", args: [pack(userOp)] });
    this.d.registry.putPlan({ userOpHash, owner, kernel, userOp: userOp as unknown as Record<string, unknown>, createdAt: this.now() });
    const steps = [
      deployed ? `Your treasury ${kernel} already exists.` : `Create your Kernel v3.1 treasury at ${kernel} (owner ${owner}, ECDSA root validator).`,
      ...(installed ? [] : ["Install the Quartermaster DelegationManager as an executor, so signed budgets can be spent from the treasury."]),
      ...(isGuardian ? [] : ["Make your wallet the guardian of this treasury, so you can freeze any budget instantly."]),
      "Sign the userOpHash with your wallet (one signature, no gas: our relayer submits it).",
    ];
    if (initialGrant) {
      steps.push(
        `Then fund the treasury with tUSD8 and sign the first budget: ${initialGrant.delegateLabel}, up to ${tusd(initialGrant.cap)}${initialGrant.period ? `, ${tusd(initialGrant.period.amount)} per ${initialGrant.period.seconds} s` : ""}, for ${Math.round(initialGrant.expiresInSeconds / 3600)} h (an off-chain signature).`,
      );
    }
    return { kernel, deployed, userOpHash, userOp: userOp as unknown as Record<string, unknown>, steps };
  }

  async submit(userOpIn: Record<string, unknown>, signature: Hex, ip: string): Promise<TxResult> {
    const { ctx } = this.d;
    if (!/^0x[0-9a-fA-F]{130}$/.test(signature)) throw new HttpError(400, "The signature must be a 65-byte ECDSA signature (0x + 130 hex characters).");
    // find our plan: recompute the hash of what was sent and require an exact match with a plan we built
    let hash: Hex;
    try {
      hash = await ctx.client.readContract({ address: ENTRY_POINT, abi: entryPointAbi, functionName: "getUserOpHash", args: [pack(userOpIn as unknown as UserOpJson)] });
    } catch {
      throw new HttpError(400, "That isn't the UserOp from a setup plan.");
    }
    const plan = this.d.registry.getPlan(hash);
    if (!plan) throw new HttpError(404, "This gateway didn't build that UserOp; ask for a new plan.");
    if (plan.tx) return { tx: plan.tx, explorerUrl: txUrl(this.d.explorerTx, plan.tx), status: (plan.status as TxResult["status"]) ?? "submitted", gasUsed: plan.gasUsed };
    if (this.now() - plan.createdAt > PLAN_TTL_MS) throw new HttpError(409, "That plan is more than 30 minutes old; ask for a new one.");
    const signer = await recoverAddress({ hash, signature }).catch(() => undefined);
    const signerEth = await recoverMessageAddress({ message: { raw: hash }, signature }).catch(() => undefined);
    if (!(signer && isAddressEqual(signer, plan.owner)) && !(signerEth && isAddressEqual(signerEth, plan.owner)))
      throw new HttpError(403, `That signature isn't from the owner ${plan.owner}; sign the userOpHash with that wallet.`);
    assertCanBroadcast(ctx.chainId, this.d.live, "Submitting the setup");
    if (!this.perIp.take(ip)) throw new HttpError(429, "Too many treasury setups from your network; try again later.");
    if (!this.global.take("*")) throw new HttpError(429, "The setup relayer is busy; try again in a few minutes.");
    const ops = await this.d.signers.get("ops");
    const op = pack(plan.userOp as unknown as UserOpJson, signature);
    const call = { to: ENTRY_POINT, data: encodeFunctionData({ abi: entryPointAbi, functionName: "handleOps", args: [[op], ops.address] }) };
    const why = await simulate(ctx.client, ops.address, call, HANDLE_OPS_GAS);
    if (why) throw new HttpError(422, `The setup would fail: ${plainAA(why)}`);
    if (!this.d.registry.claimPlan(hash)) {
      const p = this.d.registry.getPlan(hash);
      if (p?.tx) return { tx: p.tx, explorerUrl: txUrl(this.d.explorerTx, p.tx), status: (p.status as TxResult["status"]) ?? "submitted", gasUsed: p.gasUsed };
      throw new HttpError(409, "That plan is already being submitted.");
    }
    try {
      const sent = await sendTx(ctx.client, ctx.chainId, ops, call, { gas: HANDLE_OPS_GAS, onStatus: (s, h) => s === "signed" && this.d.registry.finishPlan(hash, h, "submitted", null) });
      const events = parseEventLogs({ abi: entryPointAbi, eventName: "UserOperationEvent", logs: sent.receipt.logs });
      const ev = events.find((e) => e.args.userOpHash.toLowerCase() === hash.toLowerCase());
      const ok = sent.ok && Boolean(ev?.args.success);
      const status = ok ? "sequenced" : "failed";
      this.d.registry.finishPlan(hash, sent.hash, status, sent.gasUsed.toString());
      return { tx: sent.hash, explorerUrl: txUrl(this.d.explorerTx, sent.hash), status, gasUsed: sent.gasUsed.toString() };
    } catch (e) {
      if (e instanceof TxError && e.hash) {
        this.d.registry.finishPlan(hash, e.hash, "submitted", null);
        return { tx: e.hash, explorerUrl: txUrl(this.d.explorerTx, e.hash), status: "submitted", gasUsed: null };
      }
      this.d.registry.finishPlan(hash, null, null, null); // nothing went out: the plan may be submitted again
      throw new HttpError(502, `The setup couldn't be sent: ${e instanceof Error ? e.message : String(e)}`);
    }
  }

  // ---------------------------------------------------------------- first budget (additive)

  /** A treasury this wizard created (a plan for it was sequenced), or a plain 404/409. */
  private setupKernel(kernelIn: string): { kernel: Address; owner: Address } {
    const kernel = getAddress(kernelIn);
    const k = this.d.registry.setupKernels().find((x) => isAddressEqual(x.kernel, kernel));
    if (!k) throw new HttpError(404, `${kernel} isn't a treasury created by this setup wizard (or it isn't live yet). Create it first.`);
    return k;
  }

  /** The unsigned first grant (treasury → the browser's agent key) and the Kernel typed data the owner's wallet signs. */
  async draftGrant(kernelIn: string, delegateIn: string, policy: PolicyPreview["policy"], ip: string): Promise<SetupGrantDraft> {
    if (!this.grantIp.take(ip)) throw new HttpError(429, "Too many budget drafts from your network; try again later.");
    const { ctx } = this.d;
    const { kernel, owner } = this.setupKernel(kernelIn);
    const delegate = getAddress(delegateIn);
    if (isAddressEqual(delegate, kernel) || isAddressEqual(delegate, owner)) throw new HttpError(400, "The budget must go to an agent key, not to the treasury or its owner.");
    const code = await ctx.client.getCode({ address: delegate }).catch(() => undefined);
    if (code && code !== "0x") throw new HttpError(400, "The agent key must be a plain key made in your browser, not a contract.");
    if (policy.payees !== "erc8004-verified") throw new HttpError(400, "The wizard only grants budgets limited to ERC-8004-verified payees; payee lists aren't supported here.");
    const cap = BigInt(policy.cap);
    if (cap <= 0n) throw new HttpError(400, "The budget's cap must be above zero.");
    const seconds = Math.min(MAX_EXPIRY_S, Math.max(MIN_EXPIRY_S, Math.floor(policy.expiresInSeconds)));
    const period = policy.period && BigInt(policy.period.amount) > 0n && policy.period.seconds > 0 ? { amount: BigInt(policy.period.amount), periodSeconds: BigInt(policy.period.seconds) } : undefined;
    const minScore = Math.min(100, Math.max(0, Math.round(policy.minReputation)));
    const unsigned = await buildRootGrant(ctx, {
      treasury: kernel,
      delegate,
      cap,
      expiresAt: BigInt(Math.floor(this.now() / 1000) + seconds),
      period,
      payeePolicy: { minScore, minCount: 1n, maxAge: 0 },
    });
    const digest = delegationDigest(unsigned, ctx.chainId, ctx.dep.KernelDelegationManager);
    return {
      kernel,
      delegationHash: delegationHash(unsigned),
      delegation: delegationToJson({ ...unsigned, signature: "0x" }),
      typedData: kernelV31TypedData(digest, kernel, ctx.chainId),
      summary: describeDelegation(ctx, unsigned),
    };
  }

  /** Register the owner-signed first grant after checking it by ERC-1271 on the treasury. Idempotent by hash. */
  async registerGrant(json: Record<string, unknown>, label: string | undefined, ip: string): Promise<SetupGrantResult> {
    if (!this.grantIp.take(ip)) throw new HttpError(429, "Too many budget registrations from your network; try again later.");
    const { ctx } = this.d;
    let del;
    try {
      del = delegationFromJson(json);
    } catch {
      throw new HttpError(400, "The delegation needs delegate, delegator, authority, caveats, salt (decimal string) and signature.");
    }
    const { kernel } = this.setupKernel(del.delegator);
    if (!isRoot(del)) throw new HttpError(400, "Only a root grant from your treasury can be registered here.");
    if (!/^0x00[0-9a-fA-F]{130}$/.test(del.signature)) throw new HttpError(400, "The signature must be 0x00 followed by the wallet's 65-byte signature (Kernel's root validator).");
    const digest = delegationDigest(del, ctx.chainId, ctx.dep.KernelDelegationManager);
    const magic = await ctx.client.readContract({ address: kernel, abi: erc1271Abi, functionName: "isValidSignature", args: [digest, del.signature] }).catch(() => undefined);
    if (!magic || magic.toLowerCase() !== ERC1271_MAGIC) throw new HttpError(403, "Your treasury doesn't accept that signature (ERC-1271): sign the budget with the wallet that owns it.");
    const hash = this.d.registry.put(del, { kind: "root", label: label?.trim() || undefined, source: "gateway" });
    this.d.onGrant?.(kernel);
    return { delegationHash: hash, treasury: kernel, delegation: delegationToJson(del) };
  }

  /** Balance and registered grants of a wizard-made treasury (the "fund it" step polls this). */
  async treasury(kernelIn: string): Promise<SetupTreasury> {
    if (!/^0x[0-9a-fA-F]{40}$/.test(kernelIn)) throw new HttpError(400, "That isn't an address.");
    const { kernel, owner } = this.setupKernel(kernelIn);
    const balance = await this.d.ctx.client.readContract({ address: TUSD8.address, abi: erc20BalanceAbi, functionName: "balanceOf", args: [kernel] });
    const grants = this.d.registry
      .all()
      .filter((e) => !e.parent && isAddressEqual(e.delegation.delegator, kernel))
      .map((e) => e.hash);
    return { kernel, owner, balance: balance.toString(), grants };
  }
}
