# GameLink implementation status

This document distinguishes implemented SDK/reference-backend capabilities from operational work that still requires application code or infrastructure.

## Implemented in the repository

- Per-instance optional module registry with explicit activation, dependency ordering, cycle/duplicate validation, capability requirements, initialization rollback and reverse-order cleanup.
- Runtime capability snapshot for WebRTC, IndexedDB, WebCrypto, BroadcastChannel, WebSocket, Service Workers and secure contexts; test/platform overrides do not provide polyfills.
- Platform adapter contracts for clock, secure random bytes, optional key-value storage, peer transport and crypto; GameLink validates and exposes an injected adapter to optional modules, and uses its secure random source for player IDs. A built-in browser/worker adapter now provides a monotonic clock, Web Crypto randomness and crypto operations, optional namespaced IndexedDB key-value storage, and a database factory that reuses the existing IndexedDB collection adapter while preserving indexes, migrations and transactions.

- Browser-local database abstractions with memory and IndexedDB adapters.
- WebRTC peer connections, reliable/unreliable data channels, bounded ACK/retry handling and a persistent reliable outbox. The optional `SignalingClient` handles authenticated WebSocket room joins and offer/answer/ICE relay against the reference signaling backend; application code still creates and owns peer connections.
- Reconnect manager for application-supplied signaling callbacks.
- State-based G-Counter and OR-Set CRDTs, mesh gossip, optional Ed25519 frame signing plus authority-signed key manifests with expiry, sequence/rollback checks, durable verifier-state export/restore including active public keys, rotation and revocation, peer authorization, bounded state and relay paths.
- IndexedDB-backed CRDT snapshot persistence.
- Leased replica membership, session fencing, full-snapshot synchronization gates, acknowledgement vectors and stable-vector calculation through `ReplicaStabilityTracker`; a player-authenticated SDK client now registers, renews and releases leases, and a backend-only helper calls trusted synchronization/acknowledgement endpoints; the PostgreSQL adapter serializes cross-process updates and stores only hashed replica session tokens. The reference backend exposes player-authenticated register, heartbeat and unregister endpoints, plus service-authenticated synchronization, acknowledgement and stable-vector endpoints. Registration/heartbeat require live signaling-room membership; all of a player's leases are automatically removed on room leave.
- `MeshCrdtSync.compactStableSets()` to gate OR-Set tombstone compaction on the minimum watermark of all live synchronized replicas.
- Typed game services (chat, teams, turn manager, timer and scoreboard).
- Reference Node.js signaling backend, HMAC player-token verification, origin controls, connection/message/API limits, optional coturn REST credentials and health endpoint. Authenticated public-room discovery lists only explicitly discoverable live rooms; Redis-backed directory support and a typed SDK discovery helper are included.
- PostgreSQL authoritative room operations with idempotency, version checks and transaction-scoped room write serialization.
- Authenticated SSE snapshot subscriptions, initial snapshot delivery, heartbeats, per-room subscriber limits, version filtering and Redis cross-instance notification; the SDK client handles LF/CRLF framing and stale snapshot suppression.
- Protected Prometheus metrics, provisioned Grafana dashboard, PostgreSQL backup/restore scripts, plus an age-encrypted rclone off-site backup script and daily systemd timer.
- PostgreSQL-backed signed key manifest publication/revocation API, authenticated manifest retrieval and SSE updates; the SDK provides an authenticated HTTP/SSE client and persists active public keys in verifier state; Redis Pub/Sub distributes manifest events across backend instances when clustering is enabled.
- CI workflow for typecheck, demo typecheck, unit tests, ESM/CommonJS/IIFE package consumer tests, a locally installed plain-HTML consumer test, backend integration tests, dependency audit, demo build, both backend Docker image builds and backup script syntax.
- Docker image and Compose reference stack for backend, PostgreSQL and Redis; a separate Caddy HTTPS and optional coturn deployment profile is provided under `deploy/`.

## Adapter migration still open

