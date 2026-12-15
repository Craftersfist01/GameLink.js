import { Ed25519FrameKeyring } from "./Ed25519FrameKeyring";

export interface SignedKeyManifestEntry {
  keyId: string;
  publicKeySpki: string;
}

export interface SignedKeyManifest {
  version: 1;
  playerId: string;
  sequence: number;
  issuedAt: number;
  expiresAt: number;
  keys: SignedKeyManifestEntry[];
  revokedKeyIds: string[];
}

export interface SignedKeyManifestEnvelope {
  manifest: SignedKeyManifest;
  signature: string;
}

function toBase64Url(bytes: Uint8Array): string {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\\+/g, "-").replace(/\\//g, "_").replace(/=+$/g, "");
}

function fromBase64Url(value: string): Uint8Array {
  if (!/^[a-zA-Z0-9_-]+$/.test(value)) throw new TypeError("Invalid base64url value.");
  const padded = value.replace(/-/g, "+").replace(/_/g, "/") + "=".repeat((4 - value.length % 4) % 4);
  return Uint8Array.from(atob(padded), character => character.charCodeAt(0));
}

function toArrayBuffer(bytes: Uint8Array): ArrayBuffer {
  const buffer = new ArrayBuffer(bytes.byteLength);
  new Uint8Array(buffer).set(bytes);
  return buffer;
}

function canonical(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return "[" + value.map(canonical).join(",") + "]";
  const record = value as Record<string, unknown>;
  return "{" + Object.keys(record).sort().map(key => JSON.stringify(key) + ":" + canonical(record[key])).join(",") + "}";
}

function validateManifest(manifest: SignedKeyManifest): void {
  if (!manifest || manifest.version !== 1) throw new TypeError("Unsupported key manifest version.");
  if (typeof manifest.playerId !== "string" || !manifest.playerId || manifest.playerId.length > 128) {
    throw new TypeError("Invalid manifest playerId.");
  }
  for (const [name, value] of [["sequence", manifest.sequence], ["issuedAt", manifest.issuedAt], ["expiresAt", manifest.expiresAt]] as const) {
    if (!Number.isSafeInteger(value) || value < 0) throw new TypeError(`Invalid manifest ${name}.`);
  }
  if (manifest.expiresAt <= manifest.issuedAt) throw new TypeError("Manifest expiry must be after issue time.");
  if (!Array.isArray(manifest.keys) || !Array.isArray(manifest.revokedKeyIds)) throw new TypeError("Manifest keys and revokedKeyIds must be arrays.");
  const ids = new Set<string>();
  for (const entry of manifest.keys) {
    if (!entry || typeof entry.keyId !== "string" || !/^[a-zA-Z0-9._-]{1,64}$/.test(entry.keyId)
      || typeof entry.publicKeySpki !== "string" || !entry.publicKeySpki) throw new TypeError("Invalid manifest key entry.");
    if (ids.has(entry.keyId)) throw new TypeError("Duplicate key ID in manifest.");
    ids.add(entry.keyId);
  }
  const revoked = new Set<string>();
  for (const keyId of manifest.revokedKeyIds) {
    if (typeof keyId !== "string" || !/^[a-zA-Z0-9._-]{1,64}$/.test(keyId)) throw new TypeError("Invalid revoked key ID.");
    if (revoked.has(keyId) || ids.has(keyId)) throw new TypeError("Duplicate or simultaneously trusted and revoked key ID.");
    revoked.add(keyId);
  }
}

/**
 * Server-side signer for key manifests. Keep its private CryptoKey in a server
 * secret store; never ship it to browsers. The public key is pinned by clients.
 */
export class SignedKeyManifestAuthority {
  private constructor(private readonly privateKey: CryptoKey, readonly publicKeySpki: string) {}

