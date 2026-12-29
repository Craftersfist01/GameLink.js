# GameLink.js

**A modular, framework-agnostic SDK for browser games.**

GameLink.js provides a consistent foundation for local persistence, browser-game networking and reusable game services. Its implementation includes typed lifecycle events, local storage, WebRTC peer connections, host-side room management, CRDT synchronization and core game-service helpers.

> **Development status:** The core features described below are implemented and covered by the repository's current checks. The project is still under active development and is not yet a production-ready multiplayer platform. See [Planned work](#planned-work) for functionality that is not implemented yet.

## Features

### Core and storage
- GameLink lifecycle management and typed events.
- Optional per-instance module registry with dependency resolution, capability checks and deterministic cleanup.
- Runtime capability detection for WebRTC, IndexedDB, WebCrypto and other browser APIs.
- Platform-neutral contracts for clock, secure randomness, optional storage, peer transport and cryptography; custom adapters can be injected into GameLink.
- Built-in browser/worker adapter with monotonic clock, Web Crypto, namespaced IndexedDB key-value storage and automatic integration with the existing GameLink collection database (`createBrowserPlatformAdapter`).
- Memory and IndexedDB storage adapters.
- Typed collection API: `get`, `set`, `delete`, `getAll`, `clear` and configured index lookups.
- Multi-collection atomic transactions in IndexedDB and the memory adapter.
- Versioned IndexedDB upgrades with synchronous migration hooks.

### Peer networking
- One-to-one WebRTC `PeerConnection` with offer/answer signaling.
- Separate reliable/ordered and unreliable/unordered data channels.
- Application-level acknowledgements for reliable messages.
- Bounded retransmissions, pending-ACK queue limits and delivery-failure events.
- Persistent reliable outbox with replay after a new peer connection is established.
- Reconnect manager with bounded exponential backoff and application-provided signaling.
- Event-driven self-healing integrations for reconnect recovery, guarded outbox replay and CRDT snapshot resynchronization.
- Peer-to-peer shared key/value state with an operation log, snapshots and deterministic conflict resolution.
- Versioned and size-limited message envelopes.
- Game and room scope validation.
- Bounded duplicate filtering and backpressure checks.

### Multi-peer CRDT synchronization

- Mesh gossip forwards state across already-connected Room peers with bounded hop paths and duplicate suppression.
- G-Counter: a grow-only distributed counter merged by per-actor maximum.
- OR-Set: an observed-remove set; concurrent unseen additions survive removes.
- Optional origin signatures, peer allowlists, origin authorization and bounded state/relay limits.

```ts
import { MeshCrdtSync, Room } from "@gamelink-js/core";

const room = new Room({ gameId: "my-game", roomId: "match-1", localPlayerId: "player-a" });
// Attach already-negotiated PeerConnections to this Room.
const mesh = new MeshCrdtSync(room, {
  // Persist this ID with the local CRDT database; regenerate only if that state is lost.
  replicaId: persistentReplicaId,
  authorizePeer: id => trustedPlayerIds.has(id),
  authorizeOrigin: (origin, relay) => trustedPlayerIds.has(origin) && trustedPlayerIds.has(relay),
  requireSignatures: true,
  selfHealing: game.selfHealing,
  signPayload: async payload => signWithPrivateKey(payload),
  verifyPayload: async (origin, payload, signature) => verifyWithTrustedKey(origin, payload, signature)
});
mesh.counter("score").increment(1);
mesh.set<string>("readyPlayers").add("player-a");
await mesh.syncNow();
mesh.close();
```

G-Counter and OR-Set are state-based CRDTs: their merge operations are associative, commutative and idempotent. OR-Set removals retain tombstones until an application supplies a causally stable vector. The SDK compresses eligible tombstones into per-actor sequence ranges, which continue to reject delayed adds from stale replicas. `ReplicaStabilityTracker` provides leased replica membership and acknowledgement aggregation. Register each installation with a fresh unguessable session token, call `markSynchronized()` only after it has loaded the current full snapshot, and periodically call `heartbeat()` and `acknowledge()` with tombstone-aware actor watermarks. `getStableVector()` returns the minimum acknowledgement across every live synchronized member; an unsynchronized member blocks compaction. Expired members are removed, and any returning installation must register a new session and load a fresh full snapshot before participating again. `MeshCrdtSync.compactStableSets(tracker)` applies the resulting vector to every local OR-Set.

