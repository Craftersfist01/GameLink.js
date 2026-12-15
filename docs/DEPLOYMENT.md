# Backend deployment

The repository includes a Docker image and a Docker Compose reference stack for the Node.js backend, PostgreSQL and Redis.

## Start

1. Copy `.env.compose.example` to `.env`.
2. Replace every placeholder with a unique random secret. Use URL-safe hexadecimal values for `POSTGRES_PASSWORD` and `REDIS_PASSWORD` because they are embedded in connection URLs.
3. Set `ALLOWED_ORIGINS` to the exact HTTPS origins serving your game. Do not use wildcards.
4. Set `REPLICA_REGISTRY_SECRET` to a separate random secret of at least 32 bytes. Keep it only on trusted game/backend servers; never include it in browser code.
4. Start the stack:

```sh
docker compose up -d --build
docker compose ps
docker compose logs -f gamelink
```

The backend is bound to `127.0.0.1:8787` by default. Put a TLS-terminating reverse proxy in front of it and expose only HTTPS/WSS publicly. Change `GAMELINK_BIND_ADDRESS` only when you intentionally want to expose the listener on another interface. PostgreSQL and Redis are on an internal Compose network and have no published host ports.

## Required production work

This Compose file is a deployment starting point, not a complete highly available production platform.

- Configure a reverse proxy with valid certificates, WebSocket upgrade support, SSE streaming without response buffering, and suitable long-lived connection timeouts.
- Back up PostgreSQL and test restore procedures. Use managed or replicated PostgreSQL for availability requirements.
- Configure Redis persistence/replication and monitoring appropriate to your failure model. Redis Pub/Sub is ephemeral; it is not the durable source of truth.
- Configure coturn separately with REST shared-secret authentication, public UDP/TCP relay ports, firewall rules and TLS for `turns:` endpoints. Set `TURN_URLS` and `TURN_SHARED_SECRET` on the backend; never put the shared secret in browser code.
- Store secrets in a secret manager, rotate them, restrict access to the Docker host and keep images patched.
- Add external metrics, structured log collection, alerting, capacity limits and tested database/Redis recovery.
- Test real browsers and mobile devices across restrictive NATs, background suspension, reconnects and multi-instance failover.

The sample backend does not terminate TLS itself. Do not expose its plain HTTP/WebSocket listener directly to the public internet. The built-in health endpoint is a process check, not a complete dependency-readiness or synthetic gameplay check.

## CRDT replica stability

`ReplicaStabilityTracker` is a library primitive. In a multi-process deployment, the application must persist its exported snapshot in a trusted shared store and serialize membership/acknowledgement updates atomically. Do not create one independent in-memory tracker per backend instance and treat its stable vector as globally safe. Session tokens must be random, unguessable and issued by trusted server code. A replica that expires or loses local state must load a current full snapshot before participating in compaction again.


## Signed mesh frame keys

The SDK provides `Ed25519FrameKeyring` as a signing and verification helper. Generate a local key pair, publish its public SPKI value through an authenticated channel, and explicitly trust it on peers. Keep private keys in an OS/browser secure keystore where available. During rotation, distribute and trust the new key before switching senders, then revoke the old key. The keyring is not a PKI: account binding, authenticated distribution, revocation propagation, recovery and private-key storage remain application responsibilities.


For a public-facing deployment with automatic HTTPS via Caddy and an optional coturn profile, see the more complete [deploy/README.md](../deploy/README.md). The root-level Compose stack is intended as a minimal backend/PostgreSQL/Redis reference.


## Signed public-key manifests

Set matching `GAMELINK_MANIFEST_PRIVATE_KEY` and `GAMELINK_MANIFEST_PUBLIC_KEY` values in the backend secret environment to enable the PostgreSQL-backed manifest service. Values are base64url-encoded DER: PKCS#8 private key and SPKI public key. The server verifies that the pair matches during startup. Keep the private key in a secret manager and provide it only to trusted backend instances.

Authenticated endpoints:
- `POST /api/me/key-manifest` publishes a player's public key using JSON `{ "keyId": "...", "publicKeySpki": "...", "proof": "..." }`. The `proof` is an Ed25519 signature by that key over `GameLink-Key-Registration\n{playerId}\n{keyId}\n{publicKeySpki}`.
- `DELETE /api/me/key-manifest/:keyId` revokes one of that player's active keys.
- `GET /api/players/:playerId/key-manifest` returns the signed manifest.
- `GET /api/players/:playerId/key-manifest/events` streams updates; Redis Pub/Sub distributes updates across instances when configured.

Pin the authority public key in clients. Feed received envelopes to `SignedKeyManifestVerifier.apply()` and persist its exported anti-rollback/revocation state. The API authenticates player tokens; it does not replace account recovery, authorization policy or secure private-key storage.

## Replica leave lifecycle

The replica registry follows live signaling-room membership. A player can call `POST /api/games/:gameId/rooms/:roomId/replicas/register` after joining and `heartbeat` while connected using their player bearer token; the backend rejects registration/heartbeat unless that player is currently in the room. In a Redis deployment, membership is checked against the shared Redis room directory. The backend automatically removes all leases for that player when the signaling room emits a leave event. `POST /api/games/:gameId/rooms/:roomId/replicas/unregister` is also available for explicit device cleanup. The trusted game server must use `REPLICA_REGISTRY_SECRET` for `synchronized`, `acknowledge` and `stable-vector`; browser clients must never receive this secret. Mark synchronization only after the full CRDT snapshot has been durably applied, and derive watermarks from actual durable CRDT state.

## Encrypted off-site backup timer

See [monitoring and backup operations](../deploy/monitoring/README.md) for the age+rclone script and daily systemd timer. It is not enabled automatically: configure the encryption recipient and rclone remote, install the timer on the Docker host, then verify the first upload and a restore drill.
