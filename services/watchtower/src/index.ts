/**
 * @quartermaster/watchtower: counts denied payment attempts (signer, agents, facilitator) and, at N within a window,
 * quarantines the agent (or trips the delegation) on BreakerRegistry as the guardian; alerts over signed webhooks.
 */
export const PACKAGE = "@quartermaster/watchtower" as const;
export * from "./events";
export * from "./rules";
export * from "./guardian";
export * from "./alerts";
export * from "./watchtower";
export * from "./app";
export { readWatchtowerConfig, loadGuardianKey, type WatchtowerConfig } from "./config";