The tracker is a state machine, not a distributed database. In multi-process deployments, persist `exportSnapshot()` atomically in a trusted shared store and serialize concurrent membership/acknowledgement changes with a database transaction or distributed lock. Do not use independent in-memory trackers on separate servers. The application must authenticate replica sessions and only acknowledge watermarks after the corresponding tombstone state has actually been observed. Configure a unique persistent replicaId per installation; never reuse it after losing that installation's CRDT state.

The reference backend wires replica registration and heartbeat to live signaling-room membership: a player can register after joining, but the backend rejects registration or heartbeat if the player is not currently in that room. Redis deployments check the shared room directory, so this also works across backend instances. The backend automatically removes all of that player's room leases when the signaling room emits a leave event; `POST /api/games/:gameId/rooms/:roomId/replicas/unregister` is also available for explicit device cleanup. Only trusted game-server code holding `REPLICA_REGISTRY_SECRET` may call `synchronized`, `acknowledge` or `stable-vector`; never expose that secret to browser clients. The game server must still apply the full CRDT snapshot durably before calling `synchronized`, and must derive acknowledgement vectors from durable CRDT state.

Mesh gossip sends incremental deltas after local changes and full snapshots to newly ready peers or when syncNow() is called. Deltas are CRDT joins, so duplicate or reordered delivery is safe. Mesh forwarding relays through the Room graph, but it does not discover peers or establish WebRTC connections.

To compact OR-Set tombstones, pass a stable vector maintained by your application:

```ts
const ready = mesh.set<string>("readyPlayers");
// Only use a watermark after every replica that may rejoin has acknowledged it.
ready.compact({ "player-a": 42, "player-b": 17 });
```

This compresses eligible remove-tags into actor sequence ranges. Those ranges still reject delayed adds from older replicas. The tracker only computes safe watermarks when its membership state is stored and updated through one trusted, serialized shared registry.

Security is application-configured. `requireSignatures` should be enabled with cryptographic `signPayload` and `verifyPayload` implementations and trusted public-key distribution. Signatures authenticate the original frame; they do not encrypt it or make an untrusted game host authoritative. Without signature verification and peer authorization, connected peers must be treated as untrusted.

### Durable multi-peer CRDT state

Use `PersistentMeshCrdtSync` when CRDT state must survive a page reload:

```ts
import { Database, PersistentMeshCrdtSync } from "@gamelink-js/core";

const db = await Database.open({ name: "my-game", adapter: "indexeddb" });
const durableMesh = await PersistentMeshCrdtSync.open(room, db, {
  authorizePeer: id => trustedPlayerIds.has(id)
});

durableMesh.counter("score").increment(1);
durableMesh.set<string>("readyPlayers").add("player-a");
await durableMesh.flush(); // Wait until the latest snapshot is stored.
await durableMesh.close(); // Persists a final snapshot; does not close the Room.
db.close();
```

The wrapper loads the game/room-scoped snapshot before exposing the CRDT API and stores later local or remote merges in the supplied database. Use IndexedDB for persistence across reloads; the memory adapter is only process-local. Call `flush()` before suspending or leaving the page when the latest write must be confirmed. Persistence is local to this browser and is not a trusted backup or server authority.
### Rooms
- High-level `RoomManager` for multiple local room lifecycles, with create/join/leave, peer attach/remove, player presence and optional lobby composition. See [RoomManager documentation](./docs/ROOM-MANAGER.md).
- Host-side `Room` container for already-negotiated peers.
- Attach and remove peers, send direct messages and broadcast messages.
- Peer cleanup and room lifecycle handling.

### Game services

- ChatService: bounded reliable room chat with duplicate filtering and plain-text messages.
- TeamService: local team creation, renaming and unique player assignment.
- TurnManager: deterministic round and turn order helpers.
- GameTimer: pausable one-shot timer with lifecycle events.
- Scoreboard: local integer scores and deterministic ranking.

