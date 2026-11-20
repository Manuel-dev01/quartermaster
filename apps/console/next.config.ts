import type { NextConfig } from "next";

const config: NextConfig = {
  // Workspace packages ship TypeScript source. The console imports only their browser-safe entry points
  // (`@quartermaster/x402-aevum/browser`, `@quartermaster/sdk/browser`).
  transpilePackages: ["@quartermaster/api", "@quartermaster/x402-aevum", "@quartermaster/sdk"],
};

export default config;
