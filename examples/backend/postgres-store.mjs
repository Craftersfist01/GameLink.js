import { Pool } from "pg";

/**
 * PostgreSQL snapshot store. withRoomLock() holds a transaction-scoped advisory
 * lock across load -> reduce -> save, so separate API instances cannot apply
 * operations against stale snapshots for the same room.
 */
export function createPostgresRoomStore(connectionString, { max = 10, ssl = false } = {}) {
  if (!connectionString) throw new Error("DATABASE_URL is required.");
  const pool = new Pool({
    connectionString,
    max,
    ...(ssl ? { ssl: { rejectUnauthorized: true } } : {})
  });

  async function ensureSchema() {
    await pool.query(`
      CREATE TABLE IF NOT EXISTS gamelink_authoritative_rooms (
        room_id text PRIMARY KEY,
        version bigint NOT NULL CHECK (version >= 0),
        state jsonb NOT NULL,
        updated_at bigint NOT NULL,
        recent_operations jsonb NOT NULL DEFAULT '[]'::jsonb
      )
    `);
  }

  async function loadWith(client, roomId) {
    const result = await client.query(
      "SELECT room_id, version::text, state, updated_at::text, recent_operations FROM gamelink_authoritative_rooms WHERE room_id = $1",
      [roomId]
    );
    if (result.rowCount === 0) return undefined;
    const row = result.rows[0];
    return {
      roomId: row.room_id,
      version: Number(row.version),
      state: row.state,
      updatedAt: Number(row.updated_at),
      recentOperations: row.recent_operations
    };
  }

  async function saveWith(client, snapshot) {
    await client.query(`
      INSERT INTO gamelink_authoritative_rooms (room_id, version, state, updated_at, recent_operations)
      VALUES ($1, $2, $3::jsonb, $4, $5::jsonb)
      ON CONFLICT (room_id) DO UPDATE SET
        version = EXCLUDED.version,
        state = EXCLUDED.state,
        updated_at = EXCLUDED.updated_at,
        recent_operations = EXCLUDED.recent_operations
    `, [
      snapshot.roomId,
      snapshot.version,
      JSON.stringify(snapshot.state),
      snapshot.updatedAt,
      JSON.stringify(snapshot.recentOperations)
    ]);
  }

  return {
    pool,
    ensureSchema,
    async load(roomId) {
      return loadWith(pool, roomId);
    },
    async save(snapshot) {
      const client = await pool.connect();
      try {
        await client.query("BEGIN");
        await saveWith(client, snapshot);
        await client.query("COMMIT");
      } catch (error) {
        await client.query("ROLLBACK").catch(() => undefined);
        throw error;
      } finally {
        client.release();
      }
    },
    async withRoomLock(roomId, operation) {
      const client = await pool.connect();
      try {
        await client.query("BEGIN");
        await client.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [roomId]);
        const transactionStore = {
          load: id => loadWith(client, id),
          save: snapshot => saveWith(client, snapshot)
        };
        const result = await operation(transactionStore);
        await client.query("COMMIT");
        return result;
      } catch (error) {
        await client.query("ROLLBACK").catch(() => undefined);
        throw error;
      } finally {
        client.release();
      }
    },
    async close() {
      await pool.end();
    }
  };
}
