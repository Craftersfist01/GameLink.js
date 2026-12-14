# GameLink.js — Technical Specification

**Status:** living design document  
**Current implementation:** early foundation, not a production multiplayer SDK.

## 1. Product goal

Provide one framework-independent JavaScript/TypeScript SDK that browser-game developers can embed with one import or script tag. The SDK should offer local services without a server, peer-to-peer services when possible, and optional backend services where correctness or reachability requires them.

The SDK must not own the game's rendering, physics, rules or UI.

## 2. Design principles

1. **Local-first:** local storage and offline-capable utilities must work without multiplayer.
2. **Progressive capability:** features report whether they are available; no silent fake fallbacks.
3. **Explicit trust:** distinguish local, peer-asserted and server-authoritative data.
4. **No hidden global mutation:** no overwriting `window`, `fetch`, `WebSocket`, CSS or game-owned DOM.
5. **Modular:** optional services are loaded/initialized only when requested.
6. **Versioned protocol:** every network envelope carries protocol and schema versions.
7. **Observable failures:** typed errors and diagnostic events, not swallowed exceptions.
8. **Deterministic contracts:** ordering, retries, deduplication and conflict rules are documented.
9. **Browser lifecycle aware:** visibility changes and suspension are normal states.
10. **Small stable core:** game-specific helpers remain optional modules.

## 3. Feature priorities

### Must have for MVP
- TypeScript public API with JavaScript-friendly bundles.
- Instance lifecycle, typed events, capability detection.
- Memory and IndexedDB persistence.
- Database schema/version handling.
- WebRTC peer connection abstraction.
- Manual QR offer/answer pairing (no signaling server).
- Reliable ordered and low-latency unreliable data channels.
- Message envelope, size limits, validation hooks and protocol versioning.
- Room and peer lifecycle for a small host-led room.
- Reconnect state machine and explicit reconnect limitations.
- Unit tests, browser integration tests and a two-device example.
- Documentation for HTTPS/secure-context requirements and network limitations.

### Should have after MVP
- Optional signaling service and STUN/TURN configuration.
- Multi-peer room topology and host migration with explicit authority transfer.
- Offline operation queue and operation log.
- Snapshot and delta synchronization.
- Transactions and conflict policies.
- Lobby, ready state and player presence.
- Network-authoritative team/turn/score replication and inventory helpers.
- Debug panel hooks, network metrics and simulated packet loss/latency.
- Plugin/module registry and capability negotiation.

### Could have later
- CRDT adapters for suitable collaborative data.
- Replay/event recording and spectator streams.
- Matchmaking, tournaments and cloud profiles.
- Remote database adapters (e.g. service-specific adapters).
- Controller/input helpers, localization and accessibility utilities.
- Asset caching helpers and service-worker integration.

### Not part of the core
- Rendering engine, physics engine, game loop or entity-component system.
- Game-specific combat, economy or rule enforcement.
- Global accounts, payment processing or anti-cheat guarantees.
- A bundled mandatory cloud service.
- Automatic mutation of an existing game's DOM or CSS.

## 4. Runtime modes

### Standalone
Local utilities and database only. Must not require WebRTC, signaling or a backend.

### Peer-to-peer
WebRTC DataChannels carry peer traffic. A manual QR exchange can carry SDP offer/answer and ICE candidates for small sessions. This requires both devices to scan/show codes and can be constrained by QR size and candidate gathering time.

### Hybrid
An optional signaling service helps peers find each other. STUN assists NAT traversal; TURN relays when direct connectivity is impossible. An authoritative backend is required for trusted global results and durable shared state.

The SDK must expose the active mode and limitations; it must never claim that every network can establish direct P2P.

## 5. Proposed public API

The following is a target API, not all implemented in 0.1.0:

```ts
const game = new GameLink({
  gameId: "space-arena",
  player: { name: "Ada" },
  modules: ["rooms", "chat", "sync", "score"],
  storage: { adapter: "indexeddb" },
  network: {
    signaling: "manual-qr",
    iceServers: [{ urls: "stun:stun.example.net:3478" }]
  }
});

await game.init();

const room = await game.rooms.create({ maxPlayers: 4, private: true });
await game.rooms.join(room.code);

game.network.on("message", message => { /* validate and handle */ });
await game.network.broadcast("round-start", { round: 1 }, { delivery: "reliable" });

await game.db.collection("players").put("p1", { score: 0 });
await game.sync.share("match-state", state, { authority: "host" });

await game.destroy();
```