```ts
import { ChatService, GameTimer, Scoreboard, TeamService, TurnManager } from "@gamelink-js/core";

const chat = new ChatService(room);
chat.on("message", ({ message }) => console.log(message.playerId, message.text));
chat.send("Ready?");

const teams = new TeamService();
teams.createTeam("blue", "Blue Team");
teams.assignPlayer("player-a", "blue");

const turns = new TurnManager();
turns.start(["player-a", "player-b"]);
turns.next();

const timer = new GameTimer();
timer.start(60_000);
timer.pause();

const scores = new Scoreboard();
scores.add("player-a", 10);
console.log(scores.getRanking());
```

Chat uses the Room reliable channel. Team, turn and score helpers are local state utilities; applications must replicate and authorize those changes through an appropriate authority. The timer measures elapsed wall-clock time and may have delayed callbacks when a browser tab is suspended. Close services when the game session ends.

### Hybrid backend primitives

- `SignalingHub`: authenticated room admission and WebRTC offer/answer/ICE relay over an injected WebSocket-like transport.
- Optional server-side ICE server provider for STUN/TURN configuration and short-lived TURN credentials.
- `AuthoritativeRoom`: serialized state transitions, per-action authorization, optimistic version checks, bounded idempotency and optional durable snapshots.

```ts
import { AuthoritativeRoom, SignalingHub } from "@gamelink-js/core";

const signaling = new SignalingHub({
  authenticate: token => verifySessionToken(token),
  getIceServers: context => issueShortLivedTurnCredentials(context)
});

const match = await AuthoritativeRoom.open(
  "match-42",
  { score: 0 },
  {
    authorize: (playerId, action, state) => canScore(playerId, action, state),
    reduce: (state, action) => ({ score: state.score + action.points }),
    store: durableRoomStore
  }
);
const result = await match.apply(playerIdFromVerifiedSession, operationId, { points: 10 }, expectedVersion);
```

The repository includes a runnable Node.js host in `examples/backend`. It adapts `ws` to `SignalingHub`, verifies expiring HMAC player tokens, applies origin and connection controls, and exposes a health endpoint.

Optional production services complete the hybrid backend:
- **TURN:** coturn REST credentials are generated per authenticated player and expire after a configurable interval. The TURN shared secret stays on the server.
- **PostgreSQL:** `PostgresAuthoritativeRoomStore` persists versioned snapshots and idempotency records. The API holds a PostgreSQL advisory transaction lock across load, authorization, reduction and save, preventing separate API instances from applying operations against stale room state.
- **HTTP API:** authenticated snapshot reads and idempotent authoritative operations are available under `/api/games/:gameId/rooms/:roomId/`.
- **Redis:** optional shared room membership, peer presence, cross-instance offer/answer/ICE routing and distributed IP rate limiting enable multiple signaling instances.

The example game rules in `examples/backend/game-rules.mjs` are deliberately illustrative. Replace them with your own trusted authorization and reducer logic. Production still requires TLS/WSS ingress, secure secret management, network/firewall configuration for coturn, monitoring and real deployment validation. See [the backend deployment guide](./examples/backend/README.md).

### Runnable Node.js backend

```sh
cp examples/backend/.env.example .env
# Configure the required HMAC secret and exact browser origins.
# Set DATABASE_URL for the authoritative HTTP API.
# Set REDIS_URL for multi-instance signaling.
# Set TURN_URLS and TURN_SHARED_SECRET when coturn is deployed.
npm run start:backend
```

The default listener is `127.0.0.1:8787`. Check `GET /health`; WebSocket signaling uses `/signaling`. The authoritative API requires a PostgreSQL `DATABASE_URL`. Redis and TURN are optional for a single-instance setup.

For browser clients, the SDK exports `AuthoritativeClient`:

```ts
import { AuthoritativeClient } from "@gamelink-js/core";

const authority = new AuthoritativeClient({
  baseUrl: "https://api.example.com",
  gameId: "space-arena",
  roomId: "match-42",
  getToken: () => authSession.getGameLinkToken()
});
const snapshot = await authority.getSnapshot();
await authority.apply(crypto.randomUUID(), { type: "add-score", amount: 10 }, snapshot.version);
```

The client only carries a short-lived bearer token. Game rules and authorization remain on the server.

