import { createPrivateKey, createPublicKey, sign, verify } from "node:crypto";
import { Pool } from "pg";

function base64url(value) {
  return Buffer.from(value).toString("base64url");
}

function canonical(value) {
  if (value === null || typeof value !== "object") {
    const encoded = JSON.stringify(value);
    if (encoded === undefined) throw new TypeError("Manifest contains a non-serializable value.");
    return encoded;
  }
  if (Array.isArray(value)) return "[" + value.map(canonical).join(",") + "]";
  return "{" + Object.keys(value).sort().map(key => JSON.stringify(key) + ":" + canonical(value[key])).join(",") + "}";
}

function validatePlayerId(value) {
  if (typeof value !== "string" || value.length < 1 || value.length > 128) {
    throw new TypeError("playerId must contain between 1 and 128 characters.");
  }
}

function validateKeyId(value) {
  if (typeof value !== "string" || !/^[a-zA-Z0-9._-]{1,64}$/.test(value)) {
    throw new TypeError("keyId must be 1-64 characters using letters, numbers, dot, underscore or hyphen.");
  }
}

function validatePublicKey(publicKeySpki) {
  if (typeof publicKeySpki !== "string" || !/^[a-zA-Z0-9_-]+$/.test(publicKeySpki)) {
    throw new TypeError("publicKeySpki must be a base64url-encoded Ed25519 SPKI key.");
  }
  let key;
  try {
    key = createPublicKey({
      key: Buffer.from(publicKeySpki, "base64url"),
      format: "der",
      type: "spki"
    });
  } catch {
    throw new TypeError("publicKeySpki is not a valid DER SubjectPublicKeyInfo key.");
  }
  if (key.asymmetricKeyType !== "ed25519") throw new TypeError("Only Ed25519 public keys are accepted.");
  return key;
}

