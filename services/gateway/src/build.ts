/** Wires the gateway from its config (used by main.ts and the fork tests). */
import { getAddress, type Address, type PublicClient } from "viem";
import { approvalsDbPath } from "../../agents/src/approvals/path.js";
import { defaultPolicy } from "../../agents/src/runtime/org.js";
import { createDeepSeekClient } from "@quartermaster/agents";
import { createGatewayApp } from "./app";
import { ApprovalStore, ApprovalsService } from "./approvals";
import { makeContext } from "./chain";
import { REPO, type GatewayConfig } from "./config";
import { InfoService } from "./info";
import { Labels } from "./labels";
import { FacilitatorObserver } from "./observer";
import type { ChatClient } from "./policy";
import { PurposeBook } from "./purposes";
import { revokeByFor, revokedTxOf } from "./revoke";
import { ReceiptsService } from "./receipts";
import { Registry } from "./registry";
import { RunManager, defaultCommands, type RunsDeps } from "./runs";
import { SandboxService } from "./sandbox";
import { SetupService } from "./setup";
import { signerHub } from "./signers";
import { TreeService } from "./tree";

export type Log = (e: { level: string; msg: string; [k: string]: unknown }) => void;

export interface BuildOptions {
  client?: PublicClient;
  llm?: ChatClient;
  runCommand?: RunsDeps["command"];
  log?: Log;
  /** Background loops (escrow sweep, facilitator observer); off in unit tests. */
  loops?: boolean;
}

