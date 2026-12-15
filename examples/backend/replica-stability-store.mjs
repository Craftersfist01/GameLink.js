import { createHash, randomBytes } from "node:crypto";
import { Pool } from "pg";
import { ReplicaStabilityTracker } from "../../dist/gamelink.js";

/**
 * PostgreSQL-backed, cross-process replica membership and stability registry.
 * Every mutation reloads and saves the tracker under a transaction-scoped
 * advisory lock, so independent backend instances cannot overwrite each other.
 *
 * Call these methods only after authenticating the player and authorizing the
 * requested game/room/replica scope. Session tokens are bearer credentials.
 */
export function createPostgresReplicaStabilityStore(
  connectionString,
  { max = 10, ssl = false, leaseMs = 45_000, maxReplicas = 128, now = Date.now } = {}
) {
  if (!connectionString) throw new Error("DATABASE_URL is required.");
  const pool = new Pool({
    connectionString,
    max,
    ...(ssl ? { ssl: { rejectUnauthorized: true } } : {})
  });

  function sessionDigest(sessionId) {
    if (typeof sessionId !== "string" || sessionId.length < 16 || sessionId.length > 256) {
      throw new TypeError("sessionId must contain between 16 and 256 characters.");
    }
    return createHash("sha256").update(sessionId).digest("hex");
  }

  async function ensureSchema() {
    await pool.query(`
      CREATE TABLE IF NOT EXISTS gamelink_replica_stability (
        game_id text NOT NULL,
        room_id text NOT NULL,
        snapshot jsonb NOT NULL,
        updated_at bigint NOT NULL,
        PRIMARY KEY (game_id, room_id)
      )
    `);
  }

  async function withTracker(gameId, roomId, operation) {
    if (typeof gameId !== "string" || gameId.length < 1 || gameId.length > 128
      || typeof roomId !== "string" || roomId.length < 1 || roomId.length > 128) {
      throw new TypeError("gameId and roomId must contain between 1 and 128 characters.");
    }
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      const lockKey = JSON.stringify([gameId, roomId]);
      await client.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [lockKey]);
      const loaded = await client.query(
        "SELECT snapshot FROM gamelink_replica_stability WHERE game_id = $1 AND room_id = $2 FOR UPDATE",
        [gameId, roomId]
      );
      const tracker = new ReplicaStabilityTracker(gameId, roomId, { leaseMs, maxReplicas, now });
      if (loaded.rowCount > 0) tracker.restore(loaded.rows[0].snapshot);
      const result = await operation(tracker);
      await client.query(`
        INSERT INTO gamelink_replica_stability (game_id, room_id, snapshot, updated_at)
        VALUES ($1, $2, $3::jsonb, $4)
        ON CONFLICT (game_id, room_id) DO UPDATE SET
          snapshot = EXCLUDED.snapshot,
          updated_at = EXCLUDED.updated_at
      `, [gameId, roomId, JSON.stringify(tracker.exportSnapshot()), now()]);
      await client.query("COMMIT");
      return result;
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
    async register(gameId, roomId, replicaId) {
      const sessionId = randomBytes(32).toString("base64url");
      const registration = await withTracker(gameId, roomId, tracker => tracker.register(replicaId, sessionDigest(sessionId)));
      return { ...registration, sessionId };
    },
    unregisterOwner(gameId, roomId, replicaIdPrefix) {
      return withTracker(gameId, roomId, tracker => tracker.unregisterOwner(replicaIdPrefix));
    },
    unregister(gameId, roomId, replicaId, sessionId) {
      return withTracker(gameId, roomId, tracker => tracker.unregister(replicaId, sessionDigest(sessionId)));
    },
    heartbeat(gameId, roomId, replicaId, sessionId) {
      return withTracker(gameId, roomId, tracker => tracker.heartbeat(replicaId, sessionDigest(sessionId)));
    },
    markSynchronized(gameId, roomId, replicaId, sessionId, acknowledged) {
      return withTracker(gameId, roomId, tracker => {
        tracker.markSynchronized(replicaId, sessionDigest(sessionId), acknowledged);
        return tracker.exportSnapshot();
      });
    },
    acknowledge(gameId, roomId, replicaId, sessionId, acknowledged) {
      return withTracker(gameId, roomId, tracker => {
        tracker.acknowledge(replicaId, sessionDigest(sessionId), acknowledged);
        return tracker.exportSnapshot();
      });
    },
    getStableVector(gameId, roomId) {
      return withTracker(gameId, roomId, tracker => tracker.getStableVector());
    },
    expire(gameId, roomId) {
      return withTracker(gameId, roomId, tracker => tracker.expire());
    },
    async close() {
      await pool.end();
    }
  };
}