### Browser demo
- QR-based manual offer/answer exchange between two devices.
- Camera scanning and QR generation in the example application.
- Bidirectional chat over the established WebRTC data channel.
- Copy/paste fallback for signaling data.

## Installation

The package is not published to npm yet. You can install the current GitHub version directly (the `prepare` script builds the distributable files during installation):

```sh
npm install github:Craftersfist01/GameLink.js#main
```

For repository development, clone the source instead:

```sh
git clone https://github.com/Craftersfist01/GameLink.js.git
cd GameLink.js
npm install
```

### Plain HTML (without a bundler)

After installing GameLink.js in your project, load the standalone browser bundle with a normal script tag. No React, Vue, Vite or other bundler is required:

```html
<script src="./node_modules/@gamelink-js/core/dist/gamelink.global.js"></script>
<script>
  (async () => {
    const { GameLink } = window.GameLink;
    const game = new GameLink({
      gameId: "my-html-game",
      database: { adapter: "indexeddb" }
    });

    await game.init();
    const players = game.db.collection("players");
    await players.set("player-1", { name: "Ada", score: 0 });
    console.log(await players.get("player-1"));
  })().catch(console.error);
</script>
```

Serve the HTML through localhost or HTTPS. IndexedDB requires a browser origin with storage support. If you only need temporary in-memory state, use `database: { adapter: "memory" }`. WebRTC features additionally require browser support for `RTCPeerConnection`; they do not require a GameLink server when you exchange signaling data manually (for example, with QR codes).

## Development

Run the library checks:

```sh
npm run typecheck
npm test
npm run build
npm run test:backend
```

Run and check the QR pairing demo:

```sh
npm run dev:demo
npm run typecheck:demo
npm run build:demo
```

The Vite demo is served on port `4173`. The static demo build is written to `examples/pairing-demo/dist`.

## Quick start: local data

The following example illustrates the current typed collection API:

```ts
import { GameLink } from "@gamelink-js/core";

interface Player {
  name: string;
  score: number;
}

const game = new GameLink({
  gameId: "my-browser-game",
  playerName: "Player 1",
  database: { adapter: "indexeddb" }
});

await game.init();

const players = game.db.collection<Player>("players");
await players.set("p1", { name: "Ada", score: 0 });

const player = await players.get("p1");
console.log(player);

// A transaction commits all included writes together.
await game.db.transaction(["players", "stats"], async transaction => {
  const current = await transaction.get<Player>("players", "p1");
  await transaction.set("players", "p1", { ...current!, score: 1 });
  await transaction.set("stats", "rounds", 1);
});

await game.destroy();
```

Use the memory adapter when persistence across page reloads is not required. IndexedDB is intended for browser-local persistence. Transactions are scoped to the collection names passed to `Database.transaction()`; inside the callback, await only operations on the supplied transaction. Do not perform network requests or unrelated asynchronous work inside an IndexedDB transaction callback.

To use indexed lookups, declare fields when opening the database and increase the schema version when changing index definitions:

```ts
const db = await Database.open({
  name: "my-game",
  version: 2,
  indexes: { players: ["profile.rank", "email"] }
});
const goldPlayers = await db.collection<Player>("players").getByIndex("profile.rank", "gold");
```

Indexed fields are dot-separated paths in the stored value. The IndexedDB adapter creates compound indexes scoped to each logical collection. The memory adapter provides equivalent lookup behavior by scanning records.

For schema changes, provide synchronous migration functions keyed by the target database version. A migration runs inside the IndexedDB version-change transaction:

```ts
const db = await Database.open({
  name: "my-game",
  version: 3,
  migrations: {
    3: (database, transaction) => {
      // Perform IndexedDB schema/data changes synchronously here.
    }
  }
});
```


## Quick start: WebRTC peer connection

A peer connection uses an offer/answer exchange. The application is responsible for transferring the signaling strings between devices.