API rules:
- Async methods return promises and typed errors.
- Event subscriptions return unsubscribe functions.
- `destroy()` is idempotent and releases all resources.
- Feature APIs are absent or explicitly unavailable when a module is not enabled.
- No unhandled global singleton; each GameLink instance is isolated.

## 6. Network protocol

Every application message uses a validated envelope:

```ts
interface MessageEnvelope<T = unknown> {
  protocol: "gamelink";
  protocolVersion: number;
  gameId: string;
  roomId: string;
  messageId: string;
  senderId: string;
  sequence: number;
  sentAt: number;
  type: string;
  delivery: "reliable" | "unreliable";
  payload: T;
}
```

Rules:
- Enforce maximum encoded message size and per-peer rate limits.
- Validate envelope and payload before dispatch.
- Deduplicate reliable operations by message/operation ID within a bounded retention window.
- Reliable ordered traffic uses an ordered DataChannel.
- Fast state samples may use unordered/unreliable delivery and must be replaceable/droppable.
- Use separate channels or queues for control, reliable events and transient state.
- Apply backpressure using `bufferedAmount`; never grow queues without limits.
- Retries use bounded exponential backoff and stop when the session is abandoned.
- ACK means received/accepted at the transport/application boundary, not that the game outcome is legitimate.
- Reconnect requires an operation cursor/snapshot protocol; WebRTC itself does not persist messages.

## 7. Data and consistency model

### Local database
IndexedDB is the default durable browser store; Memory is useful for tests and ephemeral sessions. Use one internal records store or a carefully versioned object-store schema. Do not create object stores dynamically without an IndexedDB version upgrade.

### Operations
Shared state changes should be represented as operations, not blind whole-object overwrites:

```ts
interface Operation<T = unknown> {
  operationId: string;
  roomId: string;
  actorId: string;
  actorSequence: number;
  baseVersion: number;
  kind: string;
  payload: T;
}
```

- Operations are idempotent by `operationId`.
- Authoritative state transitions are validated and serialized by the authority.
- Snapshots include a monotonically increasing state version and operation cursor.
- A reconnecting peer requests a delta from its cursor or a full snapshot if history expired.
- Conflicts are policy-driven: reject, merge, or resolve by domain-specific rules. Never silently default all conflicts to last-write-wins.
- CRDTs are suitable for selected commutative collaborative data, not automatically for scores, currency, turn order or winner determination.
- Multi-device atomic transactions require a coordinating authority; IndexedDB transactions are local to one browser context.

## 8. Authority and security

Trust levels must be explicit:
- **Local:** data on this device only.
- **Peer-asserted:** data claimed by another client.
- **Host-authoritative:** host decides room state, but host is not trusted against a malicious host.
- **Server-authoritative:** trusted backend validates outcomes.

For competitive scores, purchases, public leaderboards and rewards, require server validation or a separately reviewed verifiable protocol. Client-side checks are not anti-cheat.

Security requirements:
- Never put secrets or private server credentials in browser bundles.
- Treat all peer messages as untrusted input.
- Validate player identity and room membership at the authority.
- Bound payload size, queues, event rates and stored history.
- Use secure contexts (HTTPS) for production WebRTC and browser APIs.
- Avoid HTML injection; chat text is data, not markup.
- Document TURN credential rotation and abuse controls.
- Provide privacy controls and data deletion.

## 9. Database SDK target

Target operations:
- `get`, `put/set`, `delete`, `getAll`, indexed query.
- Schema versions and migrations.
- Atomic local transactions.
- Change feed for local writes.
- Export/import with schema version.
- Optional adapters behind a stable interface.

Remote adapters must be separate packages or optional modules. Credentials and authorization belong to the application/backend, not a public SDK key.

### Implemented game services

The current service helpers include Room-backed bounded plain-text chat, local team management, deterministic round/turn order, a pausable one-shot wall-clock timer and local integer score/ranking utilities. These helpers do not define game rules or synchronize team/turn/score state. The application must enforce authority and persistence. Chat history is in-memory and bounded.

### Implemented hybrid backend primitives

`SignalingHub` is a transport-neutral server-side signaling coordinator. It authenticates join tokens through an application callback, derives player identity from the verified result, bounds room capacity and frame size, and relays offer/answer/ICE frames only among members of one game/room. An optional cluster adapter coordinates membership, presence and targeted signaling across server processes. The Node.js reference host uses Redis Pub/Sub and leased room membership for this adapter. An optional ICE provider issues short-lived coturn REST credentials from a server-only shared secret.