export function createPostgresKeyManifestStore(
  connectionString,
  { privateKeyPkcs8, publicKeySpki, ssl = false, max = 10, now = Date.now, manifestTtlMs = 24 * 60 * 60 * 1000 } = {}
) {
  if (!connectionString) throw new Error("DATABASE_URL is required.");
  if (typeof privateKeyPkcs8 !== "string" || !privateKeyPkcs8) throw new Error("Manifest authority private key is not configured.");
  if (typeof publicKeySpki !== "string" || !publicKeySpki) throw new Error("Manifest authority public key is not configured.");
  if (!Number.isSafeInteger(manifestTtlMs) || manifestTtlMs < 60_000 || manifestTtlMs > 7 * 24 * 60 * 60 * 1000) {
    throw new RangeError("manifestTtlMs must be between one minute and seven days.");
  }
  const privateKey = createPrivateKey({
    key: Buffer.from(privateKeyPkcs8, "base64url"),
    format: "der",
    type: "pkcs8"
  });
  const publicKey = createPublicKey(privateKey);
  const configuredPublic = validatePublicKey(publicKeySpki);
  const actualPublicSpki = publicKey.export({ format: "der", type: "spki" });
  const configuredSpki = configuredPublic.export({ format: "der", type: "spki" });
  if (!actualPublicSpki.equals(configuredSpki)) throw new Error("Manifest authority public/private keys do not match.");
  if (privateKey.asymmetricKeyType !== "ed25519") throw new TypeError("Manifest authority must use Ed25519.");

  const pool = new Pool({
    connectionString,
    max,
    ...(ssl ? { ssl: { rejectUnauthorized: true } } : {})
  });

  async function ensureSchema() {
    await pool.query(`
      CREATE TABLE IF NOT EXISTS gamelink_key_manifests (
        player_id text PRIMARY KEY,
        sequence bigint NOT NULL,
        keys jsonb NOT NULL,
        revoked_key_ids jsonb NOT NULL,
        envelope jsonb NOT NULL,
        updated_at bigint NOT NULL
      )
    `);
  }

  function createEnvelope(playerId, sequence, keys, revokedKeyIds) {
    const issuedAt = now();
    const manifest = {
      version: 1,
      playerId,
      sequence,
      issuedAt,
      expiresAt: issuedAt + manifestTtlMs,
      keys: keys.map(entry => ({ keyId: entry.keyId, publicKeySpki: entry.publicKeySpki })),
      revokedKeyIds: [...revokedKeyIds].sort()
    };
    const signature = sign(null, Buffer.from(canonical(manifest)), privateKey);
    return { manifest, signature: base64url(signature) };
  }

  async function mutate(playerId, change) {
    validatePlayerId(playerId);
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      await client.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", ["key-manifest:" + playerId]);
      const loaded = await client.query(
        "SELECT sequence, keys, revoked_key_ids FROM gamelink_key_manifests WHERE player_id = $1 FOR UPDATE",
        [playerId]
      );
      const row = loaded.rows[0] ?? { sequence: 0, keys: [], revoked_key_ids: [] };
      const keys = Array.isArray(row.keys) ? row.keys : [];
      const revoked = Array.isArray(row.revoked_key_ids) ? row.revoked_key_ids : [];
      const changed = change(keys, revoked);
      if (!changed) {
        const existing = await client.query("SELECT envelope FROM gamelink_key_manifests WHERE player_id = $1", [playerId]);
        await client.query("COMMIT");
        return existing.rows[0]?.envelope ?? null;
      }
      const sequence = Number(row.sequence) + 1;
      if (!Number.isSafeInteger(sequence)) throw new RangeError("Key manifest sequence exhausted.");
      const envelope = createEnvelope(playerId, sequence, keys, revoked);
      await client.query(`
        INSERT INTO gamelink_key_manifests (player_id, sequence, keys, revoked_key_ids, envelope, updated_at)
        VALUES ($1, $2, $3::jsonb, $4::jsonb, $5::jsonb, $6)
        ON CONFLICT (player_id) DO UPDATE SET
          sequence = EXCLUDED.sequence,
          keys = EXCLUDED.keys,
          revoked_key_ids = EXCLUDED.revoked_key_ids,
          envelope = EXCLUDED.envelope,
          updated_at = EXCLUDED.updated_at
      `, [playerId, sequence, JSON.stringify(keys), JSON.stringify(revoked), JSON.stringify(envelope), now()]);
      await client.query("COMMIT");
      return envelope;
    } catch (error) {
      await client.query("ROLLBACK").catch(() => undefined);
      throw error;
    } finally {
      client.release();
    }
  }

  return {
    pool,
    ensureSchema,
    async publish(playerId, keyId, publicKeySpki, proof) {
      validatePlayerId(playerId);
      validateKeyId(keyId);
      const framePublicKey = validatePublicKey(publicKeySpki);
      if (typeof proof !== "string" || !/^[a-zA-Z0-9_-]+$/.test(proof)) {
        throw new TypeError("A base64url Ed25519 proof-of-possession signature is required.");
      }
      const challenge = Buffer.from("GameLink-Key-Registration\n" + playerId + "\n" + keyId + "\n" + publicKeySpki);
      if (!verify(null, challenge, framePublicKey, Buffer.from(proof, "base64url"))) {
        throw new Error("Public key proof-of-possession verification failed.");
      }
      return mutate(playerId, (keys, revoked) => {
        if (revoked.includes(keyId)) throw new Error("A revoked key ID cannot be reused.");
        const existing = keys.find(entry => entry.keyId === keyId);
        if (existing) {
          if (existing.publicKeySpki !== publicKeySpki) throw new Error("A key ID cannot be rebound to another public key.");
          return false;
        }
        if (keys.length >= 4) throw new RangeError("At most four active signing keys are allowed per player.");
        keys.push({ keyId, publicKeySpki });
        return true;
      });
    },
    async revoke(playerId, keyId) {
      validatePlayerId(playerId);
      validateKeyId(keyId);
      return mutate(playerId, (keys, revoked) => {
        const index = keys.findIndex(entry => entry.keyId === keyId);
        if (index === -1) {
          if (revoked.includes(keyId)) return false;
          throw new Error("Key ID is not active for this player.");
        }
        keys.splice(index, 1);
        revoked.push(keyId);
        return true;
      });
    },
    async get(playerId) {
      validatePlayerId(playerId);
      const result = await pool.query(
        "SELECT envelope FROM gamelink_key_manifests WHERE player_id = $1",
        [playerId]
      );
      const envelope = result.rows[0]?.envelope ?? null;
      if (!envelope) return null;
      if (envelope.manifest?.expiresAt > now()) return envelope;
      // Refresh expired manifests with a higher sequence so reconnecting clients
      // can recover without allowing a stale envelope to be replayed.
      return mutate(playerId, () => true);
    },
    async close() {
      await pool.end();
    }
  };
}
