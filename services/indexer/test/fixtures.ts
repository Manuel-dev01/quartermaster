/** Real G1 receipts on Aevum (contracts/broadcast/G1.s.sol/44005/*.json) turned into the indexer's RawReceipt shape. */
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { type Address, type Hex, getAddress } from "viem";
import { buildContracts, loadDeployments, REPO_ROOT } from "../src/config.ts";
import type { DecodeContext } from "../src/decode.ts";
import type { RawLog, RawReceipt } from "../src/types.ts";

interface BroadcastLog {
  address: string;
  topics: string[];
  data: string;
  blockNumber: string;
  blockHash: string;
  transactionHash: string;
  transactionIndex: string;
  logIndex: string;
}
interface BroadcastReceipt {
  transactionHash: string;
  transactionIndex: string;
  blockNumber: string;
  blockHash: string;
  from: string;
  to: string | null;
  status: string;
  gasUsed: string;
  logs: BroadcastLog[];
}

export const deployments = loadDeployments(resolve(REPO_ROOT, "deployments/44005.json"));
export const contracts = buildContracts(deployments);

const g1 = JSON.parse(readFileSync(resolve(REPO_ROOT, "docs/evidence/g1-44005-a.json"), "utf8")) as Record<string, string>;
export const TREASURY = getAddress(g1.treasury!);
export const ROOT_HASH = g1.rootHash as Hex;
export const RESEARCH_LINK = g1.researchLinkHash as Hex;
export const TRANSLATOR_LINK = g1.translatorLinkHash as Hex;

export function toRawLog(l: BroadcastLog): RawLog {
  return {
    address: getAddress(l.address),
    topics: l.topics as Hex[],
    data: l.data as Hex,
    blockNumber: BigInt(l.blockNumber),
    blockHash: l.blockHash as Hex,
    transactionHash: l.transactionHash as Hex,
    transactionIndex: Number(l.transactionIndex),
    logIndex: Number(l.logIndex),
  };
}

export function toRawReceipt(r: BroadcastReceipt): RawReceipt {
  return {
    transactionHash: r.transactionHash as Hex,
    transactionIndex: Number(r.transactionIndex),
    blockNumber: BigInt(r.blockNumber),
    blockHash: r.blockHash as Hex,
    from: getAddress(r.from),
    to: r.to ? getAddress(r.to) : null,
    status: r.status === "0x1" ? "success" : "reverted",
    gasUsed: BigInt(r.gasUsed),
    logs: r.logs.map(toRawLog),
  };
}

function load(phase: string): RawReceipt[] {
  const j = JSON.parse(readFileSync(resolve(REPO_ROOT, `contracts/broadcast/G1.s.sol/44005/${phase}-latest.json`), "utf8")) as { receipts: BroadcastReceipt[] };
  return j.receipts.map(toRawReceipt);
}

export const G1 = [...load("phaseA"), ...load("phaseB"), ...load("phaseC")];

export function g1Tx(prefix: string): RawReceipt {
  const r = G1.find((x) => x.transactionHash.startsWith(prefix));
  if (!r) throw new Error(`no G1 receipt ${prefix}`);
  return r;
}

export const PAY1 = g1Tx("0x369230af");
export const PAY2 = g1Tx("0xfd17cc40");
export const TRIP = g1Tx("0xb6bb613b");
export const REVOKE = g1Tx("0x069c10a9");
export const FUND = g1Tx("0xa6d85b57");

export function ctx(watched: Address[] = [TREASURY]): DecodeContext {
  const timestamps = new Map<bigint, bigint>();
  for (const r of G1) timestamps.set(r.blockNumber, 1_795_000_000n + r.blockNumber);
  return { chainId: 44005, contracts, watched: new Set(watched.map((a) => a.toLowerCase())), timestamps };
}
