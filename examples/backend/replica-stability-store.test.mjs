import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { createPostgresReplicaStabilityStore } from "./replica-stability-store.mjs";

const databaseUrl = process.env.TEST_DATABASE_URL;

test("PostgreSQL replica stability store serializes leases and acknowledgements across instances", {
  skip: !databaseUrl
}, async () => {
  let now = 1_000;
  const gameId = "test-" + randomUUID();
  const roomId = "room-" + randomUUID();
  const options = { leaseMs: 100, now: () => now };
  const first = createPostgresReplicaStabilityStore(databaseUrl, options);
  const second = createPostgresReplicaStabilityStore(databaseUrl, options);
  try {
    await first.ensureSchema();
    await second.ensureSchema();

    const [a, b] = await Promise.all([
      first.register(gameId, roomId, "replica-a"),
      second.register(gameId, roomId, "replica-b")
    ]);
    assert.equal(a.requiresSnapshot, true);
    assert.equal(b.requiresSnapshot, true);
    assert.equal(a.sessionId.length, 43);
    assert.equal(b.sessionId.length, 43);
    assert.notEqual(a.sessionId, b.sessionId);

    const stored = await first.pool.query(
      "SELECT snapshot::text FROM gamelink_replica_stability WHERE game_id = $1 AND room_id = $2",
      [gameId, roomId]
    );
    assert.equal(stored.rowCount, 1);
    assert.equal(stored.rows[0].snapshot.includes(a.sessionId), false);
    assert.equal(stored.rows[0].snapshot.includes(b.sessionId), false);

    await first.markSynchronized(gameId, roomId, "replica-a", a.sessionId, { "actor-a": 5 });
    assert.deepEqual(Object.fromEntries(Object.entries(await second.getStableVector(gameId, roomId))), {});
    await second.markSynchronized(gameId, roomId, "replica-b", b.sessionId, { "actor-a": 3 });
    assert.deepEqual(Object.fromEntries(Object.entries(await first.getStableVector(gameId, roomId))), { "actor-a": 3 });

    await second.acknowledge(gameId, roomId, "replica-b", b.sessionId, { "actor-a": 6 });
    assert.deepEqual(Object.fromEntries(Object.entries(await first.getStableVector(gameId, roomId))), { "actor-a": 5 });

    now = 1_101;
    assert.deepEqual((await first.expire(gameId, roomId)).sort(), ["replica-a", "replica-b"]);
    await assert.rejects(
      first.heartbeat(gameId, roomId, "replica-a", a.sessionId),
      /missing, expired or fenced/
    );

    const returned = await second.register(gameId, roomId, "replica-a");
    await assert.rejects(
      second.acknowledge(gameId, roomId, "replica-a", returned.sessionId, { "actor-a": 99 }),
      /full snapshot/
    );
  } finally {
    await Promise.all([first.close(), second.close()]);
  }
});
