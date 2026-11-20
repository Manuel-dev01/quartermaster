/**
 * Vault administration (offline; never over the API). Prints names and addresses only.
 *
 *   pnpm --filter @quartermaster/signer vault init
 *   pnpm --filter @quartermaster/signer vault generate research [--kernel-owner]
 *   pnpm --filter @quartermaster/signer vault import growth --qm qm-agent-growth     (.secrets/keystores/<qm> + .secrets/<qm>.pw)
 *   pnpm --filter @quartermaster/signer vault import cfo --keystore <path> --password-file <path> --kernel-owner
 *   pnpm --filter @quartermaster/signer vault list | remove <name> | kernel-owner <name> on|off
 *   pnpm --filter @quartermaster/signer vault token <out-file>                         (random API token, written to a file)
 *
 * Env: QM_SIGNER_MASTER_PASSWORD_FILE (required), QM_SIGNER_VAULT_DIR (default services/signer/vault).
 */
import { randomBytes } from "node:crypto";
import { existsSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { DEFAULT_VAULT_DIR, REPO } from "./config";
import { Vault } from "./vault";

const [cmd, ...rest] = process.argv.slice(2);
const flag = (n: string) => {
  const i = rest.indexOf(`--${n}`);
  return i >= 0 ? rest[i + 1] : undefined;
};
const has = (n: string) => rest.includes(`--${n}`);

async function main() {
  if (cmd === "token") {
    const out = rest[0];
    if (!out) throw new Error("usage: vault token <out-file>");
    if (existsSync(out)) throw new Error(`${out} already exists; not overwriting it.`);
    writeFileSync(out, `qmsig_${randomBytes(32).toString("hex")}\n`, { mode: 0o600 });
    console.log(`wrote a new API token to ${out}`);
    return;
  }
  const pw = process.env.QM_SIGNER_MASTER_PASSWORD_FILE;
  if (!pw) throw new Error("Set QM_SIGNER_MASTER_PASSWORD_FILE.");
  const vault = await Vault.openWithPasswordFile(process.env.QM_SIGNER_VAULT_DIR ?? DEFAULT_VAULT_DIR, pw);
  try {
    const name = rest[0];
    switch (cmd) {
      case "init":
      case "list":
        for (const a of vault.list()) console.log(`${a.name.padEnd(20)} ${a.address}  ${a.kernelOwner ? "kernel-owner" : "agent"}  ${a.source}`);
        if (!vault.list().length) console.log(`vault ready at ${vault.path} (no agents yet)`);
        break;
      case "generate": {
        if (!name) throw new Error("usage: vault generate <name> [--kernel-owner]");
        const a = vault.generate(name, { kernelOwner: has("kernel-owner") });
        console.log(`generated ${a.name} ${a.address}`);
        break;
      }
      case "import": {
        if (!name) throw new Error("usage: vault import <name> (--qm <qm-key> | --keystore <path> --password-file <path>) [--kernel-owner]");
        const qm = flag("qm");
        if (qm && !/^qm-[a-z0-9-]+$/.test(qm)) throw new Error(`Not a qm-* key name: ${qm}`);
        const ks = qm ? resolve(REPO, ".secrets/keystores", qm) : flag("keystore");
        const pf = qm ? resolve(REPO, ".secrets", `${qm}.pw`) : flag("password-file");
        if (!ks || !pf) throw new Error("Give --qm <name>, or both --keystore and --password-file.");
        const a = await vault.importKeystore(name, ks, pf, { kernelOwner: has("kernel-owner"), label: qm ?? name });
        console.log(`imported ${a.name} ${a.address}`);
        break;
      }
      case "remove":
        if (!name) throw new Error("usage: vault remove <name>");
        vault.remove(name);
        console.log(`removed ${name}`);
        break;
      case "kernel-owner":
        if (!name || !["on", "off"].includes(rest[1] ?? "")) throw new Error("usage: vault kernel-owner <name> on|off");
        vault.setKernelOwner(name, rest[1] === "on");
        console.log(`${name}: kernel-owner ${rest[1]}`);
        break;
      default:
        throw new Error("commands: init | list | generate | import | remove | kernel-owner | token");
    }
  } finally {
    vault.close();
  }
}

main().catch((e) => {
  console.error(e instanceof Error ? e.message : String(e));
  process.exit(1);
});
