const ED25519 = { name: "Ed25519" } as AlgorithmIdentifier;

function validKeyId(value: unknown): asserts value is string {
  if (typeof value !== "string" || !/^[a-zA-Z0-9._-]{1,64}$/.test(value)) {
    throw new TypeError("keyId must be 1-64 characters using letters, numbers, dot, underscore or hyphen.");
  }
}

function toBase64Url(bytes: Uint8Array): string {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

function toArrayBuffer(bytes: Uint8Array): ArrayBuffer {
  const buffer = new ArrayBuffer(bytes.byteLength);
  new Uint8Array(buffer).set(bytes);
  return buffer;
}

function fromBase64Url(value: string): Uint8Array {
  if (!/^[a-zA-Z0-9_-]+$/.test(value)) throw new TypeError("Invalid base64url key or signature.");
  const padded = value.replace(/-/g, "+").replace(/_/g, "/") + "=".repeat((4 - value.length % 4) % 4);
  const binary = atob(padded);
  return Uint8Array.from(binary, character => character.charCodeAt(0));
}

/**
 * Small Ed25519 key registry for MeshCrdtSync's signPayload/verifyPayload hooks.
 *
 * Trust keys only after authenticating their owner through your server or another
 * trusted channel. Distribute public keys out of band; never accept a public key
 * supplied by the peer whose frame you are verifying. Rotate by trusting a new
 * key ID, updating the owner's signed key manifest, then revoking the old ID.
 *
 * The private CryptoKey is non-extractable when generated here. Persist it using
 * a platform secure keystore or regenerate identity after losing it.
 */
export class Ed25519FrameKeyring {
  private readonly trustedKeys = new Map<string, Map<string, CryptoKey>>();

  private constructor(
    readonly localPlayerId: string,
    readonly localKeyId: string,
    private readonly privateKey: CryptoKey,
    private readonly publicKey: CryptoKey
  ) {
    this.trustKey(localPlayerId, localKeyId, publicKey);
  }

  static async generate(
    localPlayerId: string,
    localKeyId: string
  ): Promise<{ keyring: Ed25519FrameKeyring; publicKeySpki: string }> {
    if (!globalThis.crypto?.subtle) throw new Error("WebCrypto is required for Ed25519 frame signing.");
    if (typeof localPlayerId !== "string" || localPlayerId.length < 1 || localPlayerId.length > 128) {
      throw new TypeError("localPlayerId must contain between 1 and 128 characters.");
    }
    validKeyId(localKeyId);
    const pair = await globalThis.crypto.subtle.generateKey(ED25519, false, ["sign", "verify"]) as CryptoKeyPair;
    const keyring = new Ed25519FrameKeyring(localPlayerId, localKeyId, pair.privateKey, pair.publicKey);
    return { keyring, publicKeySpki: await keyring.exportPublicKey() };
  }

  /** Export only the public key in base64url-encoded SubjectPublicKeyInfo format. */
  async exportPublicKey(): Promise<string> {
    const encoded = await globalThis.crypto.subtle.exportKey("spki", this.publicKey);
    return toBase64Url(new Uint8Array(encoded));
  }

  /** Import and trust a public key after validating its owner out of band. */
  async trustPublicKey(playerId: string, keyId: string, publicKeySpki: string): Promise<void> {
    if (typeof playerId !== "string" || playerId.length < 1 || playerId.length > 128) {
      throw new TypeError("playerId must contain between 1 and 128 characters.");
    }
    validKeyId(keyId);
    const bytes = fromBase64Url(publicKeySpki);
    const key = await globalThis.crypto.subtle.importKey("spki", toArrayBuffer(bytes), ED25519, true, ["verify"]);
    this.trustKey(playerId, keyId, key);
  }

  /**
   * Replace one player's trusted key set atomically from authenticated manifest state.
   * Existing keys not present in the new set are removed.
   */
  async replaceTrustedPublicKeys(
    playerId: string,
    entries: Array<{ keyId: string; publicKeySpki: string }>
  ): Promise<void> {
    if (typeof playerId !== "string" || playerId.length < 1 || playerId.length > 128) {
      throw new TypeError("playerId must contain between 1 and 128 characters.");
    }
    if (!Array.isArray(entries) || entries.length > 4) {
      throw new RangeError("Trusted public key set must contain at most four keys.");
    }
    const imported = new Map<string, CryptoKey>();
    for (const entry of entries) {
      if (!entry || typeof entry !== "object") throw new TypeError("Invalid trusted public key entry.");
      validKeyId(entry.keyId);
      if (imported.has(entry.keyId)) throw new TypeError("Duplicate trusted key ID.");
      if (typeof entry.publicKeySpki !== "string" || entry.publicKeySpki.length > 2048) {
        throw new TypeError("Trusted public key must be a bounded base64url SPKI string.");
      }
      const bytes = fromBase64Url(entry.publicKeySpki);
      const key = await globalThis.crypto.subtle.importKey("spki", toArrayBuffer(bytes), ED25519, true, ["verify"]);
      imported.set(entry.keyId, key);
    }
    if (imported.size === 0) this.trustedKeys.delete(playerId);
    else this.trustedKeys.set(playerId, imported);
  }

  /** Trust an already imported Ed25519 public key from a trusted source. */
  trustKey(playerId: string, keyId: string, publicKey: CryptoKey): void {
    if (typeof playerId !== "string" || playerId.length < 1 || playerId.length > 128) {
      throw new TypeError("playerId must contain between 1 and 128 characters.");
    }
    validKeyId(keyId);
    if (publicKey.type !== "public" || publicKey.algorithm.name !== "Ed25519"
      || !publicKey.usages.includes("verify")) {
      throw new TypeError("Trusted frame key must be an Ed25519 public key with verify usage.");
    }
    let keys = this.trustedKeys.get(playerId);
    if (!keys) {
      keys = new Map();
      this.trustedKeys.set(playerId, keys);
    }
    keys.set(keyId, publicKey);
  }

  /** Revoke one key ID. Other keys for the same player remain trusted. */
  revokeKey(playerId: string, keyId: string): boolean {
    const keys = this.trustedKeys.get(playerId);
    if (!keys) return false;
    const removed = keys.delete(keyId);
    if (keys.size === 0) this.trustedKeys.delete(playerId);
    return removed;
  }

  /** Signature envelope includes the key ID, allowing overlap during rotation. */
  async signPayload(canonicalPayload: string): Promise<string> {
    if (typeof canonicalPayload !== "string") throw new TypeError("canonicalPayload must be a string.");
    const signature = await globalThis.crypto.subtle.sign(
      ED25519, this.privateKey, new TextEncoder().encode(this.localKeyId + "\n" + canonicalPayload)
    );
    return this.localKeyId + "." + toBase64Url(new Uint8Array(signature));
  }

  /** Suitable directly as MeshCrdtSyncOptions.verifyPayload. */
  async verifyPayload(playerId: string, canonicalPayload: string, envelope: string): Promise<boolean> {
    if (typeof playerId !== "string" || typeof canonicalPayload !== "string" || typeof envelope !== "string") return false;
    const separator = envelope.lastIndexOf(".");
    if (separator <= 0 || separator === envelope.length - 1) return false;
    const keyId = envelope.slice(0, separator);
    const encodedSignature = envelope.slice(separator + 1);
    if (!/^[a-zA-Z0-9._-]{1,64}$/.test(keyId)) return false;
    const key = this.trustedKeys.get(playerId)?.get(keyId);
    if (!key) return false;
    try {
      const signature = fromBase64Url(encodedSignature);
      return await globalThis.crypto.subtle.verify(
        ED25519, key, toArrayBuffer(signature), new TextEncoder().encode(keyId + "\n" + canonicalPayload)
      );
    } catch {
      return false;
    }
  }
}
