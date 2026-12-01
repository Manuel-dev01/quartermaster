# npm publish plan: `@quartermaster/sdk`, `@quartermaster/x402-aevum`, `@quartermaster/mcp`

A plan only: nothing has been changed or published. Publishing is the owner's step (CLAUDE.md), and the package
changes below are code changes for the package owners to make and test first.

## Where the packages are today

| | `@quartermaster/x402-aevum` | `@quartermaster/sdk` | `@quartermaster/mcp` |
|---|---|---|---|
| `version` | `0.0.0` | `0.0.0` | `0.0.0` |
| `private` | `true` | `true` | `true` |
| `exports` | `./src/index.ts`, `./browser` → `./src/browser.ts` (TypeScript source) | same shape | `./src/index.ts`; the binary is `src/main.ts` run through `tsx` |
| Build output | none (`tsconfig.base.json` has `noEmit: true`, `moduleResolution: "bundler"`, extensionless relative imports) | none | none |
| Workspace deps | none | `@quartermaster/x402-aevum` `workspace:*`; `@aevum-kit/aevum` `workspace:*` (**declared but not imported**) | `@quartermaster/sdk`, `@quartermaster/x402-aevum`, `@quartermaster/signer` (a private service) `workspace:*` |
| Cross-package source imports | none | none | `src/external.ts` loads `services/agents/src/approvals/store.ts` and `llm/{deepseek,extractor}.ts` **by relative URL at runtime** |
| README | yes | **no** (reference lives in [`docs/api/sdk.md`](../api/sdk.md)) | yes |
| `license` field | MIT | MIT | MIT |
| `repository`, `homepage`, `bugs`, `keywords`, `engines`, `files`, `types`, `sideEffects` | missing | missing | missing |
| Node-only APIs | `node:sqlite` (ledger), `node:fs` (root entry only; `./browser` is clean) | `castSigner` (`node:child_process`, root only); `deliverableUri` uses `Buffer` and is also exported from `./browser` | Node CLI |

## Decisions the owner makes first
1. **Scope.** `@quartermaster` must be an npm org you own. Check with `npm org ls quartermaster` / the npm website; if
   it's taken, pick another (e.g. `@qm-aevum/…`) and rename across the workspace (package names, imports,
   `tsconfig` paths, the MCP config default `module: "@quartermaster/signer/client"`).
2. **Version.** Start at `0.1.0`; testnet-only, API may change. Mark it in each README.
3. **What MCP ships with.** Either (a) publish a lean MCP (cast or remote signer, no hire queue, no extractor) and
   keep the agent-runtime integrations repo-only, or (b) publish the approvals store and extractor as their own small
   package (e.g. `@quartermaster/agents-core`). Option (a) is faster and safer for the deadline.

## Changes per package

### All three
- `"private": false`, a real `version`, and `"publishConfig": { "access": "public" }` (scoped packages default to
  restricted).
- **A build.** Either add `.js` extensions to every relative import and emit with `tsc` (`"module": "NodeNext"`,
  `"moduleResolution": "NodeNext"`, `"declaration": true`, `"outDir": "dist"`, a `tsconfig.build.json` per package
  that overrides `noEmit`), or bundle with **tsup** (ESM, `dts: true`, one entry per export). tsup avoids touching
  every import; record it in `NOTICE.md` (MIT) as a dev dependency.
