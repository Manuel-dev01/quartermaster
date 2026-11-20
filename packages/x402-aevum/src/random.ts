/** Cryptographically secure random bytes via WebCrypto, which Node 22 and every browser provide as `globalThis.crypto`. */
export function randomBytes(length: number): Uint8Array {
  const out = new Uint8Array(length);
  globalThis.crypto.getRandomValues(out);
  return out;
}
