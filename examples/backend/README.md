# GameLink Node.js backend

This is a runnable reference backend for the hybrid GameLink mode. It includes a WebSocket signaling host, optional coturn REST credentials, PostgreSQL-backed authoritative rooms and Redis-based multi-instance signaling.

## Requirements and startup

- Node.js 20+ recommended.
- PostgreSQL 14+ for authoritative HTTP operations.
- Redis 7+ for cross-instance signaling and shared rate limits.
- coturn with REST API shared-secret authentication for TURN relay.
- Run `npm install` at the repository root.

Copy `.env.example` to `.env`. At minimum configure:

- `GAMELINK_TOKEN_SECRET`: at least 32 random bytes.
- `ALLOWED_ORIGINS`: exact browser origins, comma-separated.
- `DATABASE_URL`: PostgreSQL connection string for authoritative snapshots and HTTP operations.

For multiple signaling instances, also configure `REDIS_URL`. For TURN, configure `TURN_URLS` and `TURN_SHARED_SECRET` (the same secret as coturn's `static-auth-secret`).

Run:

```sh
npm run start:backend
```

The default listener is `127.0.0.1:8787`. Health is exposed at `GET /health`; signaling upgrades use `/signaling`.

## Authentication

The sample accepts a compact token:

```
base64url(JSON.stringify({ sub: playerId, exp: unixSeconds, nbf?: unixSeconds }))
  + "."
  + base64url(HMAC-SHA256(encodedPayload, GAMELINK_TOKEN_SECRET))
```

Your trusted application backend must issue this token only after authenticating the player. The browser never receives the HMAC secret. The signaling join payload's client-supplied player ID is ignored.

## TURN / coturn

The server generates coturn REST credentials per verified player:

- Username: `<expiry-unix-seconds>:<playerId>`
- Password: Base64 HMAC-SHA1 of that username using `TURN_SHARED_SECRET`.
- Lifetime: `TURN_TTL_SECONDS` (default 600 seconds).

Use `coturn/turnserver.conf.example` as a starting point. Configure the same secret in coturn's `static-auth-secret` and the backend's `TURN_SHARED_SECRET`. Set the public TURN URLs in `TURN_URLS`. Never expose the shared secret to browsers or commit it. Open the configured UDP/TCP listener and relay port range in the firewall; use TLS and real certificates for `turns:` endpoints.

## PostgreSQL authoritative API

The backend automatically creates the `gamelink_authoritative_rooms` table when `DATABASE_URL` is configured. The equivalent DDL is in `schema.sql`.

Endpoints require `Authorization: Bearer <GameLink token>`:

- `GET /api/games/:gameId/rooms/:roomId/snapshot` — returns the current versioned snapshot.
- `POST /api/games/:gameId/rooms/:roomId/operations` — accepts JSON `{ "operationId": "...", "expectedVersion": 0, "action": { ... } }`.
- `GET /api/games/:gameId/rooms/:roomId/events` — authenticated Server-Sent Events stream. Sends an initial snapshot and newer versioned snapshots after accepted operations. The stream is room-scoped and limited to 100 subscribers per process.

The response includes the accepted/duplicate flag and the new snapshot. Reusing the same operation ID for the same authenticated player is idempotent within the retained operation window. Stale `expectedVersion` values return HTTP 409; rejected actions return HTTP 403.

The store uses a PostgreSQL transaction-scoped advisory lock around each room's load/reduce/save operation. That serializes writes to a room across separate backend processes. The default `game-rules.mjs` is an example counter game only. Set `GAME_RULES_MODULE` to your own absolute or working-directory-relative module exporting `createRoomDefinition({ gameId, roomId })`, which returns `initialState`, `authorize(playerId, action, state)` and `reduce(state, action, context)`. Put all game-specific validation and permissions in those trusted server-side callbacks.

## Redis multi-instance signaling

Set `REDIS_URL` on every signaling instance to enable the Redis adapter.

- Room membership and capacity are coordinated atomically in Redis.
- Server heartbeats lease room memberships; stale server entries are pruned on subsequent joins.
- Peer presence and offer/answer/ICE messages are distributed through Redis Pub/Sub.
- IP-based message/API rate limits use shared Redis counters.

Use a Redis deployment with authentication, network isolation, persistence/availability settings appropriate to your service, and TLS when crossing untrusted networks. Redis Pub/Sub is ephemeral: it is intended for live signaling, not durable game messages. If a target server is down, the client must reconnect and renegotiate. The adapter itself routes signaling between instances.

## Production deployment and security

- Put the HTTP and WebSocket listener behind a TLS-terminating reverse proxy and use HTTPS/WSS publicly. The sample server itself does not terminate TLS.
- Bind to a private interface; do not expose plain HTTP/WS on the public internet.
- Configure proxy forwarding and trusted client IP handling deliberately. This sample uses the direct TCP peer address and does not trust `X-Forwarded-For`.
- Restrict database and Redis network access; use least-privilege credentials and rotate secrets.
- Add monitoring, backups, alerting, capacity planning and real device/NAT tests.
- The example is not a managed service and does not provide matchmaking, lobby discovery or anti-cheat guarantees. Snapshot events are ephemeral notifications: clients should reconnect and fetch a fresh snapshot after disconnecting. Redis Pub/Sub distributes live events between active instances but is not a durable event log.


## PostgreSQL replica stability registry

The optional `replica-stability-store.mjs` adapter persists `ReplicaStabilityTracker` state in PostgreSQL and serializes each room's changes with a transaction-scoped advisory lock. Separate backend instances therefore share one membership and stable-vector view.

Import `createPostgresReplicaStabilityStore` from `./replica-stability-store.mjs`, call `ensureSchema()`, then use `register(gameId, roomId, replicaId)`, `markSynchronized(...)`, `heartbeat(...)`, `acknowledge(...)` and `getStableVector(...)`. Registration returns a random 256-bit bearer session token; the PostgreSQL adapter stores only its SHA-256 digest. Return the raw token only to the authenticated replica over HTTPS and require it for subsequent calls. Keep the token secret and bind replica IDs to the authenticated player in your application layer. The adapter does not expose unauthenticated HTTP routes or decide whether a player is allowed to join a room.

A replica must load and durably merge the current full snapshot before `markSynchronized`. Acknowledge only actor watermarks that are durably applied. Run lease renewal and acknowledgements from trusted server logic. Never accept arbitrary client-supplied watermarks without verifying them against your protocol.


## Replica stability API

When `DATABASE_URL` is configured, the backend starts the PostgreSQL replica registry and exposes these authenticated routes under `/api/games/:gameId/rooms/:roomId/replicas`:

| Method | Route | Purpose |
| --- | --- | --- |
| POST | `/register` | Register a device replica; returns a 256-bit `sessionId` and `requiresSnapshot: true`. |
| POST | `/heartbeat` | Renew the lease using `replicaId` and `sessionId`. |
| POST | `/synchronized` | Mark the replica ready after it has loaded the current full snapshot; send its applied actor watermarks. |
| POST | `/acknowledge` | Advance actor watermarks after those CRDT changes are durably merged. |
| GET | `/stable-vector` | Read the minimum watermark across all live synchronized replicas. |

Every route requires the normal player bearer token and the separate `X-GameLink-Replica-Registry-Key` service header. The stable-vector read requires both headers too. Configure `REPLICA_REGISTRY_SECRET` with at least 32 random bytes. This API is for trusted game/backend servers only; never send this service secret to browser clients. The backend namespaces replica IDs by a one-way hash of the authenticated player ID, so another player cannot renew or acknowledge the first player's session even if they know its client-side replica ID. Treat `sessionId` as a secret bearer credential and send it only over HTTPS. A newly registered or expired replica blocks compaction until it has loaded the current full snapshot and calls `/synchronized`.

Example registration:

```sh
curl -X POST "$API/api/games/demo/rooms/room-1/replicas/register" \
  -H "Authorization: Bearer $PLAYER_TOKEN" \
  -H "X-GameLink-Replica-Registry-Key: $REPLICA_REGISTRY_SECRET" \\
  -H "Content-Type: application/json" \
  -d '{"replicaId":"browser-installation-1"}'
```

The server cannot prove that a client-provided watermark reflects durable state. The game application must only call `/synchronized` and `/acknowledge` after validating and durably applying the corresponding CRDT state. Enforce room membership in your game authorization layer before issuing player tokens or allowing these calls.


The repository also includes `replica-stability-service-client.mjs`, a trusted-backend-only HTTP helper for marking durable full-snapshot synchronization, advancing verified actor watermarks and reading the stable vector. The browser-facing `ReplicaStabilityClient` handles only player-authenticated registration, heartbeat and unregister. Keep the service registry secret on the game backend. Follow [the lifecycle guide](../../docs/REPLICA-LIFECYCLE.md) for the required ordering and watermark safety contract.


### Room invite lifecycle

The Redis signaling adapter now persists the invite ID, expiry, secret hash, one-time flag, consumed state, revocation state and original room host. Its Lua admission script atomically consumes a one-time invite, so simultaneous joins on different signaling instances cannot both use it. Host revoke and rotation operations are checked against the original host identity in Redis. If you provide a custom `SignalingClusterAdapter`, implement the corresponding atomic invite admission and `revokeInvite` / `rotateInvite` methods before enabling one-time or revocable invites.