export async function buildGateway(cfg: GatewayConfig, o: BuildOptions = {}) {
  const log: Log = o.log ?? (() => {});
  const ctx = await makeContext(cfg.rpcUrl, cfg.deploymentsFile, cfg.rpcTimeoutMs, o.client);
  if (ctx.chainId !== 44005 && ctx.chainId !== 440050) throw new Error(`${cfg.rpcUrl} is chain ${ctx.chainId}, not Aevum (44005) or its fork (440050).`);
  // Only Aevum (44005) has a block explorer; on the local fork every explorer link is null (Org.explorerNote says why).
  const explorer: string | null = ctx.chainId === 44005 ? cfg.explorerTx : null;
  const registry = new Registry(cfg.dbPath);
  const labels = new Labels();
  labels.set(cfg.treasury, "Treasury");
  labels.loadAgentsFile(cfg.agentsFile);
  if (cfg.addressesFile) labels.loadAddressesFile(cfg.addressesFile);
  for (const [a, l] of Object.entries(cfg.labels)) labels.set(a, l, true);
  const signers = signerHub({ url: cfg.signerUrl, token: cfg.signerToken, names: { cfo: cfg.keys.cfo, guardian: cfg.keys.guardian, ops: cfg.keys.ops, issuer: cfg.keys.issuer } });
  const pretty: Record<string, string> = { [cfg.keys.cfo]: "CFO", [cfg.keys.guardian]: "Guardian", [cfg.keys.ops]: "Ops relayer", [cfg.keys.issuer]: "Sandbox issuer", growth: "Growth agent", research: "Research agent", translator: "Translator agent" };
  void signers.list().then((ks) => ks.forEach((k) => labels.set(k.address, pretty[k.name] ?? k.name)));
  void fetch(`${cfg.facilitatorUrl}/health`, { signal: AbortSignal.timeout(5_000) })
    .then((r) => r.json() as Promise<{ relayer?: string }>)
    .then((h) => h.relayer && labels.set(h.relayer, "Facilitator relayer"))
    .catch(() => undefined);

  const payeePolicy = defaultPolicy().payee;
  let store: ApprovalStore | undefined;
  try {
    store = new ApprovalStore(cfg.approvalsDb ?? approvalsDbPath(ctx.chainId));
  } catch (e) {
    log({ level: "warn", msg: "approvals queue unavailable", err: e instanceof Error ? e.message : String(e) });
  }
  let tree: TreeService;
  // the sandbox issuer (the delegate of its root grant), once the sandbox is set up; the sandbox is built below
  const sandboxRef: { s?: SandboxService } = {};
  const sandboxIssuer = () => {
    try {
      return sandboxRef.s?.loadRoot().delegation.delegate;
    } catch {
      return undefined;
    }
  };
  const approvals = store
    ? new ApprovalsService({
        ctx,
        treasury: cfg.treasury,
        store,
        signers,
        registry,
        labels,
        payeePolicy,
        live: cfg.live,
        escrowGraceMs: cfg.escrowGraceMs,
        approveWaitMs: cfg.approveWaitMs,
        explorerTx: explorer,
        onChange: () => tree?.invalidate(),
        log: (msg, extra) => log({ level: "info", msg, ...extra }),
      })
    : undefined;
  tree = new TreeService({
    ctx,
    registry,
    labels,
    treasury: cfg.treasury,
    indexerUrl: cfg.indexerUrl,
    approvalGrants: approvals ? () => approvals.grants() : undefined,
    treasuries: () => registry.setupKernels().map((k) => k.kernel),
    revokeBy: (delegator) => revokeByFor(delegator, cfg.treasury, sandboxIssuer()),
    revokedTx: (hash) => revokedTxOf(registry, hash),
    cacheMs: cfg.treeCacheMs,
    hideAfterSeconds: cfg.treeHideAfterSeconds,
    log: (msg, extra) => log({ level: "warn", msg, ...extra }),
  });
  const runRef: { m?: RunManager } = {};
  const purposes = new PurposeBook({ registry, approvalPurposes: approvals ? () => approvals.purposesByGrant() : undefined, runNote: (tx) => runRef.m?.noteForTx(tx) });
  const receipts = new ReceiptsService({ receiptsUrl: cfg.receiptsUrl, indexerUrl: cfg.indexerUrl, labels, explorerTx: explorer, purposes: (rs) => purposes.describe(rs) });
  const info = new InfoService({
    ctx,
    treasury: cfg.treasury,
    labels,
    signers,
    payeePolicy,
    deploymentsFile: cfg.deploymentsFile,
    agentsFile: cfg.agentsFile,
    facilitatorUrl: cfg.facilitatorUrl,
    facilitatorPublicUrl: cfg.facilitatorPublicUrl,
    vendorsUrl: cfg.vendorsUrl,
    indexerUrl: cfg.indexerUrl,
    receiptsUrl: cfg.receiptsUrl,
    watchtowerUrl: cfg.watchtowerUrl,
    watchtowerToken: cfg.watchtowerToken,
    explorerTx: explorer,
    cfoAddress: cfg.cfoAddress,
    guardianAddress: cfg.guardianAddress,
  });
  const reserved = () => labels.entries().map(([a]) => getAddress(a));
  // visitor treasuries made by the setup wizard (the tree follows them too)
  const visitorLabel = (k: Address) => labels.set(k, `Visitor treasury ${k.slice(0, 6)}…${k.slice(-4)}`);
  for (const k of registry.setupKernels()) visitorLabel(k.kernel);
  const sandbox = new SandboxService({ ctx, treasury: cfg.treasury, registry, signers, cfg: cfg.sandbox, vendorsUrl: cfg.vendorsPublicUrl, facilitatorUrl: cfg.facilitatorPublicUrl, reserved, onIssued: () => tree.invalidate() });
  sandboxRef.s = sandbox;
  try {
    sandbox.loadRoot(); // puts the issuer's root in the tree from the start
  } catch {
    log({ level: "warn", msg: "the judge sandbox has no root grant yet (scripts/sandbox-bootstrap.ts)" });
  }
  const setup = new SetupService({ ctx, registry, signers, live: cfg.live, explorerTx: explorer, perIpPerHour: cfg.setupPerIpPerHour, globalPerHour: cfg.setupGlobalPerHour, onGrant: (k) => (visitorLabel(k), tree.invalidate()) });
  const runs = new RunManager({
    command: o.runCommand ?? defaultCommands({ repo: REPO, env: process.env, live: cfg.live, chainId: ctx.chainId, showcaseArgs: cfg.showcaseArgs, redteamArgs: cfg.redteamArgs }),
    cooldownSeconds: cfg.runCooldownSeconds,
    timeoutSeconds: cfg.runTimeoutSeconds,
    explorerTx: explorer,
  });
  runRef.m = runs;
  const llm = o.llm ?? (cfg.deepseekApiKey ? (createDeepSeekClient(cfg.deepseekApiKey) as unknown as ChatClient) : undefined);
  const app = createGatewayApp({
    chainId: ctx.chainId,
    live: cfg.live,
    adminTokens: cfg.adminTokens,
    corsOrigins: cfg.corsOrigins,
    trustProxy: cfg.trustProxy,
    trustedHops: cfg.trustedHops,
    info,
    tree,
    receipts,
    approvals,
    killDeps: { ctx, treasury: cfg.treasury, signers, live: cfg.live, explorerTx: explorer, onDone: () => tree.invalidate() },
    resetDeps: { ctx, treasury: cfg.treasury, signers, live: cfg.live, explorerTx: explorer, onDone: () => tree.invalidate() },
    revokeDeps: { ctx, treasury: cfg.treasury, registry, signers, live: cfg.live, explorerTx: explorer, issuer: () => sandboxIssuer(), resync: () => tree.syncSources(), onDone: () => tree.invalidate() },
    purposes,
    labels,
    policy: { llm, ctx, registry },
    policyPerIpPerHour: cfg.policyPerIpPerHour,
    publicShowcase: cfg.publicShowcase,
    sandbox,
    setup,
    runs,
    registry,
    log,
  });

  const timers: NodeJS.Timeout[] = [];
  let observer: FacilitatorObserver | undefined;
  if (o.loops !== false) {
    if (approvals) timers.push(setInterval(() => approvals.sweep(), 10_000));
    if (cfg.facilitatorDb && cfg.watchtowerUrl && cfg.watchtowerToken) {
      observer = new FacilitatorObserver({ facilitatorDb: cfg.facilitatorDb, watchtowerUrl: cfg.watchtowerUrl, watchtowerToken: cfg.watchtowerToken, registry, log: (msg, extra) => log({ level: "warn", msg, ...extra }) });
      let busy = false;
      timers.push(
        setInterval(() => {
          if (busy) return;
          busy = true;
          observer!
            .tick()
            .then((n) => n && log({ level: "info", msg: "forwarded facilitator failures to the watchtower", n }))
            .catch((e: unknown) => log({ level: "warn", msg: "facilitator observer", err: e instanceof Error ? e.message : String(e) }))
            .finally(() => (busy = false));
        }, cfg.observePollMs),
      );
    }
  }
  const close = () => {
    for (const t of timers) clearInterval(t);
    runs.stopAll();
    observer?.close();
    store?.close();
    registry.close();
  };
  return { app, ctx, registry, labels, signers, tree, receipts, info, approvals, sandbox, setup, runs, close };
}
