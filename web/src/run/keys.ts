// A NEAR ed25519 key pair made in the browser with WebCrypto (no library): the private key goes into
// the downloaded .env.swarm, only the public key is sent anywhere.

const ALPHABET = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
export function base58(bytes: Uint8Array): string {
  let n = 0n;
  for (const b of bytes) n = n * 256n + BigInt(b);
  let out = "";
  while (n > 0n) {
    out = ALPHABET[Number(n % 58n)] + out;
    n /= 58n;
  }
  for (const b of bytes) {
    if (b !== 0) break;
    out = "1" + out;
  }
  return out;
}

/** True when this browser can make Ed25519 keys (recent Chrome, Firefox, Safari). */
export async function canMakeKeys(): Promise<boolean> {
  try {
    await crypto.subtle.generateKey({ name: "Ed25519" } as AlgorithmIdentifier, true, ["sign", "verify"]);
    return true;
  } catch {
    return false;
  }
}

/** NEAR's formats: "ed25519:" + base58(seed ‖ public) for the secret, "ed25519:" + base58(public). */
export async function makeNearKey(): Promise<{ secretKey: string; publicKey: string }> {
  const kp = (await crypto.subtle.generateKey({ name: "Ed25519" } as AlgorithmIdentifier, true, ["sign", "verify"])) as CryptoKeyPair;
  const pkcs8 = new Uint8Array(await crypto.subtle.exportKey("pkcs8", kp.privateKey));
  const pub = new Uint8Array(await crypto.subtle.exportKey("raw", kp.publicKey));
  const seed = pkcs8.slice(pkcs8.length - 32); // PKCS#8 for Ed25519 ends with the 32-byte seed
  const secret = new Uint8Array(64);
  secret.set(seed);
  secret.set(pub, 32);
  return { secretKey: `ed25519:${base58(secret)}`, publicKey: `ed25519:${base58(pub)}` };
}
