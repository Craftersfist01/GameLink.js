# GameLink implementation status

This document distinguishes implemented SDK/reference-backend capabilities from operational work that still requires application code or infrastructure.

## Implemented in the repository

- Browser-local database abstractions with memory and IndexedDB adapters.
- WebRTC peer connections, reliable/unreliable data channels, bounded ACK/retry handling and a persistent reliable outbox.
- Reconnect manager for application-supplied signaling callbacks.
- State-based G-Counter and OR-Set CRDTs, mesh gossip, optional Ed25519 frame signing plus authority-signed key manifests with expiry, sequence/rollback checks, durable verifier-state export/restore, rotation and revocation, peer authorization, bounded state and relay paths.
- IndexedDB-backed CRDT snapshot persistence.
- Leased replica membership, session fencing, full-snapshot synchronization gates, acknowledgement vectors and stable-vector calculation through `ReplicaStabilityTracker`; the PostgreSQL adapter serializes cross-process updates and stores only hashed replica session tokens. The reference backend exposes server-to-server authenticated replica lifecycle endpoints.
- `MeshCrdtSync.compactStableSets()` to gate OR-Set tombstone compaction on the minimum watermark of all live synchronized replicas.
- Typed game services (chat, teams, turn manager, timer and scoreboard).
- Reference Node.js signaling backend, HMAC player-token verification, origin controls, connection/message/API limits, optional coturn REST credentials and health endpoint.
- PostgreSQL authoritative room operations with idempotency, version checks and transaction-scoped room write serialization.
- Authenticated SSE snapshot subscriptions, initial snapshot delivery, heartbeats, per-room subscriber limits, version filtering and Redis cross-instance notification; the SDK client handles LF/CRLF framing and stale snapshot suppression.
- Protected Prometheus metrics, provisioned Grafana dashboard, and explicit PostgreSQL backup/restore scripts with local retention.
- CI workflow for typecheck, demo typecheck, unit tests, build, backend integration tests, dependency audit, demo build and both backend Docker image builds.
- Docker image and Compose reference stack for backend, PostgreSQL and Redis; a separate Caddy HTTPS and optional coturn deployment profile is provided under `deploy/`.

## Still application- or infrastructure-dependent

1. **Replica application lifecycle:** integrate the authenticated `/replicas/*` API with the game's actual join/leave lifecycle, issue full authoritative snapshots before marking replicas synchronized, and derive actor watermarks only after durable CRDT merges. The PostgreSQL adapter serializes cross-process registry updates; applications still decide who may join each game/room.
2. **Replica identity lifecycle:** issue cryptographically random session tokens on the trusted server, bind them to authenticated players/devices, renew leases, and force a full snapshot after expiry or local data loss.
3. **Watermark production:** derive actor watermarks from the application's actual CRDT operation/snapshot protocol. Never acknowledge a sequence merely because a frame was received; acknowledge only after the state is durably merged.
4. **Key operations:** expose the manifest signer/verifier through an authenticated application endpoint, pin the authority public key in clients, persist each player's last accepted manifest sequence/revocations, broadcast fresh manifests promptly, and store the authority PKCS#8 key in a server secret manager or HSM. The SDK now verifies signed manifests, expiry and monotonic sequence, applies trusted keys/revocations and supports signer rehydration; it does not operate a hosted PKI or deliver manifests itself.
5. **TURN operations:** deploy and monitor coturn, configure public relay ranges/firewalls and test UDP/TCP/TLS fallback on real networks.
6. **Production platform:** schedule the backup script, configure encrypted off-host retention and alerting, then test restores; add HA database/cache, secret manager, log retention, capacity planning and disaster-recovery exercises. Prometheus/Grafana and backup/restore scripts are provided but require operator configuration.
7. **Validation:** run browser/device/NAT compatibility, multi-instance failover, load/soak, reconnect storms and security tests in the target environment.
8. **Release:** review API stability, semantic versioning, changelog, package provenance and publish workflow before a public release.

## Safety invariants

- PostgreSQL is the authoritative source for backend room state; Redis Pub/Sub is only a live notification path.
- Never compact OR-Set tombstones while any live replica is unsynchronized or has not acknowledged the relevant actor sequence.
- Expired replicas are removed from the live set. If they return, they must rejoin under a new session and load a current full snapshot.
- In a multi-process deployment, a local in-memory replica tracker is not globally authoritative. Persist and update its snapshot atomically in shared trusted storage.
- A GameLink transport ACK is not proof that the game accepted an action.
- A room host or peer mesh is not a trusted authority for competitive outcomes.
- The example Compose stack is not a substitute for production TLS, backups, HA, monitoring or real-network validation.

## Validation status

CI is configured to exercise PostgreSQL 16 and Redis 7. A successful CI run is required before merging changes. Passing repository tests does not establish production readiness; deployment-specific integration and real-device testing remain necessary.