`AuthoritativeRoom` serializes actions, runs an application authorization callback and reducer, supports optimistic expected-version checks, emits versioned snapshots and keeps a bounded idempotency ledger in persisted snapshots. Its optional store must atomically save complete snapshots before state is committed in memory. The Node.js example includes a PostgreSQL store that holds an advisory transaction lock across load/reduce/save, an authenticated HTTP API for snapshots and operations, and a typed `AuthoritativeClient` helper. The Node.js example includes a PostgreSQL store that holds an advisory transaction lock across load/reduce/save, an authenticated HTTP API for snapshots and operations, and a typed `AuthoritativeClient` helper.

A runnable Node.js host is included at `examples/backend`. It adapts the hub to `ws`, verifies expiring HMAC-SHA256 player tokens, enforces a strict Origin allowlist, connection/frame/message limits and heartbeat cleanup, and exposes a health endpoint. Optional PostgreSQL provides durable room snapshots and cross-process operation serialization; Redis provides multi-instance signaling and distributed IP rate limiting; coturn REST credentials are issued per authenticated player. The host remains a reference deployment, not a managed service. Production still requires TLS/WSS ingress, secure secret management, application-specific game rules, deployment monitoring and real network/device validation. Never ship TURN shared secrets to browsers or trust client-supplied player IDs.

### Implemented CRDT synchronization details

The current G-Counter and OR-Set mesh supports bounded full snapshots and incremental join-compatible deltas. `ReplicaStabilityTracker` supplies leased membership, full-snapshot rejoin fencing, acknowledgement aggregation and minimum stable vectors. `MeshCrdtSync.compactStableSets()` applies those vectors to local OR-Sets. Multi-process deployments must persist and serialize tracker state through a trusted shared store; independent in-memory trackers are not safe.

## 10. Synchronization target

- Initial snapshot.
- Versioned operation log.
- Delta transfer from cursor.
- Bounded offline queue.
- Deduplication and idempotent apply.
- Conflict policies per collection/domain.
- Snapshot compaction and recovery.
- Optional CRDT types for collaborative text/maps/sets.
- Explicit authority and permission checks.

## 11. Browser support and lifecycle

Initial target: current Chromium, Firefox and Safari desktop; current iPadOS Safari is a required test target. Exact support must be based on feature detection and tested versions.

- WebRTC and IndexedDB require secure-context/permission considerations.
- Background tabs may be throttled or suspended; iPadOS may freeze a page.
- A browser tab cannot guarantee a persistent background process.
- BroadcastChannel and Web Locks are same-origin, same-browser-context tools, not internet networking.
- Do not depend on service workers to keep a game session alive.

## 12. Testing strategy

- Unit tests for event emitter, adapters, serializers, validation and state machines.
- Property tests for deduplication, operation ordering and merge rules.
- Browser tests across Chromium, Firefox and WebKit.
- Real-device tests: two iPads on same Wi-Fi, separate Wi-Fi, mobile hotspot and restrictive NAT.
- Network fault injection: latency, jitter, packet loss, disconnect, reconnect and duplicate delivery.
- Load tests for peer count, message rate, payload size and queue growth.
- Security tests for malformed messages, spoofed IDs, replay and resource exhaustion.
- CI gates: typecheck, unit tests, build, bundle-size report and browser tests.

## 13. Roadmap

1. **0.1 Foundation:** core lifecycle, event API, database adapter contract, tests and docs.
2. **0.2 Local data:** IndexedDB schema manager, collection API, migrations and transactions.
3. **0.3 Transport:** WebRTC peer, data channels, message envelope and manual QR signaling.
4. **0.4 Rooms:** host/peer lifecycle, lobby, presence and small-room topology.
5. **0.5 Consistency:** operation log, ACK/dedup, snapshots, delta sync and reconnect.
6. **0.6 Game services:** chat, teams, timer, score, turns and inventory.
7. **0.7 Hybrid backend:** signaling server, TURN integration, authoritative service example.
8. **1.0 Release:** stable API, compatibility policy, documentation and release automation.

## 14. Release policy

Use semantic versioning. Pin CDN URLs to immutable version tags. Keep protocol version separate from package version. Document breaking API changes and provide migration notes. Do not publish a stable 1.x promise until browser integration tests and network-failure tests pass.