```ts
import { PeerConnection } from "@gamelink-js/core";

const host = new PeerConnection({
  gameId: "my-game",
  roomId: "room-1",
  playerId: "host",
  iceServers: [{ urls: "stun:stun.example.org:3478" }]
});

const offer = await host.createOffer();
// Transfer the offer to the guest, for example with a QR code.

const guest = new PeerConnection({
  gameId: "my-game",
  roomId: "room-1",
  playerId: "guest",
  iceServers: [{ urls: "stun:stun.example.org:3478" }]
});

const answer = await guest.acceptOffer(offer);
// Transfer the answer back to the host.
await host.acceptAnswer(answer);

host.on("message", message => {
  console.log(message.type, message.payload);
});
host.on("messageacknowledged", ({ messageId }) => {
  console.log("Remote transport acknowledged", messageId);
});
host.on("messagedeliveryfailed", ({ messageId, error }) => {
  console.error("Delivery failed", messageId, error);
});

guest.send("hello", { text: "Hi!" });
```

Reliable messages receive a GameLink-level ACK and are retransmitted up to a bounded retry limit. Defaults are a 2-second ACK timeout, 3 retries and 256 messages awaiting acknowledgement. Tune these with `ackTimeoutMs`, `maxRetries` and `maxPendingAcks` in `PeerConnectionOptions`. Applications should observe `messageacknowledged` and `messagedeliveryfailed`.

An ACK means the remote GameLink transport accepted the message envelope. It does not prove that the remote game processed the message or that its payload was valid for the game. The built-in ACK tracking on a single peer is session-scoped. Use `ReliableOutbox` when messages must survive disconnects or page reloads. The unreliable channel intentionally has no ACK/retry guarantee.

### Durable reliable messages

```ts
import { ReliableOutbox } from "@gamelink-js/core";

const outbox = new ReliableOutbox(game.db, {
  gameId: "my-game",
  roomId: "room-1",
  selfHealing: game.selfHealing
});

// Persists before sending. It remains queued if no peer is currently ready.
await outbox.enqueue("round-finished", { score: 120 });

// Attach after the offer/answer handshake. Queued entries replay when both
// data channels are open and are removed only after a transport ACK.
await outbox.attach(peer);

// Keep the database open across page reloads; close only the outbox listeners.
outbox.close();
```

The outbox uses IndexedDB when the GameLink database uses its default browser adapter. Defaults are 1000 queued entries, 64 KiB per entry and 64 messages in flight. Configure `maxEntries`, `maxEntryBytes` and `maxInFlight` to tune these bounds. On reconnect, create a new `PeerConnection` and attach it to the same outbox. Replay is at-least-once: a peer may have processed a message before its ACK was lost. Make message handlers idempotent when duplicates would be harmful. Self-healing outbox replay is guarded and runs only with `mode: "auto"`; see [the self-healing guide](docs/SELF-HEALING.md). The outbox does not itself create signaling or reconnect peers; pair it with `ReconnectManager` and provide an application-specific signaling callback.

The SDK returns signaling strings; the application supplies the QR encoder or signaling transport. ICE gathering is non-trickle, so large SDP strings may not fit in a QR code.


### Automatic peer reconnection

```ts
import { ReconnectManager } from "@gamelink-js/core";

const reconnect = new ReconnectManager(peer, {
  outbox,
  selfHealing: game.selfHealing,
  maxAttempts: 5,
  initialDelayMs: 500,
  maxDelayMs: 15000,
  connect: async ({ attempt, previousPeer }) => {
    // Use your signaling transport to negotiate a NEW PeerConnection.
    // Resolve only after it is connected and both data channels are open.
    return negotiateReplacementPeer({ attempt, previousPeer });
  }
});

reconnect.on("statechange", state => console.log(state.status, state.attempt));
reconnect.on("reconnectfailed", ({ attempt, error }) => console.error(attempt, error));

// Stop retries and release the current peer when the game session ends.
reconnect.close();
```

The manager retries after `disconnected` or `failed` states using bounded exponential backoff (defaults: 5 attempts, 500 ms initial delay, 15 seconds maximum delay and 20% jitter). When `selfHealing` is supplied, exhaustion can trigger one additional bounded recovery cycle per outage; the allowance resets after a successful connection. It cancels a pending retry if the original peer recovers. The callback must perform the actual offer/answer exchange and return a ready peer with the same game, room and local player IDs. A `closed` peer is treated as an intentional terminal state. This is a reconnect controller, not a hosted signaling service.

## Shared state synchronization

`StateSync` synchronizes a bounded key/value state with one connected peer. Local changes are sent as reliable operations; peers exchange snapshots when the data channels become ready.