- The browser adapter now injects the existing IndexedDB collection adapter into GameLink by default when IndexedDB is available. The IndexedDB implementation still uses its browser-native API internally; a fully abstract cross-platform storage backend and shared storage conformance suite remain open.
- `createWebRTCTransportAdapter()` now bridges an application-negotiated WebRTC `PeerConnection` into the platform transport contract, including readiness, byte messages, delivery modes, sender IDs, state changes and cleanup. The application still owns signaling and peer creation; the bridge does not discover peers or start a server.
- The signaling client can now drive the WebRTC transport bridge through `createSignalingWebRTCTransportAdapter()`, including deterministic offer initiation, early-signal buffering, negotiation timeout and cleanup. Browser, Node and native adapter implementations, scheduler/cancellation contracts and full conformance suites remain open.
- Do not claim Godot, Unity or Unreal support until native implementations pass shared protocol and adapter tests.

## Still application- or infrastructure-dependent

1. **Replica application lifecycle:** the SDK now provides player-authenticated registration, automatic heartbeat and explicit unregister; the reference backend helper provides trusted `synchronized`, `acknowledge` and stable-vector calls. The game application must still bind the returned session to its authenticated player, apply the full authoritative CRDT snapshot durably before marking synchronized, and derive actor watermarks from its own durable operation protocol. The registry service key must remain server-side.
2. **Replica identity lifecycle:** issue cryptographically random session tokens on the trusted server, bind them to authenticated players/devices, renew leases, and force a full snapshot after expiry or local data loss.
3. **Watermark production:** derive actor watermarks from the application's actual CRDT operation/snapshot protocol. Never acknowledge a sequence merely because a frame was received; acknowledge only after the state is durably merged.
4. **Key operations:** the reference backend now persists and signs player key manifests, serves them through authenticated HTTP/SSE endpoints, and broadcasts changes over Redis Pub/Sub. Configure matching authority keys, pin the public key in clients, persist each client verifier state, and store the private PKCS#8 key in a server secret manager or HSM. Application identity provisioning and account recovery remain external.
5. **TURN operations:** deploy and monitor coturn, configure public relay ranges/firewalls and test UDP/TCP/TLS fallback on real networks.
6. **Production platform:** configure age and rclone, install and enable the provided daily systemd timer, configure remote retention and failure alerts, and test restores. Add HA database/cache, secret manager, log retention, capacity planning and disaster-recovery exercises. The encrypted backup automation still requires operator-managed credentials and remote storage.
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


- `TransportRoom` now owns adapter-backed peer membership, scoped message framing, ready/state/leave events, partial broadcast failures and deterministic cleanup. The application still owns signaling and peer discovery; no server is started by these APIs.


- Shared `PairingInvite` helpers now create, serialize and validate versioned offer/answer QR/text payloads with player-ID checks, signal-role checks, size limits and a five-minute default expiry. The browser QR demo uses this shared format. Invites remain unauthenticated signaling payloads; they do not provide room discovery or identity verification.


- `TransportRoom` supports opt-in automatic peer transport reconnect with bounded exponential backoff, reconnect lifecycle events, reuse of connection options and cancellation on peer/room removal. The adapter/application still owns replacement signaling; application-level state resynchronization remains required.

## Room discovery boundaries

- The reference backend lists live rooms only when the room creator opts in with `discoverable: true`; unlisted is the default. This flag controls visibility, not admission authorization.
- Discovery is an authenticated, bounded HTTP read and is not a reservation. The signaling join remains the authoritative capacity/uniqueness check. Invite-only rooms enforce a 256-bit room secret and server-side expiry. Any authenticated player who knows an unlisted roomId without invite-only protection can still attempt to join.
- Redis directory entries are leased to active backend instances and stale server memberships are pruned during discovery.
- The SDK still does not provide a complete high-level Lobby/Room client, one-time invite consumption/revocation, lock/unlock controls, or host migration.


## Invite-only admission boundaries