- `exports` pointing at the build, with types first:
  ```json
  "exports": {
    ".": { "types": "./dist/index.d.ts", "import": "./dist/index.js" },
    "./browser": { "types": "./dist/browser.d.ts", "import": "./dist/browser.js" }
  },
  "files": ["dist", "README.md", "LICENSE"],
  "sideEffects": false,
  "engines": { "node": ">=22.5" }
  ```
  (`node:sqlite` needs Node 22.5+; it's still flagged experimental, so say so in the README.)
- Metadata: `"repository": { "type": "git", "url": "git+https://github.com/Manuel-dev01/quartermaster.git", "directory": "packages/<name>" }`,
  `homepage`, `bugs`, `keywords` (`x402`, `aevum`, `qday`, `erc-7710`, `erc-8004`, `kernel`, `eip-3009`, `mcp`), `author`.
- Copy the root `LICENSE` into each package (npm includes `LICENSE` from the package folder only), keeping the
  starter kit's MIT notice.
- `prepublishOnly`: `pnpm run build && pnpm run typecheck && pnpm test`.
- Replace `workspace:*` with real ranges: pnpm does this automatically on `pnpm publish`, which is why the publish
  must use `pnpm publish`, not `npm publish`.
- Pin peer-sensitive deps: `viem` as a **peerDependency** (`^2.57.0`) so apps don't get two copies; keep `zod` and
  `hono` as dependencies of x402-aevum.

### `@quartermaster/x402-aevum`
- Ready apart from the common changes. Its README already documents the API, behaviour and wire choices.
- Consider moving `hono` to an optional peer dependency (only `paywall` needs it) or a subpath export
  (`@quartermaster/x402-aevum/hono`), so browser and non-Hono users don't install it.
- The `deployments/44005.json` addresses are read by callers, not bundled. Ship a `deployments` subpath (a JSON copy of
  `deployments/44005.json`) so users don't need the repo.

### `@quartermaster/sdk`
- Remove the unused `@aevum-kit/aevum` dependency (the starter-kit helper package isn't published).
- Write `packages/sdk/README.md`: install, `createContext`, one example each for grant / redelegate / pay, a link to
  [`docs/api/sdk.md`](../api/sdk.md).
- Fix the description: it promises "receipts and CDK finality" and a "QDay createSessionKey() shim". Finality helpers
  live in x402-aevum (`zkevmFinality`) and the shim isn't built. Either build the shim or drop it from the description.
- `deliverableUri` (exported from `./browser`) uses `Buffer`; switch to `btoa`/`TextEncoder` or move it to the root
  entry.

### `@quartermaster/mcp`
- Add `"bin": { "quartermaster-mcp": "./dist/main.js" }` (`main.ts` already has the shebang), so users can run
  `npx @quartermaster/mcp --config …` instead of the `tsx` path in the README.
- Remove the runtime relative imports into `services/agents` (`src/external.ts`), per decision 3.
- `@quartermaster/signer` is a private service: publish its client (`src/client.ts`, no vault code) as part of the SDK
  or a tiny `@quartermaster/signer-client`, and change the config default `module`.
- README: replace the repo-path commands with `npx` ones and keep the fork walkthrough as "from source".

## Order and commands (owner runs them)
```bash
pnpm -r --filter "@quartermaster/x402-aevum" --filter "@quartermaster/sdk" --filter "@quartermaster/mcp" run build
pnpm -r --filter … test
# dry run first: inspect exactly what would be uploaded
pnpm --filter @quartermaster/x402-aevum publish --dry-run --no-git-checks
npm pack --dry-run --workspace … # or inside each package: npm pack, then tar -tzf the .tgz
# then, logged in to npm with 2FA:
pnpm --filter @quartermaster/x402-aevum publish --access public
pnpm --filter @quartermaster/sdk publish --access public
pnpm --filter @quartermaster/mcp publish --access public
```
Publish in dependency order (x402-aevum → sdk → mcp). Afterwards: a smoke test in a fresh folder
(`npm i @quartermaster/sdk viem`, run the README example against Aevum), add `npm i` lines to the root README and
the [Discord draft](discord-announcement.md), and log the versions in `DEVLOG.md`.

## Checklist before publishing
- [ ] gitleaks clean on the packed tarballs (`tar -xzf` into a temp folder, then `gitleaks dir`)
- [ ] no `.env`, keystores, `*.sqlite`, `data/`, `.local/` in any tarball (`files` allowlist)
- [ ] every dependency in `NOTICE.md`
- [ ] README per package with the testnet-only warning and the license
- [ ] versions tagged in git (`x402-aevum@0.1.0`, …) after the publish succeeds
