import type { Address, Hex } from "viem";

/** Minimal chain shapes the indexer consumes. The viem source and the test fake both produce these. */
export interface RawLog {
  address: Address;
  topics: Hex[];
  data: Hex;
  blockNumber: bigint;
  blockHash: Hex;
  transactionHash: Hex;
  transactionIndex: number;
  logIndex: number;
}

export interface RawReceipt {
  transactionHash: Hex;
  transactionIndex: number;
  blockNumber: bigint;
  blockHash: Hex;
  from: Address;
  to: Address | null;
  status: "success" | "reverted";
  gasUsed: bigint;
  logs: RawLog[];
}

export interface BlockHeader {
  number: bigint;
  hash: Hex;
  parentHash: Hex;
  timestamp: bigint;
}

export interface LogFilter {
  fromBlock: bigint;
  toBlock: bigint;
  address: Address | Address[];
  /** eth_getLogs topic filter: position i matches any of the listed values; null is a wildcard. */
  topics?: (Hex | Hex[] | null)[];
}

export interface ChainSource {
  getBlockNumber(): Promise<bigint>;
  getHeaders(numbers: bigint[]): Promise<BlockHeader[]>;
  getLogs(filter: LogFilter): Promise<RawLog[]>;
  getReceipts(hashes: Hex[]): Promise<RawReceipt[]>;
}

// ---------------------------------------------------------------- decoded rows

export interface LinkRow {
  hash: Hex;
  delegator: Address;
  delegate: Address;
  /** Parent hash, or ROOT_AUTHORITY for a root grant. */
  authority: Hex;
  salt: string;
  caveats: { enforcer: Address; enforcerName: string | null; terms: Hex; decoded: Record<string, unknown> }[];
  blockNumber: number;
  txHash: Hex;
}

export type PaymentKind = "erc7710" | "eip3009";

export interface PaymentRow {
  chainId: number;
  kind: PaymentKind;
  txHash: Hex;
  /** Log index of the token Transfer (the payment itself). */
  logIndex: number;
  blockNumber: number;
  blockHash: Hex;
  blockTimestamp: number;
  txFrom: Address;
  /** Realm: the treasury whose funds moved (root delegator, or the EIP-3009 authorizer). */
  rootDelegator: Address;
  /** The agent that spent: the leaf link's delegator. */
  leafDelegator: Address | null;
  /** The leaf link's delegate (normally the facilitator that redeems). */
  leafDelegate: Address | null;
  /** msg.sender of redeemDelegations (or the tx sender for EIP-3009). */
  redeemer: Address;
  /** Delegation hashes, leaf first, root last. Empty for EIP-3009. */
  chain: Hex[];
  purpose: Hex | null;
  asset: Address;
  payee: Address;
  amount: string;
  /** EIP-3009 nonce (the x402 idempotency key), if any. */
  nonce: Hex | null;
}

export interface SpendRow {
  txHash: Hex;
  logIndex: number;
  blockNumber: number;
  enforcer: Address;
  kind: "lifetime" | "period" | "calls";
  delegationHash: Hex;
  redeemer: Address;
  limit: string;
  spent: string;
  periodDuration: number | null;
  periodStart: number | null;
}

export interface RevocationRow {
  txHash: Hex;
  logIndex: number;
  blockNumber: number;
  blockTimestamp: number;
  kind: "disabled" | "enabled";
  delegationHash: Hex;
  delegator: Address;
  delegate: Address;
}

export interface BreakerRow {
  txHash: Hex;
  logIndex: number;
  blockNumber: number;
  blockTimestamp: number;
  kind:
    | "GuardianSet"
    | "DelegationTripped"
    | "AgentQuarantined"
    | "RealmTripped"
    | "DelegationReset"
    | "AgentReleased"
    | "RealmReset";
  realm: Address;
  delegationHash: Hex | null;
  agent: Address | null;
  guardian: Address | null;
  by: Address | null;
  enabled: boolean | null;
  reason: string | null;
}

export interface UserOpRow {
  txHash: Hex;
  logIndex: number;
  blockNumber: number;
  blockTimestamp: number;
  userOpHash: Hex;
  sender: Address;
  paymaster: Address;
  nonce: string;
  success: boolean;
  actualGasCost: string;
  actualGasUsed: string;
  revertReason: Hex | null;
  bundler: Address;
}

export interface TransferRow {
  txHash: Hex;
  logIndex: number;
  blockNumber: number;
  blockTimestamp: number;
  token: Address;
  from: Address;
  to: Address;
  value: string;
}

export interface AuthorizationRow {
  txHash: Hex;
  logIndex: number;
  blockNumber: number;
  token: Address;
  authorizer: Address;
  nonce: Hex;
}

export interface EventRow {
  txHash: Hex;
  logIndex: number;
  blockNumber: number;
  blockTimestamp: number;
  address: Address;
  name: string;
  args: Record<string, unknown>;
}

export interface Decoded {
  payments: PaymentRow[];
  links: LinkRow[];
  spends: SpendRow[];
  revocations: RevocationRow[];
  breaker: BreakerRow[];
  userops: UserOpRow[];
  transfers: TransferRow[];
  authorizations: AuthorizationRow[];
  events: EventRow[];
  /** Root delegators seen in redemptions (candidates for auto-watch). */
  realms: Address[];
}