- `createRoomInvite()` creates a 256-bit secret and a maximum seven-day expiry; the URL helper stores the payload in the fragment.
- The signaling backend hashes the secret with SHA-256 and validates it on every join. Redis-backed admission enforces the same secret and exact expiry across instances.
- Invite links are reusable until expiration. One-time consumption, revocation/rotation and a complete hosted join-page UI remain future work.
- Player authentication remains application-owned; the room secret is an additional room-level admission credential, not a player identity.


## Signaling transport integration

- `createSignalingWebRTCTransportAdapter()` connects an authenticated `SignalingClient` to the existing WebRTC transport bridge.
- Offer initiation is deterministic by player ID; incoming offer/answer messages are buffered until the matching transport connection is requested.
- Negotiation has a bounded timeout, pending signals are capped, peer departure rejects pending negotiations and adapter cleanup releases peer connections/listeners.
- The application still owns player authentication, peer membership orchestration, lobby/game-state policy and snapshot resynchronization. This adapter does not create a backend or provide trickle ICE.


## Player presence lifecycle

- RoomSession layers on the existing TransportRoom and does not create a signaling service or background server.
- Remote membership and reconnection events are reflected as player presence; bounded profile fields, names, readiness and descriptive roles are exchanged over reliable room messages.
- The configured host can assign player, spectator and moderator role labels; these remain untrusted peer metadata, not cryptographic authorization.
- Player identity, admission, authorization and competitive authority remain application-owned.


## Host-coordinated lobby

- Lobby synchronizes bounded JSON configuration, teams, and waiting/running/paused state through reliable TransportRoom snapshots.
- Only the configured host may publish lobby mutations; all players control their own ready flag through RoomSession.
- Start requires the configured minimum player count and all current players connected and ready.
- This is coordination, not trusted game authority. Authentication remains application-owned; host migration is not implemented.

## High-level room lifecycle API

- `RoomManager` now owns multiple local rooms and exposes create/join/lookup/list/leave/destroy operations.
- `ManagedRoom` composes `TransportRoom` and `RoomSession`, exposes peer connect/remove, and creates the existing host-coordinated `Lobby` once the configured host is present.
- Room keys are unique per game/room pair; leaving or closing a transport removes the managed room and its listeners.
- The manager starts no server. Signaling and peer authentication remain adapter/application responsibilities.
- The high-level facade does not itself render a hosted join page or implement secure host migration.
- Lobby lock state, spectator policy, per-team limits, host kick and cancellable countdown are provided by the Lobby service; these are coordination controls, not a trusted security boundary.
- Invite revocation and one-time consumption are provided by the optional signaling backend and Redis cluster adapter, not by RoomManager itself.


### Player and lobby controls

- Added bounded player profile metadata and role labels to room presence, including host-distributed role assignment.
- Added lobby lock state, spectator policy, per-team capacity, host kick and cancellable bounded countdown.
- These P2P roles/snapshots remain coordination metadata, not cryptographic authorization. Lock is advisory unless enforced by the admission backend; kick is connection removal, not a persistent ban.


### Invite lifecycle

- Room invite format version 2 adds a unique 128-bit invite ID and optional one-time consumption.
- SignalingClient exposes host-side revoke and rotation commands; SignalingHub validates the authenticated host and rejects revoked, rotated, expired or consumed invitations.
- The Redis cluster adapter stores host identity and invite metadata and atomically enforces one-time consumption, revoke and rotation across instances.
- Without Redis, invite state is process-local and is lost on restart. Custom cluster adapters must implement the extended invite metadata and management methods.

## Lightweight self-healing integrations

- `GameLink.selfHealing` remains an event-driven coordinator with no polling, worker or independent heartbeat.
- `ReconnectManager` can register with the coordinator and receives one additional bounded reconnect cycle after its own retry limit is exhausted; the allowance resets after a successful connection.
- `MeshCrdtSync` can report outbound send failures and retry a full state-based snapshot with a per-incident limit of two attempts.
- `ReliableOutbox` can report delivery failures and retry persisted messages when the peer is still ready. This repair is guarded and runs only in `mode: "auto"` because replay is at-least-once and may duplicate an already-processed message.
- Each subsystem opts in by receiving the same `game.selfHealing` instance. Without that option, existing subsystem behavior is unchanged.