```ts
import { StateSync } from "@gamelink-js/core";

const sync = new StateSync(peer);
sync.on("change", ({ key, deleted, value, source }) => {
  console.log(key, deleted ? "deleted" : value, source);
});
sync.set("score", 120);
sync.set("player", { name: "Ada", ready: true });
sync.delete("temporary-value");
const snapshot = sync.exportSnapshot();
// Store this snapshot yourself if state must survive a page reload.
sync.applySnapshot(snapshot);
sync.close(); // Removes sync listeners; it does not close the peer.
```

Conflicts use deterministic last-write-wins ordering by Lamport clock, then actor ID, then operation ID. This is a simple register policy, not a CRDT. The state and operation log are in memory; snapshots can be exported for application-managed persistence. Defaults are 2000 records, 2000 retained operations, 16 KiB per value and 48 KiB per snapshot. One `StateSync` instance manages one `PeerConnection`. Peer identity is not authenticated, so do not treat peer-supplied state as authoritative.
## Room management

A `Room` manages peers after their WebRTC connections have been negotiated. It provides host-side peer management and message routing; it does not discover or connect players by itself.

```ts
import { Room } from "@gamelink-js/core";

const room = new Room({ gameId: "my-game", roomId: "room-1", localPlayerId: "host", maxPeers: 4 });
room.attachPeer("guest-1", guestPeer);
room.on("message", ({ playerId, message }) => console.log(playerId, message));
room.broadcast("round-start", { round: 1 });
room.close();
```

`Room` manages already-connected peers only; it is not a matchmaking, invitation, authentication or reconnect service. See [Current API](./docs/API.md) for the full contract.

## Two-device QR pairing demo

The example in `examples/pairing-demo` demonstrates manual signaling between two browser devices.

1. Start the demo and open it on device A.
2. On device A, create an offer. The page displays the offer as a QR code.
3. Open the demo on device B and scan device A's offer.
4. Device B creates an answer and displays it as a QR code.
5. Scan the answer with device A.
6. After the WebRTC connection reports `connected`, exchange chat messages.

Start the development server with:

```sh
npm run dev:demo
```

The demo also provides copy/paste fields if the signaling text is too large or QR scanning is inconvenient.

### Camera and network requirements

- Camera access requires a secure browser context. Use `localhost` for local development on one device or serve the demo over HTTPS when using physical devices.
- A plain HTTP LAN address generally does not grant camera access.
- The demo configures a public STUN service for demonstration. STUN is not a relay; some networks require a TURN server and will fail without one.
- The offer and answer are not authenticated; only exchange signaling data with the intended device.

## Network and security boundaries

WebRTC requires a signaling step to exchange connection descriptions. QR codes provide one manual way to transfer this information; they do not bypass NAT, firewalls or restrictive network policies.

A peer-to-peer host is not a trusted authority. Do not rely on client-controlled game state for competitive scores, purchases, rankings or other valuable outcomes. Those require server-side validation and an appropriate authoritative backend.

The SDK provides optional signing and verification hooks for relayed CRDT frames, but it does not distribute trusted keys or authenticate signaling/peer enrollment. Configure a peer allowlist and trusted keys before relying on signatures. Treat all other incoming peer data as untrusted input.

## Planned work

The following items are **not implemented as complete features** in the current version:

- A hosted join-page UI and matchmaking. Player profiles, descriptive roles and host-coordinated lobby controls are implemented; invite revocation, rotation and one-time consumption are available through the optional signaling backend.
- Production TLS/WSS ingress, deployment-specific firewall/NAT configuration, monitoring and cross-browser/device validation. A Redis-backed multi-instance signaling adapter and distributed IP rate limiting are implemented in the reference backend.
- A shared durable PostgreSQL adapter for replica stability membership; the SDK now provides the leased tracker and safe compaction API, but multi-process persistence must be configured by the application.
- Network-authoritative team, turn and score synchronization; current helpers are local utilities.
- Operating and monitoring a production coturn deployment; the backend can issue coturn REST credentials when configured.
- Cryptographic peer authentication.
- Broader real-device and cross-browser validation, including restrictive NAT environments.
- IndexedDB browser integration tests and broader upgrade/migration fixtures.
- npm package publication and a production-stable 1.0 API.

