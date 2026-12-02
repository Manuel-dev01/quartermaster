/**
 * Offline fixtures: a fake chain (the reads and writes the gateway makes, with state the tests can poke), fake
 * upstream services (facilitator, vendors, indexer, receipts, watchtower) and a real signer (services/signer) on a temp
 * vault with the gateway's four keys and their real policies.
 */
import { mkdtempSync, readFileSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { serve } from "@hono/node-server";
import { Hono } from "hono";
import {
  concat,
  decodeFunctionData,
  encodeAbiParameters,
  encodeEventTopics,
  getAddress,
  isAddressEqual,
  keccak256,
  parseTransaction,
  recoverAddress,
  toHex,
  type Address,
  type Hex,
  type PublicClient,
} from "viem";
import { createContext, type QmContext } from "@quartermaster/sdk";
import { ERC1271_MAGIC, delegationHash, kernelV31WrappedHash } from "@quartermaster/x402-aevum";
import { SignerStore, Vault, createSignerApp, parseTxPolicy, remoteSigner } from "@quartermaster/signer";
import { entryPointAbi } from "../src/setup";

const here = fileURLToPath(new URL(".", import.meta.url));
export const REPO = resolve(here, "../../..");
export const DEPLOYMENTS = JSON.parse(readFileSync(resolve(REPO, "deployments/44005.json"), "utf8")) as Record<string, unknown>;
export const AGENTS = JSON.parse(readFileSync(resolve(REPO, "deployments/44005.agents.json"), "utf8")) as Record<string, { agentId: number; wallet: string; name: string }>;
export const CHAIN_ID = 440050;
export const TREASURY: Address = getAddress("0xC19314F353a846E5E3332c69B596CC7731295A68");
export const RELAYER: Address = getAddress("0x000000000000000000000000000000000000fac1");
export const SIGNER_TOKEN = "gateway-test-signer-token-0123456789";
export const WT_TOKEN = "gateway-test-watchtower-token-012345";
export const ADMIN = "gateway-test-admin-token-0123456789ab";
export const tmp = (p: string) => mkdtempSync(join(tmpdir(), p));

export const servers: ReturnType<typeof serve>[] = [];
export async function listen(fetchFn: (r: Request) => Response | Promise<Response>): Promise<string> {
  const s = serve({ fetch: fetchFn, hostname: "127.0.0.1", port: 0 });
  await new Promise((r) => s.once("listening", r));
  servers.push(s);
  return `http://127.0.0.1:${(s.address() as AddressInfo).port}`;
}
export const closeAll = () => servers.splice(0).forEach((s) => s.close());

/** Chain state the fake client serves. */
export class FakeChain {
  spent = new Map<string, bigint>();
  disabled = new Set<string>();
  breaker = new Map<string, number>();
  verified = new Set<string>(["1", "2", "3"]);
  /** VerifiedPayeeRegistry.scores(agentId) (unset = never scored). */
  scores = new Map<string, { score: number; count: number; updatedAt: number }>([
    ["1", { score: 92, count: 3, updatedAt: 1_763_600_000 }],
    ["2", { score: 88, count: 2, updatedAt: 1_763_600_000 }],
    ["4", { score: 20, count: 1, updatedAt: 1_763_600_000 }],
  ]);
  scoresDown = false;
  engagements = new Map<string, number>();
  authUsed = new Set<string>();
  sent: { raw: Hex; to: Address; data: Hex; from: Address }[] = [];
  nonces = new Map<string, number>();
  code = new Map<string, Hex>();
  /** ERC-1271 owner of the treasury (raw-hash signer of the Kernel-wrapped hash). */
  treasuryOwner?: Address;
  /** Visitor (wizard-made) Kernels → their ECDSA owners, for ERC-1271. */
  kernelOwners = new Map<string, Address>();
  revertNext?: string;
  receipts = new Map<string, unknown>();
  block = 1_000n;

  client(): PublicClient {
    const self = this;
    const read = async ({ address, functionName, args }: { address: Address; functionName: string; args?: readonly unknown[] }): Promise<unknown> => {
      const a = (args ?? []) as unknown[];
      switch (functionName) {
        case "spentMap":
          return self.spent.get(String(a[1]).toLowerCase()) ?? 0n;
        case "disabledDelegations":
          return self.disabled.has(String(a[0]).toLowerCase());
        case "check":
          return self.breaker.get(String(a[1]).toLowerCase()) ?? 0;
        case "balanceOf":
          return 1_021_000n;
        case "getAgentWallet": {
          const v = Object.values(AGENTS).find((x) => typeof x === "object" && x && "agentId" in x && BigInt(x.agentId) === BigInt(a[0] as bigint));
          if (!v) throw new Error("unknown agent");
          return getAddress(v.wallet);
        }
        case "scores": {
          const sc = self.scores.get(String(a[0]));
          if (self.scoresDown) throw new Error("registry down");
          return sc ? [sc.score, BigInt(sc.count), sc.updatedAt] : [0, 0n, 0];
        }
        case "isVerified":
          return self.verified.has(String(a[1]));
        case "isGuardian":
          return false;
        case "isModuleInstalled":
          return false;
        case "getNonce":
          return 0n;
        case "getAddress":
          return getAddress(`0x${keccak256(a[0] as Hex).slice(26)}`);
        case "getUserOpHash": {
          const op = a[0] as Record<string, unknown>;
          return keccak256(encodeAbiParameters([{ type: "address" }, { type: "uint256" }, { type: "bytes" }, { type: "bytes" }], [op.sender as Address, op.nonce as bigint, op.initCode as Hex, op.callData as Hex]));
        }
        case "isValidSignature": {
          const owner = isAddressEqual(address, TREASURY) ? self.treasuryOwner : self.kernelOwners.get(address.toLowerCase());
          if (!owner) return "0xffffffff";
          const [hash, sig] = a as [Hex, Hex];
          const r = await recoverAddress({ hash: kernelV31WrappedHash(hash, getAddress(address), CHAIN_ID), signature: `0x${sig.slice(4)}` }).catch(() => undefined);
          return r && isAddressEqual(r, owner) ? ERC1271_MAGIC : "0xffffffff";
        }
        case "getEngagement":
          return [{}, self.engagements.get(String(a[0]).toLowerCase()) ?? 0];
        case "authorizationState":
          return self.authUsed.has(String(a[1]).toLowerCase());
        case "validation":
          return "0x34E13f83953bA96Ea8817Ee70b5950851EDf6fF9";
        case "getValidationStatus":
          throw new Error("unknown");
        default:
          throw new Error(`fake chain: no ${functionName}`);
      }
    };
    return {
      readContract: read,
      getChainId: async () => CHAIN_ID,
      getBlockNumber: async () => self.block,
      getBlock: async () => ({ timestamp: BigInt(Math.floor(Date.now() / 1000)), number: self.block }),
      getCode: async ({ address }: { address: Address }) => self.code.get(address.toLowerCase()) ?? "0x",
      getGasPrice: async () => 1_000_000_000n,
      estimateGas: async () => 60_000n,
      getTransactionCount: async ({ address }: { address: Address }) => self.nonces.get(address.toLowerCase()) ?? 0,
      call: async () => {
        if (self.revertNext) {
          const r = self.revertNext;
          self.revertNext = undefined;
          throw Object.assign(new Error(`execution reverted: ${r}`), { shortMessage: `execution reverted: ${r}` });
        }
        return { data: "0x" };
      },
      getTransaction: async () => undefined,
      sendRawTransaction: async ({ serializedTransaction }: { serializedTransaction: Hex }) => {
        const tx = parseTransaction(serializedTransaction);
        const from = await (await import("viem")).recoverTransactionAddress({ serializedTransaction: serializedTransaction as never });
        self.sent.push({ raw: serializedTransaction, to: getAddress(tx.to!), data: tx.data!, from });
        self.nonces.set(from.toLowerCase(), (self.nonces.get(from.toLowerCase()) ?? 0) + 1);
        const hash = keccak256(serializedTransaction);
        const logs: unknown[] = [];
        if (isAddressEqual(tx.to!, "0x0000000071727De22E5E9d8BAf0edAc6f37da032")) {
          const { args } = decodeFunctionData({ abi: entryPointAbi, data: tx.data! });
          const op = (args![0] as unknown as Record<string, unknown>[])[0]!;
          const opHash = (await read({ address: tx.to!, functionName: "getUserOpHash", args: [op] })) as Hex;
          logs.push({
            address: tx.to!,
            topics: encodeEventTopics({ abi: entryPointAbi, eventName: "UserOperationEvent", args: { userOpHash: opHash, sender: op.sender as Address, paymaster: "0x0000000000000000000000000000000000000000" } }),
            data: encodeAbiParameters([{ type: "uint256" }, { type: "bool" }, { type: "uint256" }, { type: "uint256" }], [0n, true, 0n, 400_000n]),
            blockNumber: self.block,
            transactionHash: hash,
            logIndex: 0,
            blockHash: keccak256(toHex("b")),
            transactionIndex: 0,
            removed: false,
          });
        }
        self.receipts.set(hash, { status: "success", gasUsed: 51_000n, blockNumber: self.block, transactionHash: hash, logs });
        return hash;
      },
      waitForTransactionReceipt: async ({ hash }: { hash: Hex }) => {
        const r = self.receipts.get(hash);
        if (!r) throw new Error("no receipt");
        return r;
      },
    } as unknown as PublicClient;
  }
}

export async function fakeContext(chain: FakeChain): Promise<QmContext> {
  return createContext({ rpcUrl: "http://fake", deployments: DEPLOYMENTS, client: chain.client(), chainId: CHAIN_ID });
}

/** A real signer (services/signer) on a temp vault: cfo (Kernel owner), guardian + ops (tx policies), sandbox. */
export async function startSigner(ctx: QmContext, o: { cfoKey?: Hex } = {}) {
  const dir = tmp("qm-gw-signer-");
  const vault = await Vault.open(join(dir, "vault"), Buffer.from("pw"), { scryptN: 2 ** 10 });
  vault.generate("cfo", { kernelOwner: true });
  vault.generate("guardian");
  vault.generate("ops");
  vault.generate("sandbox");
  const app = createSignerApp({
    vault,
    store: new SignerStore(),
    env: { dep: ctx.dep, chainId: ctx.chainId, redeemers: [RELAYER] },
    policies: {
      guardian: { tx: parseTxPolicy("guardian", DEPLOYMENTS), burst: 50, ratePerMinute: 600 },
      ops: { tx: parseTxPolicy("ops", DEPLOYMENTS), burst: 50, ratePerMinute: 600 },
      sandbox: { burst: 50, ratePerMinute: 600, maxRedelegationCap: 50_000n, tx: parseTxPolicy("issuer", DEPLOYMENTS) },
      cfo: { burst: 100, ratePerMinute: 600 },
    },
    budgetOf: async () => ({ links: [], remaining: 10n ** 12n, spendable: true }),
    verifyDelegation: async () => true,
    tokens: [{ token: SIGNER_TOKEN, agents: "*" }],
  });
  const url = await listen(app.fetch);
  const cfo = await remoteSigner(url, SIGNER_TOKEN, "cfo");
  return { url, vault, cfo, dir };
}

/** One fake app per upstream service. */
export async function startUpstreams(state: { receiptsUp: boolean; alerts: unknown[]; events: unknown[]; payments: unknown[]; receipts: unknown[] }) {
  const fac = new Hono();
  fac.get("/health", (c) => c.json({ ok: true, network: `eip155:${CHAIN_ID}`, relayer: RELAYER, relayerGasWei: "100000000000000000" }));
  fac.get("/settlements/:id", (c) =>
    c.req.param("id") === "erc7710:0xabc"
      ? c.json({ id: "erc7710:0xabc", status: "settled", finality: "virtual", transaction: `0x${"ab".repeat(32)}`, explorerUrl: null, errorMessage: null })
      : c.json({ error: "No settlement with that id." }, 404),
  );
  const ven = new Hono();
  ven.get("/health", (c) => c.json({ ok: true }));
  ven.get("/", (c) =>
    c.json({
      vendors: (["marketdata", "webresearch", "translator", "shadydata"] as const).map((k) => ({
        name: AGENTS[k]!.name,
        agentId: String(AGENTS[k]!.agentId),
        payTo: AGENTS[k]!.wallet,
        // behind a path prefix, as on the hosted backend (edge proxy: /vendors/<vendor>/<resource>)
        resource: { url: `http://vendors.local/vendors/${k}/x`, method: "GET", price: "0.01", asset: "tUSD8", description: `${k} resource` },
      })),
    }),
  );
  const idx = new Hono();
  idx.get("/health", (c) => c.json({ ok: true }));
  idx.get("/events", (c) => {
    const after = Number(c.req.query("afterId") ?? 0);
    const items = (state.events as { id: number }[]).filter((e) => e.id > after);
    return c.json({ items, nextAfterId: items.at(-1)?.id ?? after });
  });
  idx.get("/payments", (c) => {
    const after = Number(c.req.query("afterId") ?? 0);
    const items = (state.payments as { id: number }[]).filter((e) => e.id > after);
    return c.json({ items, nextAfterId: items.at(-1)?.id ?? after });
  });
  const rec = new Hono();
  rec.use("*", async (c, next) => (state.receiptsUp ? next() : c.json({ error: "down" }, 503)));
  rec.get("/health", (c) => c.json({ ok: true }));
  rec.get("/receipts", (c) => {
    const after = Number(c.req.query("afterSeq") ?? 0);
    const items = (state.receipts as { seq: number }[]).filter((r) => r.seq > after);
    return c.json({ items, nextAfterSeq: items.at(-1)?.seq ?? after });
  });
  rec.get("/export.csv", (c) => c.body("receipt_id,status\r\nr1,verified\r\n", 200, { "content-type": "text/csv" }));
  const wt = new Hono();
  wt.get("/health", (c) => c.json({ ok: true }));
  wt.get("/alerts", (c) => (c.req.header("authorization") === `Bearer ${WT_TOKEN}` ? c.json(state.alerts) : c.json({ error: "no" }, 401)));
  wt.post("/events", async (c) => {
    if (c.req.header("authorization") !== `Bearer ${WT_TOKEN}`) return c.json({ error: "no" }, 401);
    state.events.push({ posted: await c.req.json() });
    return c.json({ accepted: true }, 202);
  });
  return {
    facilitator: await listen(fac.fetch),
    vendors: await listen(ven.fetch),
    indexer: await listen(idx.fetch),
    receipts: await listen(rec.fetch),
    watchtower: await listen(wt.fetch),
  };
}

export const hashOf = delegationHash;
export const randomHash = (s: string) => keccak256(toHex(s));
export { concat };