  static async generate(): Promise<SignedKeyManifestAuthority> {
    if (!globalThis.crypto?.subtle) throw new Error("WebCrypto is required for signed key manifests.");
    const pair = await crypto.subtle.generateKey({ name: "Ed25519" }, false, ["sign", "verify"]) as CryptoKeyPair;
    const spki = await crypto.subtle.exportKey("spki", pair.publicKey);
    return new SignedKeyManifestAuthority(pair.privateKey, toBase64Url(new Uint8Array(spki)));
  }

  async sign(manifest: SignedKeyManifest): Promise<SignedKeyManifestEnvelope> {
    validateManifest(manifest);
    const bytes = new TextEncoder().encode(canonical(manifest));
    const signature = await crypto.subtle.sign({ name: "Ed25519" }, this.privateKey, bytes);
    return { manifest, signature: toBase64Url(new Uint8Array(signature)) };
  }
}

/**
 * Client-side verifier for manifests delivered by an authenticated application
 * service. Pin the authority key out of band. Sequence checks prevent rollback;
 * revoked IDs cannot be reintroduced by later manifests handled by this instance.
 */
export class SignedKeyManifestVerifier {
  private readonly lastSequence = new Map<string, number>();
  private readonly revokedByPlayer = new Map<string, Set<string>>();
  private constructor(private readonly authorityKey: CryptoKey, private readonly keyring: Ed25519FrameKeyring) {}

  static async create(authorityPublicKeySpki: string, keyring: Ed25519FrameKeyring): Promise<SignedKeyManifestVerifier> {
    if (!globalThis.crypto?.subtle) throw new Error("WebCrypto is required for signed key manifests.");
    const authorityKey = await crypto.subtle.importKey(
      "spki", toArrayBuffer(fromBase64Url(authorityPublicKeySpki)), { name: "Ed25519" }, false, ["verify"]
    );
    return new SignedKeyManifestVerifier(authorityKey, keyring);
  }

  async apply(envelope: SignedKeyManifestEnvelope, now = Date.now()): Promise<void> {
    if (!envelope || typeof envelope.signature !== "string") throw new TypeError("Invalid signed manifest envelope.");
    const manifest = envelope.manifest;
    validateManifest(manifest);
    if (!Number.isSafeInteger(now) || now < 0) throw new TypeError("now must be a non-negative safe integer.");
    if (manifest.issuedAt > now + 60_000 || manifest.expiresAt <= now) throw new Error("Key manifest is not currently valid.");
    const previous = this.lastSequence.get(manifest.playerId) ?? -1;
    if (manifest.sequence <= previous) throw new Error("Key manifest replay or rollback detected.");
    const revoked = this.revokedByPlayer.get(manifest.playerId) ?? new Set<string>();
    for (const entry of manifest.keys) {
      if (revoked.has(entry.keyId)) throw new Error("A revoked key ID cannot be trusted again.");
    }
    const signature = fromBase64Url(envelope.signature);
    const valid = await crypto.subtle.verify(
      { name: "Ed25519" }, this.authorityKey, toArrayBuffer(signature),
      new TextEncoder().encode(canonical(manifest))
    );
    if (!valid) throw new Error("Key manifest signature verification failed.");

    // Import every key before mutating the live keyring, avoiding partial application.
    const imported: Array<{ keyId: string; key: CryptoKey }> = [];
    for (const entry of manifest.keys) {
      const key = await crypto.subtle.importKey(
        "spki", toArrayBuffer(fromBase64Url(entry.publicKeySpki)), { name: "Ed25519" }, true, ["verify"]
      );
      imported.push({ keyId: entry.keyId, key });
    }
    for (const entry of imported) this.keyring.trustKey(manifest.playerId, entry.keyId, entry.key);
    for (const keyId of manifest.revokedKeyIds) {
      this.keyring.revokeKey(manifest.playerId, keyId);
      revoked.add(keyId);
    }
    this.revokedByPlayer.set(manifest.playerId, revoked);
    this.lastSequence.set(manifest.playerId, manifest.sequence);
  }
}
