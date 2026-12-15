import test from "node:test";
import assert from "node:assert/strict";
import {
  ReplicaStabilityServiceClient,
  ReplicaStabilityServiceClientError
} from "./replica-stability-service-client.mjs";

const registrySecret = "server-only-registry-secret-with-at-least-32-bytes";

function response(value, status = 200) {
  return new Response(JSON.stringify(value), {
    status,
    headers: { "content-type": "application/json" }
  });
}

test("trusted service client marks durable sync, acknowledges progress and reads stable vector", async () => {
  const calls = [];
  const client = new ReplicaStabilityServiceClient({
    baseUrl: "https://api.example.test/",
    gameId: "game",
    roomId: "room",
    registrySecret,
    getPlayerToken: async () => "short-lived-player-token",
    fetcher: async (url, init) => {
      calls.push({ url: String(url), init });
      if (String(url).endsWith("/stable-vector")) return response({ stableVector: { actor: 8 } });
      return response({ accepted: true });
    }
  });

  await client.markSynchronized({
    replicaId: "device-a",
    sessionId: "session-secret-123456",
    acknowledged: { actor: 5 }
  });
  await client.acknowledge({
    replicaId: "device-a",
    sessionId: "session-secret-123456",
    acknowledged: { actor: 8 }
  });
  assert.deepEqual(await client.getStableVector(), { actor: 8 });
  assert.deepEqual(calls.map(call => call.url.split("/").at(-1)), ["synchronized", "acknowledge", "stable-vector"]);
  for (const call of calls) {
    const headers = call.init.headers;
    assert.equal(headers.Authorization, "Bearer short-lived-player-token");
    assert.equal(headers["X-GameLink-Replica-Registry-Key"], registrySecret);
  }
});

test("service client validates acknowledgement vectors before sending", async () => {
  const client = new ReplicaStabilityServiceClient({
    baseUrl: "https://api.example.test",
    gameId: "game",
    roomId: "room",
    registrySecret,
    getPlayerToken: () => "token",
    fetcher: async () => response({ accepted: true })
  });
  await assert.rejects(client.acknowledge({
    replicaId: "device-a",
    sessionId: "session-secret-123456",
    acknowledged: { actor: -1 }
  }), /non-negative safe integer/);
  await assert.rejects(client.markSynchronized({
    replicaId: "device-a",
    sessionId: "short",
    acknowledged: {}
  }), /required/);
  assert.throws(() => new ReplicaStabilityServiceClient({
    baseUrl: "https://api.example.test",
    gameId: "game",
    roomId: "room",
    registrySecret: "too-short",
    getPlayerToken: () => "token"
  }), /at least 32 bytes/);
});

test("service client preserves HTTP status and backend error messages", async () => {
  const client = new ReplicaStabilityServiceClient({
    baseUrl: "https://api.example.test",
    gameId: "game",
    roomId: "room",
    registrySecret,
    getPlayerToken: () => "token",
    fetcher: async () => response({ error: "service authentication failed" }, 403)
  });
  await assert.rejects(client.getStableVector(), error => {
    assert.ok(error instanceof ReplicaStabilityServiceClientError);
    assert.equal(error.status, 403);
    assert.match(error.message, /authentication failed/);
    return true;
  });
});
