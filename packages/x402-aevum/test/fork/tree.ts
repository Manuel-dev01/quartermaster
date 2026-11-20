/** Builds the G1-shaped budget tree on the fork: Kernel treasury → Growth (root) → Research (mid). */
import { bytesToHex, encodeFunctionData, type Address } from "viem";
import { randomBytes } from "node:crypto";
import {
  ROOT_AUTHORITY,
  TRANSFER_SELECTOR,
  TUSD8,
  caveats,
  delegationHash,
  delegationManagerAbi,
  payeeMerkleTree,
  signDelegationEoa,
  signDelegationKernel,
  type Delegation,
  type Deployment,
} from "../../src";
import { FORK_CHAIN_ID, acct, blockTime, createKernel, deal, installExecutor, sendAs } from "./helpers";

export interface Tree {
  treasury: Address;
  root: Delegation;
  mid: Delegation;
  /** `[mid, root]`: Research's authority, the parentChain for its single-use leaves. */
  parentChain: Delegation[];
  payees: ReturnType<typeof payeeMerkleTree>;
  dep: Deployment;
}

export async function buildTree(dep: Deployment, opts: { fund?: bigint; rootCap?: bigint; midCap?: bigint } = {}): Promise<Tree> {
  const cfo = acct("cfo");
  const growth = acct("growth");
  const research = acct("research");
  const dm = dep.KernelDelegationManager;
  const treasury = await createKernel(cfo.address);
  await installExecutor(treasury, dm);
  await deal(treasury, opts.fund ?? 5_000_000n);
  const now = BigInt(await blockTime());
  const payees = payeeMerkleTree([acct("merchant").address, acct("webresearch").address]);

  const root = await signDelegationKernel(
    cfo,
    {
      delegate: growth.address,
      delegator: treasury,
      authority: ROOT_AUTHORITY,
      caveats: [
        caveats.allowedTargets(dep.AllowedTargetsEnforcer, [TUSD8.address]),
        caveats.allowedMethods(dep.AllowedMethodsEnforcer, [TRANSFER_SELECTOR]),
        caveats.valueLte(dep.ValueLteEnforcer, 0n),
        caveats.erc20TransferAmount(dep.ERC20TransferAmountEnforcer, TUSD8.address, opts.rootCap ?? 1_000_000n),
        caveats.timestamp(dep.TimestampEnforcer, 0n, now + 30n * 86_400n),
        caveats.circuitBreaker(dep.CircuitBreakerEnforcer, treasury),
        caveats.verifiedPayeeMerkle(dep.VerifiedPayeeEnforcer, payees.root),
      ],
      salt: BigInt(bytesToHex(randomBytes(16))),
    },
    FORK_CHAIN_ID,
    dm,
  );
  const mid = await signDelegationEoa(
    growth,
    {
      delegate: research.address,
      delegator: growth.address,
      authority: delegationHash(root),
      caveats: [
        caveats.erc20TransferAmount(dep.ERC20TransferAmountEnforcer, TUSD8.address, opts.midCap ?? 500_000n),
        caveats.timestamp(dep.TimestampEnforcer, 0n, now + 86_400n),
        caveats.circuitBreaker(dep.CircuitBreakerEnforcer, treasury),
      ],
      salt: BigInt(bytesToHex(randomBytes(16))),
    },
    FORK_CHAIN_ID,
    dm,
  );
  return { treasury, root, mid, parentChain: [mid, root], payees, dep };
}

/** The CFO revokes the root (Kernel self-call standing in for the UserOp G1 uses). */
export async function revokeRoot(t: Tree) {
  const r = t.root;
  await sendAs(
    t.treasury,
    t.dep.KernelDelegationManager,
    encodeFunctionData({ abi: delegationManagerAbi, functionName: "disableDelegation", args: [{ ...r, caveats: r.caveats.map((c) => ({ ...c })) }] }),
  );
}
