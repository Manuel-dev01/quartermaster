/**
 * @quartermaster/signer: the isolated signer for agent delegate keys. Envelope-encrypted vault, a pre-sign policy that
 * mirrors the on-chain caveats, a loopback API, and `remoteSigner()` (the SDK's DelegateSigner) for agent runtimes.
 */
export const PACKAGE = "@quartermaster/signer" as const;
export * from "./vault";
export * from "./policy";
export * from "./store";
export * from "./reporter";
export * from "./app";
export * from "./client";
export * from "./txpolicy";
export { readSignerConfig, readPolicies, parsePolicies, buildContext, delegationVerifier, budgetFrom, discoverRedeemer, type SignerConfig } from "./config";
