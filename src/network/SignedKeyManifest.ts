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

export interface SignedKeyManifestVerifierState {
  version: 1;
  players: Record<string, {
    sequence: number;
    revokedKeyIds: string[];
    /** Active public keys are required to restore verification after a restart. */
    trustedKeys?: SignedKeyManifestEntry[];
  }>;
}

function toBase64Url(bytes: Uint8Array): string {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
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
  if (value === null || typeof value !== "object") {
    const encoded = JSON.stringify(value);
    if (encoded === undefined) throw new TypeError("Manifest contains a non-serializable value.");
    return encoded;
  }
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
  if (!Array.isArray(manifest.keys) || manifest.keys.length > 4 || !Array.isArray(manifest.revokedKeyIds)) {
    throw new TypeError("Manifest keys and revokedKeyIds must be arrays; at most four active keys are allowed.");
  }
  const ids = new Set<string>();
  for (const entry of manifest.keys) {
    if (!entry || typeof entry.keyId !== "string" || !/^[a-zA-Z0-9._-]{1,64}$/.test(entry.keyId)
      || typeof entry.publicKeySpki !== "string" || !entry.publicKeySpki || entry.publicKeySpki.length > 2048) {
      throw new TypeError("Invalid manifest key entry.");
    }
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
  private constructor(
    private readonly privateKey: CryptoKey,
    readonly publicKeySpki: string,
    /** Provision this value once into a server-side secret manager, then discard it. */
    readonly provisioningPrivateKeyPkcs8: string
  ) {}

  static async generate(): Promise<SignedKeyManifestAuthority> {
    if (!globalThis.crypto?.subtle) throw new Error("WebCrypto is required for signed key manifests.");
    const pair = await crypto.subtle.generateKey({ name: "Ed25519" }, true, ["sign", "verify"]) as CryptoKeyPair;
    const [spki, pkcs8] = await Promise.all([
      crypto.subtle.exportKey("spki", pair.publicKey),
      crypto.subtle.exportKey("pkcs8", pair.privateKey)
    ]);
    const privateKey = await crypto.subtle.importKey("pkcs8", pkcs8, { name: "Ed25519" }, false, ["sign"]);
    return new SignedKeyManifestAuthority(
      privateKey,
      toBase64Url(new Uint8Array(spki)),
      toBase64Url(new Uint8Array(pkcs8))
    );
  }

  /** Rehydrate a signer from a PKCS#8 secret stored by the application. */
  static async importPrivateKey(pkcs8Base64Url: string, publicKeySpki: string): Promise<SignedKeyManifestAuthority> {
    if (!globalThis.crypto?.subtle) throw new Error("WebCrypto is required for signed key manifests.");
    const privateBytes = fromBase64Url(pkcs8Base64Url);
    const publicBytes = fromBase64Url(publicKeySpki);
    const privateKey = await crypto.subtle.importKey(
      "pkcs8", toArrayBuffer(privateBytes), { name: "Ed25519" }, false, ["sign"]
    );
    const publicKey = await crypto.subtle.importKey(
      "spki", toArrayBuffer(publicBytes), { name: "Ed25519" }, false, ["verify"]
    );
    const challenge = crypto.getRandomValues(new Uint8Array(32));
    const signature = await crypto.subtle.sign({ name: "Ed25519" }, privateKey, challenge);
    if (!await crypto.subtle.verify({ name: "Ed25519" }, publicKey, signature, challenge)) {
      throw new Error("Manifest signing private key does not match the pinned public key.");
    }
    return new SignedKeyManifestAuthority(privateKey, publicKeySpki, pkcs8Base64Url);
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
  private readonly trustedKeysByPlayer = new Map<string, SignedKeyManifestEntry[]>();
  private readonly legacyRehydrationSequence = new Map<string, number>();
  private applyTail: Promise<void> = Promise.resolve();
  private constructor(private readonly authorityKey: CryptoKey, private readonly keyring: Ed25519FrameKeyring) {}

  static async create(authorityPublicKeySpki: string, keyring: Ed25519FrameKeyring): Promise<SignedKeyManifestVerifier> {
    if (!globalThis.crypto?.subtle) throw new Error("WebCrypto is required for signed key manifests.");
    const authorityKey = await crypto.subtle.importKey(
      "spki", toArrayBuffer(fromBase64Url(authorityPublicKeySpki)), { name: "Ed25519" }, false, ["verify"]
    );
    return new SignedKeyManifestVerifier(authorityKey, keyring);
  }

  /** Export anti-rollback and revocation state for durable application storage. */
  exportState(): SignedKeyManifestVerifierState {
    const players: SignedKeyManifestVerifierState["players"] = {};
    for (const [playerId, sequence] of this.lastSequence) {
      players[playerId] = {
        sequence,
        revokedKeyIds: [...(this.revokedByPlayer.get(playerId) ?? new Set<string>())].sort(),
        ...(this.legacyRehydrationSequence.has(playerId)
          ? {}
          : { trustedKeys: (this.trustedKeysByPlayer.get(playerId) ?? []).map(entry => ({ ...entry })) })
      };
    }
    return { version: 1, players };
  }

  /**
   * Restore trusted manifest history before accepting new manifests after restart.
   * Active public keys are restored as well as anti-rollback and revocation state.
   */
  async restoreState(state: SignedKeyManifestVerifierState): Promise<void> {
    if (!state || state.version !== 1 || !state.players || typeof state.players !== "object" || Array.isArray(state.players)) {
      throw new TypeError("Invalid key manifest verifier state.");
    }
    const restored: Array<{
      playerId: string;
      sequence: number;
      revoked: Set<string>;
      trustedKeys: SignedKeyManifestEntry[];
      legacy: boolean;
    }> = [];
    for (const [playerId, record] of Object.entries(state.players)) {
      if (!playerId || playerId.length > 128 || !record || !Number.isSafeInteger(record.sequence)
        || record.sequence < 0 || !Array.isArray(record.revokedKeyIds)) {
        throw new TypeError("Invalid key manifest verifier player state.");
      }
      const revoked = new Set<string>();
      for (const keyId of record.revokedKeyIds) {
        if (typeof keyId !== "string" || !/^[a-zA-Z0-9._-]{1,64}$/.test(keyId) || revoked.has(keyId)) {
          throw new TypeError("Invalid revoked key ID in verifier state.");
        }
        revoked.add(keyId);
      }
      const legacy = record.trustedKeys === undefined;
      const trustedKeys = record.trustedKeys ?? [];
      if (!Array.isArray(trustedKeys) || trustedKeys.length > 4) {
        throw new TypeError("Invalid trusted key set in verifier state.");
      }
      const keyIds = new Set<string>();
      for (const entry of trustedKeys) {
        if (!entry || typeof entry.keyId !== "string" || !/^[a-zA-Z0-9._-]{1,64}$/.test(entry.keyId)
          || typeof entry.publicKeySpki !== "string" || entry.publicKeySpki.length > 2048
          || !/^[a-zA-Z0-9_-]+$/.test(entry.publicKeySpki)
          || keyIds.has(entry.keyId) || revoked.has(entry.keyId)) {
          throw new TypeError("Invalid or revoked trusted key in verifier state.");
        }
        keyIds.add(entry.keyId);
      }
      restored.push({
        playerId,
        sequence: record.sequence,
        revoked,
        trustedKeys: trustedKeys.map(entry => ({ ...entry })),
        legacy
      });
    }

    // Import each player's complete key set before committing verifier history.
    for (const player of restored) {
      await this.keyring.replaceTrustedPublicKeys(player.playerId, player.trustedKeys);
      for (const keyId of player.revoked) this.keyring.revokeKey(player.playerId, keyId);
    }
    this.lastSequence.clear();
    this.revokedByPlayer.clear();
    this.trustedKeysByPlayer.clear();
    this.legacyRehydrationSequence.clear();
    for (const player of restored) {
      this.lastSequence.set(player.playerId, player.sequence);
      this.revokedByPlayer.set(player.playerId, player.revoked);
      this.trustedKeysByPlayer.set(player.playerId, player.trustedKeys);
      // Version-1 states created before active keys were persisted can accept the
      // current signed manifest once to rehydrate keys without resetting sequence.
      if (player.legacy) this.legacyRehydrationSequence.set(player.playerId, player.sequence);
    }
  }

  async apply(envelope: SignedKeyManifestEnvelope, now = Date.now()): Promise<void> {
    const task = this.applyTail.then(() => this.applySerial(envelope, now));
    this.applyTail = task.catch(() => undefined);
    return task;
  }

  private async applySerial(envelope: SignedKeyManifestEnvelope, now: number): Promise<void> {
    if (!envelope || typeof envelope.signature !== "string") throw new TypeError("Invalid signed manifest envelope.");
    const manifest = envelope.manifest;
    validateManifest(manifest);
    if (!Number.isSafeInteger(now) || now < 0) throw new TypeError("now must be a non-negative safe integer.");
    if (manifest.issuedAt > now + 60_000 || manifest.expiresAt <= now) throw new Error("Key manifest is not currently valid.");
    const previous = this.lastSequence.get(manifest.playerId) ?? -1;
    const legacyRehydration = this.legacyRehydrationSequence.get(manifest.playerId);
    if (manifest.sequence <= previous && !(legacyRehydration === manifest.sequence)) {
      throw new Error("Key manifest replay or rollback detected.");
    }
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
    this.trustedKeysByPlayer.set(manifest.playerId, manifest.keys.map(entry => ({ ...entry })));
    this.legacyRehydrationSequence.delete(manifest.playerId);
    this.lastSequence.set(manifest.playerId, manifest.sequence);
  }
}