These are possible future milestones, not capabilities to assume are available today.

## Documentation

- [Technical specification](./SPECIFICATION.md)
- [Current API](./docs/API.md)
- [Network and trust boundaries](./docs/NETWORK-AND-TRUST.md)
- [Project context for contributors and AI agents](./PROJECT_CONTEXT.md)
- [Implementierungsplan und Roadmap](./IMPLEMENTATION-PLAN.md)
- [Platform strategy and adapter requirements](./docs/PLATFORM-STRATEGY.md)
- [Plain HTML example](./examples/html/index.html)

## License

MIT. See [LICENSE](./LICENSE).


## Deployment

A simple Docker Compose reference stack for the signaling/authoritative backend, PostgreSQL and Redis is provided in [docs/DEPLOYMENT.md](docs/DEPLOYMENT.md). For a public deployment with Caddy-managed HTTPS and optional coturn, use [deploy/README.md](deploy/README.md). It is a starting point only: terminate TLS at a reverse proxy, keep database/cache ports private, configure backups and monitoring, and deploy coturn separately for real-world ICE relay.


## Signed CRDT frames and key rotation

For authenticated mesh gossip, configure `MeshCrdtSync` with `requireSignatures: true` and the callbacks from `Ed25519FrameKeyring`:

```ts
const { keyring, publicKeySpki } = await Ed25519FrameKeyring.generate(playerId, "key-2026-01");
// Publish publicKeySpki through your authenticated, trusted key-distribution channel.
const sync = new MeshCrdtSync(room, {
  requireSignatures: true,
  signPayload: payload => keyring.signPayload(payload),
  verifyPayload: (originId, payload, signature) =>
    keyring.verifyPayload(originId, payload, signature)
});
```

A peer's public key must be authenticated out of band before calling `trustPublicKey`. Never trust a key supplied by the same peer whose messages it is meant to verify. During rotation, trust the new key ID first, switch the sender, then revoke the old key ID. The keyring does not provide account authentication, key distribution, revocation broadcasts or secure private-key persistence; integrate those with your server/platform keystore. Ed25519 requires WebCrypto support.

For application-managed key distribution, `SignedKeyManifestAuthority` signs versioned manifests and `SignedKeyManifestVerifier` verifies them against a pinned authority public key before applying trusted keys and revocations to a keyring. Manifests include an expiry and monotonically increasing per-player sequence to reject expired or replayed manifests. The verifier exposes `exportState()` and `restoreState()` for durable anti-rollback/revocation storage; restore this state before accepting manifests after a restart. The signer exposes `provisioningPrivateKeyPkcs8` once generated: store it immediately in a server-side secret manager/HSM, discard the in-memory provisioning string, and rehydrate with `SignedKeyManifestAuthority.importPrivateKey`. Never ship the signing key to clients.

The reference backend also exposes a PostgreSQL-backed signed key manifest service when `GAMELINK_MANIFEST_PRIVATE_KEY` and `GAMELINK_MANIFEST_PUBLIC_KEY` are configured. They are base64url-encoded DER PKCS#8 private and SPKI public keys and must form a matching Ed25519 pair. Keep the private key in a server-side secret manager; never expose it to browsers.

- `POST /api/me/key-manifest` with `{ "keyId": "...", "publicKeySpki": "...", "proof": "..." }` publishes the authenticated player's key. `proof` is a base64url Ed25519 signature by that key over `GameLink-Key-Registration\n{playerId}\n{keyId}\n{publicKeySpki}`.
- `DELETE /api/me/key-manifest/:keyId` revokes one of that player's active keys.
- `GET /api/players/:playerId/key-manifest` retrieves the signed manifest.
- `GET /api/players/:playerId/key-manifest/events` streams updates over SSE; Redis Pub/Sub forwards them between backend instances when clustering is enabled.

Clients must pin the authority public key out of band and pass each envelope to `SignedKeyManifestVerifier.apply()`. Persist `exportState()` and restore it before accepting manifests after restart. A signed manifest proves that the configured authority approved the keys; it does not replace account authorization or secure storage of the authority private key.


