# Draft: Discord announcement for Aevum builders (the owner posts this)

Where: the Builder Challenge channel (or #showcase / #dev if QDay prefers). Before posting:
- make the repo public, so the links resolve;
- check the facilitator is up: `curl -s https://backend-production-0fb17e65.up.railway.app/facilitator/supported`;
- top up the relayer if it's below 0.05 tQDAY ([DEPLOY §6](../DEPLOY.md#6-gas-and-token-top-ups));
- if the npm packages are published by then, swap the "from the repo" lines for `npm i …`.

Discord's limit is 2,000 characters per message, so it's split in two.

---

**Message 1**

> **Free x402 facilitator + ERC-8004 registries on Aevum testnet** 🛠️
>
> We built Quartermaster for the Builder Challenge and some of the infrastructure is reusable, so here it is for anyone
> building agent payments on Aevum (chain 44005):
>
> **x402 v2 facilitator** (`exact`, tUSD8, `eip155:44005`)
> `https://backend-production-0fb17e65.up.railway.app/facilitator`
> • `GET /supported` · `POST /verify` · `POST /settle` · `GET /settlements/:id`
> • `eip3009`: EOA payers **and** smart-account payers (Kernel v3.1 via ERC-1271, using tUSD8's bytes-signature overload)
> • `erc7710`: pay from a delegated budget (MetaMask Delegation Framework chain)
> • Idempotent: the EIP-3009 nonce is the key, replays never send a second tx; plain-language errors
> • We pay the gas. Testnet only, no SLA, please don't hammer it (60 req/min per payer).
>
> **ERC-8004 registries** (weren't on Aevum before)
> Identity `0x333Af68776cC483b461C13F76C61E757c912BE66`
> Reputation `0x5a26F5349f1290A6936d6b0738a8d2a0Bf9b74cc`
> Validation `0x34E13f83953bA96Ea8817Ee70b5950851EDf6fF9`
> Register your agent and bind its wallet with `setAgentWallet` (EIP-712 or ERC-1271 proof).

**Message 2**

> **Also deployed, free to use**
> • ERC-7710 DelegationManager installable as a **Kernel v3.1 executor** `0xD2cB139905fbe06fc8770905D8ba3d77D9e98008`, plus the stock caveat enforcers built for Shanghai (addresses in `deployments/44005.json`)
> • VerifiedPayeeRegistry `0x5F17c77491AfE84E7545b067CA211D1e45775F25`: O(1) "is this payee a verified ERC-8004 agent?" check
> • Demo x402 vendors to test against: `https://backend-production-0fb17e65.up.railway.app/vendors/`
>
> **Libraries** (MIT, from the repo for now): `@quartermaster/x402-aevum` (x402 client + Hono paywall + facilitator core), `@quartermaster/sdk` (delegated budgets), `@quartermaster/mcp` (MCP server so any agent can spend from a scoped budget).
> Docs: https://github.com/Manuel-dev01/quartermaster/tree/main/docs (facilitator API: `docs/api/facilitator.md`)
>
> **Gotchas we hit, in case they save you time:** QDay's bundler rejected our initCode UserOps and didn't bundle deployed-account ones (we relay `handleOps` ourselves; set the outer gas ≥ the op's limits or you get AA95), the Kernel meta-factory isn't deployed (`useMetaFactory: false`), and an erc7710 x402 header is ~14 KB at 3 links, so raise your server's header limit. Details in `docs/AEVUM_REFERENCE.md`.
>
> Try the whole thing with no wallet: https://quartermaster-console.vercel.app → Try it. Questions and bug reports welcome here or as GitHub issues 🙏

---

Character counts (approx.): message 1 ≈ 1,300, message 2 ≈ 1,450. Remove the emoji if the channel is formal.
