/**
 * @quartermaster/mcp: an MCP server exposing get_budget, list_vendors, pay_x402, delegate_budget, hire_agent and
 * report, scoped to one agent's delegation chain. Run it with src/main.ts; embed it with createQmServer.
 */
export const PACKAGE = "@quartermaster/mcp" as const;
export * from "./config";
export * from "./external";
export * from "./format";
export * from "./runtime";
export * from "./server";
export * from "./session";
export * from "./signers";
export * from "./tools";
export * from "./untrusted";