For protected Prometheus metrics, Grafana dashboards and PostgreSQL backup/restore scripts, see [deploy/monitoring/README.md](deploy/monitoring/README.md). Monitoring is opt-in and its ports are localhost-only by default.


## Replica lifecycle and key persistence

The SDK now includes `ReplicaStabilityClient` for player-authenticated registration, automatic lease heartbeats and explicit unregister. Trusted game-server code must use the backend-only helper in `examples/backend/replica-stability-service-client.mjs` for `synchronized`, `acknowledge` and `stable-vector`; never expose `REPLICA_REGISTRY_SECRET` to clients. The application must supply actor watermarks from its own durable operation protocol—do not derive them by combining G-Counter and OR-Set state maxima. See [Replica lifecycle and durable acknowledgements](docs/REPLICA-LIFECYCLE.md) for the full integration contract.


The repository contains a standalone [plain HTML consumer example](examples/html/README.md). It installs the local package and loads the IIFE bundle directly without a framework or bundler.


The `SignedKeyManifestClient` wraps authenticated manifest retrieval, SSE updates, key publication and revocation. Its envelopes must still be verified with a pinned `SignedKeyManifestVerifier`; see [the lifecycle guide](docs/REPLICA-LIFECYCLE.md).


### Platform transport integration

The optional `createWebRTCTransportAdapter(connectPeer)` bridge exposes an already-negotiated GameLink `PeerConnection` through the platform transport contract. For the optional authenticated reference backend, `createSignalingWebRTCTransportAdapter(signaling)` also performs deterministic offer/answer negotiation and creates peer connections. Neither adapter starts a server; both wait for data-channel readiness and map byte messages, delivery mode, sender identity and connection lifecycle. See [the transport API guide](docs/API.md#webrtc-platform-transport-bridge).


### Transport-backed room lifecycle

The optional `TransportRoom` manages peer membership and room-scoped messages through a `PlatformTransportAdapter`. Pair it with `createWebRTCTransportAdapter()` to reuse your application's negotiated peers. Signaling and discovery remain application-owned; no persistent GameLink server is required. See [the transport room API](docs/API.md#transport-backed-rooms).


The QR pairing demo uses the shared `PairingInvite` format: versioned offer/answer payloads, size validation and a five-minute default expiry. QR exchange remains manual signaling, not identity authentication or a NAT bypass.


Automatic peer reconnect is optional on `TransportRoom` and delegates replacement negotiation to the configured transport adapter. It is disabled by default; applications must opt in and resynchronize game state after a replacement connection.

Room sessions now expose bounded player profiles (`setProfile`), readiness and descriptive roles (`host`, `player`, `spectator`, `moderator`). The lobby adds host-controlled lock state, team-size limits, spectator policy, kick and a cancellable start countdown. Roles and lobby snapshots are peer-distributed metadata: they are not cryptographic authorization or a trusted competitive authority. Applications must enforce permissions against authenticated identities on a trusted backend when needed.


Room invitations use version 2 payloads with unique IDs, expiry and optional one-time consumption. The host can revoke an invite with `SignalingClient.revokeInvite()` or rotate it with `rotateInvite()`. The Redis reference adapter enforces one-time consumption and host-only invite management atomically across instances. See [the room invite lifecycle guide](docs/ROOM-MANAGER.md#invite-lifecycle-optional-signaling-backend).

### CRDT recovery lifecycle

Initial peer snapshots and local publications share a serialized queue. Local deltas target peers present when the publication is requested; newly attached peers receive a full snapshot instead. The optional self-healing coordinator bounds recovery attempts and coalesces concurrent reports. Closing synchronization prevents queued sends; closing the coordinator cancels retry delays, but cannot interrupt an already running application callback.

Persistent CRDT synchronization also accepts a `TransportRoom`: `await PersistentMeshCrdtSync.open(room, database)`. Stored state is restored before network subscriptions and initial snapshots. Await `flush()` for explicit durability and `close()` before closing the underlying room/database. Use a persistent database adapter for reload survival.

### Managed room synchronization

Use `const sync = await room.createSync({ database })` to open a durable CRDT session, or omit `database` for in-memory synchronization. Use `sync.counter(name)` and `sync.set(name)` for replicated state. Only one session is allowed per managed room. Await `room.leaveAsync()` to persist final state before leaving.
