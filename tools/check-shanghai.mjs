#!/usr/bin/env node
// From Aevum Starter Kit (MIT, PQA Labs). Quartermaster change: `--include <prefix>` (repeatable)
// also checks artifacts compiled from other source prefixes, such as third-party code under lib/.
//
// Fails if any contract compiled from contracts/src uses an opcode Aevum (Shanghai EVM) doesn't have.
// Usage: node tools/check-shanghai.mjs [contracts/out] [--include lib/delegation-framework/src/ ...]
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";

const CANCUN_ONLY = { 0x49: "BLOBHASH", 0x4a: "BLOBBASEFEE", 0x5c: "TLOAD", 0x5d: "TSTORE", 0x5e: "MCOPY" };
const args = process.argv.slice(2);
const prefixes = ["src/"];
let outDir = "contracts/out";
for (let i = 0; i < args.length; i++) {
  if (args[i] === "--include") prefixes.push(args[++i]);
  else outDir = args[i];
}

function* artifacts(dir) {
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) yield* artifacts(p);
    else if (name.endsWith(".json")) yield p;
  }
}

// Walk real instructions, skipping PUSH data and the trailing CBOR metadata.
// `end` limits the walk (used for creation code, see below).
function findBad(hex, endOverride) {
  const code = Buffer.from(hex.replace(/^0x/, ""), "hex");
  if (code.length === 0) return [];
  const metaLen = code.length >= 2 ? code.readUInt16BE(code.length - 2) + 2 : 0;
  const end = endOverride ?? (metaLen < code.length ? code.length - metaLen : code.length);
  const bad = [];
  // Bytes after a terminating instruction are unreachable until the next JUMPDEST. Solidity puts data
  // there (via-IR constant sections), which upstream read as opcodes: a false TLOAD in the ERC-8004
  // IdentityRegistry's data section after its only INVALID.
  let dead = false;
  for (let i = 0; i < end; i++) {
    const op = code[i];
    if (dead) {
      if (op !== JUMPDEST) continue;
      dead = false;
    }
    if (CANCUN_ONLY[op]) bad.push(`${CANCUN_ONLY[op]} at byte ${i}`);
    if (TERMINATORS.has(op)) dead = true;
    if (op >= 0x60 && op <= 0x7f) i += op - 0x5f;
  }
  return bad;
}

const JUMPDEST = 0x5b;
// STOP, JUMP, RETURN, REVERT, INVALID, SELFDESTRUCT
const TERMINATORS = new Set([0x00, 0x56, 0xf3, 0xfd, 0xfe, 0xff]);
// solc refuses tload/tstore/mcopy below cancun, so a pre-cancun build of source can't contain them.
const PRE_CANCUN = new Set(["homestead", "tangerineWhistle", "spuriousDragon", "byzantium", "constantinople",
  "petersburg", "istanbul", "berlin", "london", "paris", "shanghai"]);

let checked = 0;
let failed = 0;
const seen = new Set();
for (const file of artifacts(outDir)) {
  const a = JSON.parse(readFileSync(file, "utf8"));
  const source = Object.keys(a.metadata?.settings?.compilationTarget ?? {})[0] ?? "";
  // Normalise "../../contracts/lib/x/src/Y.sol" style paths so --include lib/x/src/ matches.
  const normalised = source.replace(/^(\.\.\/)+/, "").replace(/^contracts\//, "");
  if (!prefixes.some((p) => source.startsWith(p) || normalised.startsWith(p))) continue;
  seen.add(source);
  const evmVersion = a.metadata?.settings?.evmVersion;
  if (evmVersion && !PRE_CANCUN.has(evmVersion)) {
    failed++;
    console.error(`✗ ${source}: compiled for evmVersion "${evmVersion}" (Aevum is shanghai)`);
  }
  const runtimeHex = (a.deployedBytecode?.object ?? "").replace(/^0x/, "");
  for (const [kind, hex] of [["runtime", a.deployedBytecode?.object], ["creation", a.bytecode?.object]]) {
    if (!hex || hex === "0x") continue;
    checked++;
    // Creation code = init code + runtime code (+ its metadata) + sometimes trailing data. Upstream walked
    // the whole blob and could read that trailing data as opcodes (seen on MetaMask's DelegationManager:
    // a false TSTORE in its last 32 bytes). The runtime is checked on its own, so for creation code only
    // walk the init code in front of the embedded runtime when we can find it.
    let end;
    if (kind === "creation" && runtimeHex.length >= 128) {
      const at = hex.replace(/^0x/, "").indexOf(runtimeHex.slice(0, 128));
      if (at > 0 && at % 2 === 0) end = at / 2;
    }
    const bad = findBad(hex, end);
    if (bad.length) {
      failed++;
      console.error(`✗ ${source} (${kind}): ${bad.join(", ")}`);
    }
  }
}
if (checked === 0) {
  console.error(`No artifacts from ${prefixes.join(", ")} found in ${outDir}. Run \`forge build\` first.`);
  process.exit(1);
}
if (failed) {
  console.error("\nThese opcodes don't exist on Aevum. Set evm_version = \"shanghai\" in foundry.toml.");
  process.exit(1);
}
console.log(`✓ ${checked} bytecode blobs from ${seen.size} source files checked: Shanghai-safe.`);
