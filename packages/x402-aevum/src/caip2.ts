/** CAIP-2 chain ids (`namespace:reference`), as x402 v2 uses them for `network`. */

export type Caip2 = `${string}:${string}`;
export type Eip155Network = `eip155:${number}`;

const CAIP2_RE = /^([-a-z0-9]{3,8}):([-_a-zA-Z0-9]{1,32})$/;

export function isCaip2(value: string): value is Caip2 {
  return CAIP2_RE.test(value);
}

export function parseCaip2(value: string): { namespace: string; reference: string } {
  const m = CAIP2_RE.exec(value);
  if (!m) throw new Error(`"${value}" is not a CAIP-2 network id (expected namespace:reference, e.g. eip155:44005).`);
  return { namespace: m[1]!, reference: m[2]! };
}

/** `eip155:<chainId>` for an EVM chain. */
export function toEip155(chainId: number | bigint): Eip155Network {
  const id = Number(chainId);
  if (!Number.isSafeInteger(id) || id <= 0) throw new Error(`Invalid EVM chain id: ${String(chainId)}`);
  return `eip155:${id}`;
}

/** The chain id of an `eip155:*` network, or an error for anything else. */
export function chainIdFromCaip2(value: string): number {
  const { namespace, reference } = parseCaip2(value);
  if (namespace !== "eip155") throw new Error(`Network ${value} is not an EVM (eip155) network.`);
  if (!/^[1-9][0-9]*$/.test(reference)) throw new Error(`Network ${value} has an invalid chain id.`);
  return Number(reference);
}

/** Does a CAIP-2 pattern such as `eip155:*` match a network? */
export function caip2Matches(pattern: string, network: string): boolean {
  if (pattern === network) return true;
  if (pattern.endsWith(":*")) return network.startsWith(pattern.slice(0, -1));
  return false;
}
