# Current API

This document describes functionality implemented in the repository. Planned room discovery and server-authoritative synchronization are intentionally omitted.

## GameLink lifecycle

```ts
import { GameLink } from "./src";

const game = new GameLink({
  gameId: "my-game",
  playerName: "Player 1",
  // The browser adapter supplies the IndexedDB collection database automatically.
});
await game.init();
await game.destroy();
```

Concurrent calls to `init()` share one initialization. A destroyed instance cannot be initialized again. The `ready`, `error` and `destroyed` events are available through `game.on()`.

## Optional modules and runtime capabilities

GameLink exposes a per-instance module registry. Modules are registered before initialization and are only initialized when their IDs are explicitly enabled. Dependencies are resolved automatically and initialized before the requesting module.

```ts
import { GameLink } from "@gamelink-js/core";

const game = new GameLink({
  gameId: "my-game",
  enabledModules: ["lobby"],
  moduleDefinitions: [
    {
      id: "storage-helper",
      initialize: async ({ db }) => {
        await db.set("module-state", "ready", true);
        return () => {
          // Release listeners, timers and other resources here.
        };
      }
    },
    {
      id: "lobby",
      dependencies: ["storage-helper"],
      requires: ["webRTC"],
      initialize: ({ game, capabilities }) => {
        console.log(game.gameId, capabilities.features.webRTC);
      }
    }
  ]
});

console.log(game.capabilities.runtime);
console.log(game.capabilities.features.indexedDB);
await game.init();
await game.destroy();
```

A module has a stable ID, optional dependencies, optional required runtime capabilities, and an asynchronous initialize(context) function. Initialization may return a cleanup function or an object with a destroy() method. Cleanup runs in reverse dependency order. If a module fails to initialize, previously initialized modules are rolled back and the GameLink database is closed.

Modules can also be registered manually before init():

```ts
game.modules.register({
  id: "my-feature",
  initialize: ({ db }) => {
    // Set up the feature.
    return () => {
      // Clean up the feature.
    };
  }
});
game.modules.enable(["my-feature"]);
```

The registry rejects duplicate IDs, unknown dependencies, dependency cycles and unavailable required capabilities with a ModuleRegistryError carrying a stable code. Unrequested modules are not initialized. This controls runtime activation; it does not by itself guarantee that optional module code is removed from a bundle.

game.capabilities is an immutable snapshot detected at construction time. It reports the runtime kind and support for WebRTC, IndexedDB, WebCrypto, BroadcastChannel, WebSocket, Service Workers and secure contexts. Capability overrides are intended for tests and platform adapters; they do not polyfill missing browser APIs.

## Platform adapter contracts

Platform-specific code can be supplied through the optional platformAdapter option. The contract is deliberately independent of DOM, IndexedDB and WebRTC classes. It currently defines clock, secure randomness, optional key-value storage, optional peer transport and optional cryptographic operations.

```ts
import {
  GameLink,
  detectCapabilities,
  type PlatformAdapter
} from "@gamelink-js/core";

const platform: PlatformAdapter = {
  id: "custom-runtime",
  runtime: "browser",
  capabilities: detectCapabilities({ runtime: "browser" }),
  clock: {
    now: () => performance.now(),
    setTimeout: (callback, delayMs) => globalThis.setTimeout(callback, delayMs),
    clearTimeout: handle => globalThis.clearTimeout(handle as number)
  },
  random: {
    bytes: length => globalThis.crypto.getRandomValues(new Uint8Array(length))
  }
};

const game = new GameLink({
  gameId: "my-game",
  platformAdapter: platform
});

console.log(game.platformAdapter?.id);
await game.init();
await game.destroy();
```

The adapter is validated when GameLink is constructed. Its runtime must match the runtime in its capability snapshot, and clock and secure-random implementations are mandatory. Storage, transport and crypto adapters are optional. Modules receive the same adapter as context.platformAdapter and can use only the services they require.

The random adapter is used to generate the local player ID. If no adapter is supplied, GameLink uses Web Crypto when available. It does not fall back to Math.random for identity generation.

### Built-in browser adapter

For browser and worker games, GameLink includes a native adapter factory. It uses a monotonic clock, Web Crypto secure randomness, optional IndexedDB-backed namespaced key-value storage and Web Crypto digest/sign/verify operations:

```ts
import { GameLink, createBrowserPlatformAdapter } from "@gamelink-js/core";

const platformAdapter = createBrowserPlatformAdapter({
  storageDatabaseName: "my-game-platform",
  storageNamespace: "my-game"
});

const game = new GameLink({
  gameId: "my-game",
  platformAdapter,
  database: { adapter: "indexeddb" }
});

await game.init();

// Optional modules can use the adapter's namespaced key-value storage.
await game.platformAdapter?.storage?.set("preferences", { sound: true });
const preferences = await game.platformAdapter?.storage?.get<{ sound: boolean }>("preferences");

await game.destroy();
await game.platformAdapter?.storage?.close();
```

The factory does not start a server. When IndexedDB is available, it also supplies the native GameLink collection database adapter automatically. `GameLink.init()` passes its game-scoped database name, schema version, indexes and migrations to the factory. The existing `game.db` API, atomic transactions and collection indexes are preserved. Set `database: false` to disable this integration, or explicitly choose `database: { adapter: "memory" }` to override it.

The separate optional key-value store is included only when IndexedDB is available and not disabled with `storage: false`. Its `clear()` removes only keys belonging to the configured namespace. Set `database: false` and `storage: false` to disable both IndexedDB-backed services.

The built-in browser adapter does not yet provide a peer transport adapter. WebRTC offer/answer signaling is a separate concern and must be supplied by the application; the current `PeerConnection` remains the supported WebRTC implementation.

These interfaces are contracts, not a complete platform migration. Existing IndexedDB and WebRTC classes are not yet fully routed through the injected storage and transport interfaces. A custom adapter must not be assumed to replace those implementations until the relevant module is explicitly migrated and covered by conformance tests. In particular, transport reliability semantics and crypto key formats must remain consistent across adapters.

## Local database

```ts
interface Player { name: string; score: number }

const players = game.db.collection<Player>("players");
await players.set("p1", { name: "Ada", score: 12 });
const player = await players.get("p1");
const allPlayers = await players.getAll();
await players.delete("p1");
await players.clear();
```

Collections expose `get`, `getByIndex`, `set`, `delete`, `getAll` and `clear`. Indexed lookups use indexes declared in `DatabaseOptions.indexes` when opening IndexedDB. The memory adapter offers equivalent lookup semantics using a scan.

### Indexes

```ts
const db = await Database.open({
  name: "my-game",
  version: 2,
  indexes: { players: ["profile.rank", "email"] }
});
const players = db.collection<{ profile: { rank: string }; email: string }>("players");
const goldPlayers = await players.getByIndex("profile.rank", "gold");
```

Index fields are dot-separated paths into the stored value. Indexes are created during an IndexedDB version upgrade. Increase `version` when adding or changing index definitions. Index lookups return all matching values and do not expose IndexedDB cursors.

### Transactions

```ts
await db.transaction(["players", "stats"], async transaction => {
  const player = await transaction.get<{ score: number }>("players", "p1");
  await transaction.set("players", "p1", { score: (player?.score ?? 0) + 1 });
  await transaction.set("stats", "rounds", 1);
});
```

A transaction is atomic across the named logical collections. Access outside the declared scope throws. If the callback rejects, the IndexedDB transaction is aborted; the memory adapter discards its staged changes. Inside an IndexedDB transaction callback, await only operations on the supplied transaction. Do not await network calls, timers or unrelated asynchronous work, because the browser may automatically commit an idle IndexedDB transaction.

### Schema migrations

```ts
const db = await Database.open({
  name: "my-game",
  version: 3,
  migrations: {
    3: (database, transaction) => {
      // Synchronous schema/data changes in the version-change transaction.
    }
  }
});
```

Migration callbacks are synchronous and run for each target version between the stored version and the requested version. They are IndexedDB-specific; the memory adapter does not persist schema versions or run migration callbacks. The default IndexedDB schema version is 2 to upgrade existing version-1 databases with the collection index.

## One-to-one WebRTC peer

```ts
import { PeerConnection } from "./src";

const peer = new PeerConnection({
  gameId: "my-game",
  roomId: "room-1",
  playerId: "player-1",
  iceServers: [{ urls: "stun:stun.example.org:3478" }]
});

peer.on("statechange", state => console.log(state));
peer.on("message", message => console.log(message.type, message.payload));
peer.on("messageacknowledged", ({ messageId }) => console.log("ACK", messageId));
peer.on("messagedeliveryfailed", ({ messageId, error }) => {
  console.error("Delivery failed", messageId, error);
});
peer.on("error", ({ error }) => console.error(error));

// Initiating side:
const offerText = await peer.createOffer();
// Transfer offerText to the other device.

// Receiving side:
const answerText = await peer.acceptOffer(offerText);
// Transfer answerText to the initiating side.

// Initiating side:
await peer.acceptAnswer(answerText);

const messageId = peer.send("player-ready", { ready: true });
peer.send("position", { x: 10, y: 20 }, "unreliable");
peer.close();
```

### PeerConnection options

- `gameId`, `roomId`, `playerId`: required identifiers.
- `iceServers`: optional STUN/TURN configuration; no public server is silently selected.
- `maxMessageBytes`: maximum encoded application message size; defaults to 64 KiB.
- `maxSignalBytes`: maximum incoming offer/answer text size; defaults to 128 KiB.
- `maxBufferedAmount`: buffered amount above which send is rejected; defaults to 1 MiB.
- `iceGatheringTimeoutMs`: timeout for non-trickle ICE gathering; defaults to 15 seconds.
- `maxRememberedMessageIds`: maximum number of received message IDs retained for duplicate filtering; defaults to 4096.
- `messageIdTtlMs`: how long received message IDs are retained; defaults to 5 minutes.
- `ackTimeoutMs`: wait before retrying an unacknowledged reliable message; defaults to 2 seconds.
- `maxRetries`: retransmissions after the initial reliable send; defaults to 3. Set to `0` to disable retries while retaining ACK reporting.
- `maxPendingAcks`: maximum number of reliable messages awaiting ACK; defaults to 256.

`peer.isReady` is true when both GameLink data channels are open. The `channelsready` event is emitted once both channels have opened.

Offer/answer strings are scoped to the configured game and room. The SDK core does not generate or scan QR images; the companion browser example in `examples/pairing-demo` demonstrates QR generation, camera scanning and a complete offer/answer round-trip.

Two data channels are created by the offerer:
- `reliable`: ordered and retransmitted by WebRTC, with an additional GameLink application ACK and bounded retry policy.
- `unreliable`: unordered and configured with zero retransmissions; messages may be lost.

`send()` returns a message ID. For reliable messages, that ID can later be reported through `messageacknowledged` or `messagedeliveryfailed`. The ACK confirms that the remote GameLink transport accepted the message envelope; it does not mean the remote game processed it or accepted its meaning. ACKs and retries are scoped to the current connection and are not persisted across disconnects. Duplicate reliable messages are acknowledged again but emitted to the application only once within the bounded in-memory deduplication window. The `pendingAcknowledgementCount` getter reports the current number of reliable messages awaiting ACK.

The retry queue is bounded. If the connection closes, the retry limit is reached, or a retry send fails, the SDK emits `messagedeliveryfailed`. The application decides whether and how to recover from that failure.

### Durable reliable outbox

```ts
import { ReliableOutbox } from "./src";

const outbox = new ReliableOutbox(game.db, {
  gameId: "my-game",
  roomId: "room-1",
  maxEntries: 1000,
  maxEntryBytes: 64 * 1024,
  maxInFlight: 64
});

// Persists the item before attempting to send it.
const entryId = await outbox.enqueue("round-finished", { score: 120 });

// Attach after completing the WebRTC offer/answer handshake.
await outbox.attach(peer);

// On a later connection, attach the new PeerConnection to the same outbox.
outbox.close(); // Retains queued entries in the database.
```

The outbox stores reliable messages in the supplied GameLink database and removes them only after a transport ACK. It replays persisted entries when attached to a peer whose `channelsready` event has fired. `attach()` validates game and room scope. `flush()` can be called to retry entries after a temporary send failure. `detach()` or `close()` removes listeners but does not delete queued data. `count()` returns the number of queued entries in this game/room scope.

Delivery is at-least-once, not exactly-once. If the receiver processed a message but its ACK was lost, replay may deliver it again. Applications should include idempotency in game-level operations. The outbox does not establish signaling or create a replacement peer by itself. Use `ReconnectManager` to call an application-provided signaling callback and attach the outbox to each ready replacement peer. Defaults are 1000 persisted entries, 64 KiB per entry and 64 messages in flight.


## Automatic peer reconnection

```ts
import { ReconnectManager } from "./src";

const reconnect = new ReconnectManager(peer, {
  outbox,
  maxAttempts: 5,
  initialDelayMs: 500,
  maxDelayMs: 15000,
  jitterRatio: 0.2,
  connect: async ({ attempt, previousPeer }) => {
    // Negotiate a replacement PeerConnection through your signaling layer.
    // Return only after connectionState === "connected" and isReady === true.
    return negotiateReplacementPeer({ attempt, previousPeer });
  }
});

reconnect.on("statechange", ({ status, attempt, delayMs }) => {
  console.log(status, attempt, delayMs);
});
reconnect.on("peerchange", ({ peer: replacement }) => console.log(replacement));
reconnect.on("reconnectfailed", ({ attempt, error }) => console.error(attempt, error));

reconnect.close();
```

The manager observes the supplied peer. It schedules a retry after `disconnected` or `failed`, cancels a pending retry if the original peer recovers, and stops after the configured attempt limit. The default backoff starts at 500 ms, doubles up to 15 seconds, and adds up to 20% random jitter. `reconnectNow()` triggers an immediate attempt; after exhaustion it resets the attempt counter. `close()` stops retries, detaches the outbox and closes the current peer.

The `connect` callback owns signaling and negotiation. It must return a replacement peer with the same `gameId`, `roomId` and local `playerId`, with the WebRTC connection connected and both GameLink channels open. The manager does not implement a signaling protocol or server. A peer entering `closed` is treated as terminal and does not trigger automatic reconnect.

## Shared state synchronization

```ts
import { StateSync } from "./src";

const sync = new StateSync(peer, {
  maxOperations: 2000,
  maxRecords: 2000,
  maxValueBytes: 16 * 1024,
  maxSnapshotBytes: 48 * 1024
});
sync.on("change", ({ key, value, deleted, source }) => {
  // Update your game's UI/state from this event.
});
sync.set("score", 120);
sync.delete("temporary");
const snapshot = sync.exportSnapshot();
sync.applySnapshot(snapshot);
sync.close();
```

`StateSync` listens to `message`, `channelsready` and `close` on one `PeerConnection`. When channels become ready, peers request and exchange snapshots. Local `set()` and `delete()` operations are sent over the reliable channel. `get()` reads one value; `getAll()` returns a detached object. `exportSnapshot()` creates a JSON-serializable snapshot and `applySnapshot()` merges it without replacing newer records.

The conflict comparator is deterministic: larger Lamport clock wins; ties are broken by lexicographically larger actor ID, then operation ID. Deletes use tombstones so older values cannot resurrect deleted keys. The operation log is bounded and duplicate operation IDs are ignored while retained. `close()` removes listeners but does not close the underlying peer.

This first version keeps state and history in memory, limits snapshot size, and synchronizes one peer per instance. It does not provide durable storage, multi-peer relay, CRDT convergence guarantees, game-specific schema validation, peer authentication or server authority. Actor IDs come from local peer configuration and are not cryptographically verified. Validate application data and never trust P2P state for competitive or financial outcomes.
## Multi-peer CRDT synchronization

```ts
import { MeshCrdtSync } from "./src";

const mesh = new MeshCrdtSync(room, {
  replicaId: persistentReplicaId,
  authorizePeer: playerId => trustedPlayerIds.has(playerId),
  authorizeOrigin: (originId, relayPeerId) => trustedPlayerIds.has(originId) && trustedPlayerIds.has(relayPeerId),
  requireSignatures: true,
  signPayload: async canonical => signWithPrivateKey(canonical),
  verifyPayload: async (origin, canonical, signature) => verifyWithTrustedKey(origin, canonical, signature)
});
const score = mesh.counter("score");
score.increment(1);
const readyPlayers = mesh.set<string>("readyPlayers");
readyPlayers.add("player-a");
await mesh.syncNow();
const saved = mesh.exportSnapshot();
mesh.applySnapshot(saved);
mesh.close();
```

`MeshCrdtSync` listens to Room messages and `peerready`. It sends the current state to newly ready peers and forwards unseen frames to peers not already in the relay path. Each frame has a bounded hop path and a bounded replay cache. The Room must already contain negotiated peer connections; this class does not perform discovery or signaling. Set `replicaId` to a stable, unique ID for this local installation and persist it alongside the CRDT database. It defaults to `Room.localPlayerId` for compatibility, but a player ID shared by multiple devices is not a safe replica identity. If the local CRDT database is lost, generate a new replica ID instead of reusing the old one.

`GCounter` supports positive increments and merges each actor component using `max`. `ORSet` supports `add`, `remove`, `has` and `values`; removal tombstones only add-tags observed by that replica, so a concurrent unseen add survives. Both are state-based CRDTs with associative, commutative and idempotent merge operations.

`ORSet.compact(stableVector)` compresses remove-tags whose actor sequence is at or below the supplied watermark into compact actor sequence ranges and drops the corresponding old entry tags. It returns the number of explicit tombstones compressed. Those ranges are merged with later state and suppress delayed add-tags from stale replicas.

`ReplicaStabilityTracker` provides leased membership and acknowledgement aggregation. Register each installation with a fresh unguessable session token, call `markSynchronized()` only after it has loaded the current full snapshot, and periodically call `heartbeat()` and `acknowledge()` with tombstone-aware actor watermarks. `getStableVector()` returns the minimum acknowledgement across every live synchronized member; an unsynchronized member blocks compaction. Expired members are removed, and any returning installation must register a new session and load a fresh full snapshot before participating again. `MeshCrdtSync.compactStableSets(tracker)` applies the resulting vector to every local OR-Set.

The tracker is a state machine, not a distributed database. In multi-process deployments, persist `exportSnapshot()` atomically in a trusted shared store and serialize concurrent membership/acknowledgement changes with a database transaction or distributed lock. Do not use independent in-memory trackers on separate servers. The application must authenticate replica sessions and only acknowledge watermarks after the corresponding tombstone state has actually been observed. Sequence gaps are safe: only explicit remove-tags at or below the watermark are compacted.

Mesh updates are sent as incremental CRDT deltas after local changes. Deltas contain only newly observed counter components, add-tags, remove-tags and changed compacted ranges. They are forwarded through the Room graph. Newly ready peers and explicit syncNow() calls receive a full snapshot. Delta merges remain associative, commutative and idempotent; use full snapshots to repair a peer after missed delivery or reconnect.

Security options include `authorizePeer`, `authorizeOrigin`, `maxHops`, `maxSeenFrames`, `maxStateBytes`, actor/element/tag limits and optional asynchronous signature hooks. Set `requireSignatures: true` and provide real cryptographic sign/verify functions backed by trusted keys for authenticated origins. The SDK does not distribute keys. Signatures cover immutable frame content, while relay path metadata can change. WebRTC transport encryption is not a substitute for application-level identity.

CRDT state is bounded and in-memory by default unless wrapped with PersistentMeshCrdtSync. G-Counters cannot decrement. Delta gossip reduces routine update payloads, while full snapshots remain available for peer initialization and repair. Compact ranges retain causal deletion knowledge and are themselves bounded by the configured tag/state limits.

## Durable multi-peer CRDT storage

```ts
import { Database, PersistentMeshCrdtSync } from "./src";

const db = await Database.open({ name: "my-game", adapter: "indexeddb" });
const durable = await PersistentMeshCrdtSync.open(room, db, {
  authorizePeer: id => trustedPlayerIds.has(id),
  requireSignatures: true,
  signPayload: payload => signWithPrivateKey(payload),
  verifyPayload: (origin, payload, signature) =>
    verifyWithTrustedKey(origin, payload, signature)
});

durable.counter("score").increment(1);
durable.set<string>("readyPlayers").add("player-a");
await durable.flush();
await durable.close();
db.close();
```

`PersistentMeshCrdtSync.open(room, database, options)` loads the stored snapshot for the exact game/room scope before returning. It then persists local and remote CRDT changes to the reserved `__gamelink_crdt_snapshots_v1` collection. The database must remain open for the wrapper's lifetime. Use the IndexedDB adapter for reload persistence; the memory adapter only survives while its Database instance remains alive.

`flush()` waits for the current snapshot write and all earlier queued writes. `syncNow()` flushes local storage before broadcasting. `close()` stops listeners, closes the owned MeshCrdtSync instance, and writes one final snapshot; it does not close the Room or Database. The wrapper does not provide cross-device backup, trusted identity, or server authority. The application remains responsible for authorization and signature key management.

## Room peer management

A `Room` coordinates already-negotiated peer connections on the local host. It does not create invitations or discover players.

```ts
import { Room, PeerConnection } from "./src";

const room = new Room({
  gameId: "my-game",
  roomId: "room-1",
  localPlayerId: "host",
  maxPeers: 4
});

// Create/complete a PeerConnection handshake separately for each guest.
const guestPeer = new PeerConnection({
  gameId: "my-game",
  roomId: "room-1",
  playerId: "host",
  iceServers: [{ urls: "stun:stun.example.org:3478" }]
});

room.attachPeer("guest-1", guestPeer);
room.on("message", ({ playerId, message }) => {
  console.log(playerId, message.type, message.payload);
});

room.sendTo("guest-1", "start", { round: 1 });
const result = room.broadcast("state", { score: 10 });
console.log(result.sent, result.failed);

room.removePeer("guest-1");
room.close();
```

- `attachPeer(remotePlayerId, connection)` checks the local game/room scope and local player ID.
- Incoming message sender IDs must match the ID supplied to `attachPeer`; mismatches are rejected and reported.
- `broadcast()` attempts delivery to every attached peer and returns separate `sent` and `failed` lists.
- `removePeer()` closes the connection by default. Pass `false` to detach without closing it.
- `close()` is idempotent and closes all attached peers.

The supplied remote player ID is an application-level claim, not cryptographic authentication. Room membership, invitation codes, presence discovery and host migration are not implemented. `StateSync` provides a separate one-peer key/value synchronization primitive. The reconnect manager automates retries around an application-provided signaling callback; it does not supply signaling infrastructure.

## Game services

The game services are framework-independent helpers. They do not create a game loop or impose game rules.

### Room chat

```ts
import { ChatService } from "./src";

const chat = new ChatService(room, { maxMessages: 200, maxTextLength: 2000 });
chat.on("message", ({ message, source }) => renderChatLine(message.playerId, message.text, source));
chat.on("error", ({ playerId, error }) => console.error(playerId, error));
chat.send("Ready?");
chat.close();
```

Chat messages are sent over the Room reliable channel, retained in a bounded in-memory history and deduplicated by message ID. Incoming payloads are validated and sender IDs must match the Room peer identity. Message text is plain text: render it as text, never inject it as HTML. Chat history is not persisted. A successful local send means it was queued for Room broadcast; inspect error events for per-peer send failures.

### Teams

```ts
import { TeamService } from "./src";

const teams = new TeamService();
teams.createTeam("red", "Red");
teams.createTeam("blue", "Blue");
teams.assignPlayer("player-1", "red");
teams.renameTeam("red", "Red Team");
const team = teams.getTeamForPlayer("player-1");
teams.removePlayer("player-1");
teams.close();
```

Each player can belong to at most one team. The service is local-only; use your application authority to distribute and validate team changes.

### Turns and rounds

```ts
import { TurnManager } from "./src";

const turns = new TurnManager();
turns.on("turn", ({ playerId, round }) => console.log(playerId, round));
turns.start(["player-1", "player-2"]);
turns.next();
const state = turns.snapshot();
turns.stop();
turns.close();
```

Turn order follows the supplied player array. The round increments after the final player. This class does not enforce whose turn it is or authorize calls to next(); the game or its trusted host must do that.

### Timer

```ts
import { GameTimer } from "./src";

const timer = new GameTimer();
 timer.on("finish", () => console.log("Time is up"));
timer.start(60_000);
timer.pause();
timer.resume();
timer.reset();
timer.close();
```

Durations are positive safe-integer milliseconds. The timer is one-shot and emits lifecycle events. It uses wall-clock elapsed time; background-tab suspension can delay the finish callback. Read remainingMs or state after resuming. It is not a synchronized network clock.

### Scoreboard

```ts
import { Scoreboard } from "./src";

const scores = new Scoreboard();
scores.add("player-1", 10);
scores.set("player-2", 12);
console.log(scores.getRanking());
scores.reset();
scores.close();
```

Scores are safe integers and may be negative. Rankings sort by score descending, then player ID ascending for deterministic ties. The scoreboard is local-only; competitive scores require server-side validation.

## Browser pairing example

Run the two-device example from the repository root:

```sh
npm install
npm run dev:demo
```

Open the Vite URL on device A and create an offer. Open the same demo on device B, scan the offer and create an answer. Scan that answer on device A. The demo attaches the negotiated peer to a `Room` and enables a small chat in both directions.

The example has manual copy/paste fallbacks for oversized QR payloads. Browser camera access requires HTTPS on physical devices (or localhost during local development). The demo uses a public STUN server but no TURN credentials; networks that block direct connectivity may fail. QR signaling is unauthenticated and should only be shared with the intended peer.

## Browser requirements and limitations

The peer transport requires browser WebRTC support and a secure context in production. STUN/TURN settings depend on the deployment network. Manual QR signaling can become impractical when SDP and ICE candidates are large. A signaling service is the next step for robust pairing.

A P2P peer is not a trusted authority. Do not use client-reported values as authoritative competitive scores, purchases or leaderboard results.

## Hybrid backend

GameLink exposes backend primitives without forcing a hosting provider or WebSocket library. They are intended to run in a trusted server process, not in the browser bundle.

### Authenticated signaling hub

```ts
import { SignalingHub } from "./src";
import type { SignalingSocket } from "./src";

const hub = new SignalingHub({
  authenticate: async token => {
    const session = await verifySessionToken(token);
    return { playerId: session.playerId };
  },
  getIceServers: async context => issueShortLivedTurnCredentials(context),
  maxPlayersPerRoom: 8,
  maxRooms: 1000,
  maxMessageBytes: 64 * 1024
});

const detach = hub.attach(socketAdapter);
detach();
hub.close();
```

The `SignalingSocket` adapter implements `send(string)`, `close(code?, reason?)`, `onMessage(listener)` and `onClose(listener)`. `attach()` returns an idempotent detach callback.

Clients send version-1 JSON frames using protocol `gamelink-signaling`: `join` (gameId, roomId, token), `offer`/`answer` (targetPlayerId, sdp), `ice` (targetPlayerId, candidate) and `leave`. The server derives playerId from `authenticate`; a client-supplied player ID is ignored. The hub validates room scope, rejects duplicate identities, serializes room admission to enforce capacity, bounds frame sizes and relays signaling only to members of the same room. It returns `joined`, `peer-joined`, `peer-left`, relayed signaling frames or `error` frames.

`getIceServers(context)` is an optional server-side hook. Return STUN/TURN entries for the authenticated player. For coturn REST authentication, generate time-limited usernames and HMAC credentials on the server. Never place the TURN shared secret or permanent TURN credentials in the browser. The hub does not generate credentials or deploy coturn for you.

The hub is transport-neutral, not a complete HTTP/WebSocket server. The deployment must still provide HTTPS/WSS, origin checks, authentication token expiry/revocation, connection and message rate limits, abuse monitoring, health checks and shutdown handling. If you run multiple signaling instances, add shared room membership/routing or sticky routing; the in-memory hub only knows connections attached to that process. The hub relays signaling only; WebRTC DataChannels carry game traffic directly or through TURN.

### Authoritative room state

```ts
import { AuthoritativeRoom } from "./src";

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
console.log(result.snapshot.version, result.snapshot.state);
```

`AuthoritativeRoom.open()` restores an optional persisted snapshot before accepting operations. `apply(playerId, operationId, action, expectedVersion?)` serializes concurrent actions, checks the expected version, calls the required authorization function, runs the application reducer, increments the version and emits `operation`/`change`. Repeated player/operation IDs are idempotent while retained. The bounded recent-operation ledger is included in persisted snapshots so deduplication survives a restart within that retention window.

The optional `AuthoritativeRoomStore` provides `load(roomId)` and `save(snapshot)`. `save` must persist the complete snapshot atomically before resolving. A failed save does not publish the new in-memory state. Use a transactional database implementation in production; do not use an in-memory store for durable matches. State and action payloads must be JSON serializable. `authorize` and `reduce` are application code: check game rules, turn ownership, inventory, rate limits and allowed score changes there. The SDK cannot infer or enforce your game's rules.

Clients should submit operations to a server API authenticated by the application, then consume accepted versioned snapshots/events. Do not let a client choose its own trusted playerId. The current primitives do not yet provide a complete HTTP API, client-side signaling connector, operation-log delta endpoint, cross-instance room store, host migration or anti-cheat guarantee.



## Authoritative HTTP client

The optional `AuthoritativeClient` is a browser-compatible helper for the reference Node.js backend. It obtains a short-lived bearer token from an application callback and exposes versioned snapshots and idempotent operations:

```ts
import { AuthoritativeClient } from "@gamelink-js/core";

const authority = new AuthoritativeClient<{ score: number }, { type: string; amount: number }>({
  baseUrl: "https://api.example.com",
  gameId: "space-arena",
  roomId: "match-42",
  getToken: () => authSession.getGameLinkToken()
});

const current = await authority.getSnapshot();
const result = await authority.apply(
  crypto.randomUUID(),
  { type: "add-score", amount: 10 },
  current.version
);
console.log(result.snapshot.state.score);
```

The client calls `GET /api/games/:gameId/rooms/:roomId/snapshot` and `POST /api/games/:gameId/rooms/:roomId/operations`. The POST body contains `operationId`, `action` and optional `expectedVersion`. A stale expected version raises `AuthoritativeClientError` with HTTP status 409. `subscribe(listener, { signal })` opens the authenticated Server-Sent Events endpoint and invokes the listener for the initial snapshot and each newer accepted version. Abort the supplied signal to stop the stream. After reconnecting, fetch a fresh snapshot; event streams are notifications, not durable logs. Authentication, authorization and game rules remain server responsibilities. The `getToken` callback must return a short-lived token issued by your trusted backend; never place the HMAC signing secret in a browser bundle.

## Node.js hybrid backend

See [the backend deployment guide](../examples/backend/README.md) for the runnable `ws` host, PostgreSQL snapshot store, Redis multi-instance signaling adapter, coturn REST credential configuration and HTTP endpoints. The PostgreSQL store holds an advisory transaction lock across the complete authoritative room operation so separate API instances serialize writes to the same room.


## WebRTC platform transport bridge

Use `createWebRTCTransportAdapter(connectPeer)` to expose an existing GameLink `PeerConnection` through the platform-neutral `PlatformTransportAdapter` contract. The application still owns peer creation and signaling; the callback receives the remote `peerId` and optional metadata and must apply its offer/answer exchange to the returned peer. The bridge waits for both reliable and unreliable data channels, then maps byte messages, sender IDs, delivery modes, state changes and cleanup.

```ts
import {
  PeerConnection,
  createWebRTCTransportAdapter
} from "@gamelink-js/core";

const transport = createWebRTCTransportAdapter(async ({ peerId }) => {
  const peer = new PeerConnection({
    gameId: "my-game",
    roomId: "room-123",
    playerId: "local-player"
  });

  // Application-owned signaling: exchange the offer/answer with peerId,
  // then call acceptAnswer() or acceptOffer() on the appropriate peer.
  await applicationSignaling.negotiate(peerId, peer);
  return peer;
}, { readyTimeoutMs: 15_000 });

const connection = await transport.connect({ peerId: "remote-player" });
connection.send(new TextEncoder().encode("hello"), "reliable");
```

The example's `applicationSignaling` is application code, not a GameLink service. No server, WebSocket, or background process is started by this adapter. Reliable messages retain the existing GameLink acknowledgement/retry behavior; unreliable messages use the existing unordered, zero-retransmit data channel. The bridge wraps payload bytes in a small Base64 transport frame because the current peer protocol is JSON-envelope based.


## Transport-backed rooms

Use `TransportRoom` when you want room membership and messaging to run through the platform transport contract rather than attaching WebRTC `PeerConnection` objects directly.

```ts
import { TransportRoom, createWebRTCTransportAdapter } from "@gamelink-js/core";

const transport = createWebRTCTransportAdapter(async ({ peerId }) => {
  // Create the PeerConnection and complete your own QR/manual or custom signaling.
  return await negotiatePeerWithYourApp(peerId);
});

const room = new TransportRoom({
  gameId: "my-game",
  roomId: "room-123",
  localPlayerId: "local-player",
  transport
});

await room.connectPeer("remote-player");
room.on("message", ({ playerId, message }) => {
  console.log(playerId, message.type, message.payload);
});
room.sendTo("remote-player", "chat", { text: "hello" });
room.close();
```

`connectPeer` delegates connection creation to the supplied adapter. The room then owns membership, peer-ready/state/leave events, message framing and cleanup. The application still owns peer discovery and signaling; this API does not start a server or guarantee a direct network path. Use `close()` to release every connected transport, or `removePeer(id)` to leave one peer.


## QR/text pairing invites

`createPairingInvite()`, `serializePairingInvite()` and `parsePairingInvite()` provide a shared, versioned format for exchanging WebRTC offer/answer signals through QR codes or copy/paste.

```ts
import { createPairingInvite, serializePairingInvite, parsePairingInvite } from "@gamelink-js/core";

const invite = createPairingInvite({ role: "offer", fromPlayerId: "host-player", signal: await peer.createOffer() });
const qrPayload = serializePairingInvite(invite);

// On the joining device:
const received = parsePairingInvite(qrPayload);
if (received.role !== "offer") throw new Error("Expected an offer");
const answer = await guestPeer.acceptOffer(received.signal);
const response = createPairingInvite({ role: "answer", fromPlayerId: "guest-player", toPlayerId: received.fromPlayerId, signal: answer });
const answerQrPayload = serializePairingInvite(response);
```

Invites are versioned, size-limited, validate player IDs and signal roles, and expire after five minutes by default. Override the TTL with `ttlMs` when creating an invite; pass `now` to the parser for deterministic testing. The parser rejects expired invites before signaling is applied.

**Security boundary:** an invite is only a transport for SDP/signaling data. It does not authenticate the sender, reserve a room, prevent a copied QR code from being reused before expiry, or bypass NAT/firewalls. Do not treat `fromPlayerId` as a verified identity. QR payloads should only be shared with the intended peer.


### Optional automatic peer reconnect

`TransportRoom` can retry a dropped transport connection when the adapter can negotiate a replacement. Reconnect is disabled unless explicitly enabled:

```ts
const room = new TransportRoom({
  gameId: "my-game",
  roomId: "room-123",
  localPlayerId: "local-player",
  transport,
  reconnect: { enabled: true, maxAttempts: 5, initialDelayMs: 500, maxDelayMs: 15_000 }
});

room.on("peerreconnecting", ({ playerId, attempt, delayMs }) => {
  console.log("Rejoining", playerId, attempt, delayMs);
});
room.on("peerreconnected", ({ playerId, attempt }) => {
  console.log("Transport restored", playerId, attempt);
});
room.on("reconnectfailed", ({ playerId, attempt, error }) => {
  console.warn("Reconnect attempt failed", playerId, attempt, error);
});
```

The room retains membership while retries run. The adapter's `connect()` method must perform fresh signaling/negotiation. After the configured attempts are exhausted, the peer is removed. `removePeer()` and `close()` cancel pending retries. Reconnection restores transport only: the game must resynchronize its state or load a fresh snapshot before trusting the peer's gameplay state.

## Optional public room discovery

The reference signaling backend can list active rooms that the first player explicitly marks as discoverable when joining. Discovery is opt-in; rooms are unlisted by default. The directory is authenticated and returns only room metadata, never signaling payloads or player tokens.

```ts
// Host: mark the room as visible when sending the signaling join message.
socket.send(JSON.stringify({
  protocol: "gamelink-signaling",
  version: 1,
  type: "join",
  gameId: "my-game",
  roomId: "room-123",
  token: playerToken,
  discoverable: true,
  roomName: "Friday co-op"
}));

// Browser: list public rooms from the optional reference backend.
import { discoverRooms } from "@gamelink-js/core";

const rooms = await discoverRooms({
  endpoint: "https://backend.example",
  gameId: "my-game",
  token: playerToken,
  limit: 20
});
// Select a room and join its roomId using the normal authenticated signaling join.
```

`GET /api/games/:gameId/rooms` requires a valid bearer player token. It returns `rooms` with `gameId`, `roomId`, `playerCount`, `maxPlayers` and an optional `name`; `limit` is 1–50 (default 50). The first player to create a room determines whether it is discoverable and its display name. Later joiners cannot change that setting. Unlisted rooms are omitted. Discovery returns only currently live rooms and is backed by the local hub or the optional Redis directory across backend instances. The Redis directory removes stale members whose server lease has expired.

This directory is not matchmaking, authorization to enter a room, or a reservation. The discoverable flag controls directory visibility only: an unlisted room is not access-controlled, and any authenticated player who knows its roomId can still attempt to join. Invite-only admission is available through `createRoomInvite()` and `inviteOnly: true`; unlisted rooms without this option are not access-controlled. The normal authenticated join still enforces room capacity and player uniqueness. Applications should treat the list as a changing snapshot and handle a room becoming full or disappearing between discovery and join. Without the optional signaling backend, no global discovery service is started; local QR/link pairing remains available.


## Optional WebSocket signaling client

The optional `SignalingClient` connects to the reference backend, authenticates the player token, joins a game room and relays WebRTC offer/answer descriptions. It does not create `PeerConnection` instances or define the game's identity/authority rules.

```ts
import { SignalingClient, PeerConnection } from "@gamelink-js/core";

const signaling = new SignalingClient({
  url: "wss://backend.example/signaling",
  gameId: "my-game",
  roomId: "room-123",
  token: playerToken,
  discoverable: true,
  roomName: "Friday co-op"
});

let joined: Awaited<ReturnType<typeof signaling.connect>> | undefined;
const peers = new Map<string, PeerConnection>();

signaling.on("peer-joined", async ({ playerId }) => {
  if (!joined) return;
  const peer = new PeerConnection({
    gameId: "my-game",
    roomId: "room-123",
    playerId: joined.playerId,
    iceServers: joined.iceServers
  });
  peers.set(playerId, peer);
  signaling.sendOffer(playerId, await peer.createOffer());
});

signaling.on("offer", async ({ fromPlayerId, signal }) => {
  if (!joined) return;
  const peer = new PeerConnection({
    gameId: "my-game",
    roomId: "room-123",
    playerId: joined.playerId,
    iceServers: joined.iceServers
  });
  peers.set(fromPlayerId, peer);
  signaling.sendAnswer(fromPlayerId, await peer.acceptOffer(signal));
});

signaling.on("answer", async ({ fromPlayerId, signal }) => {
  await peers.get(fromPlayerId)?.acceptAnswer(signal);
});

signaling.on("peer-left", ({ playerId }) => {
  peers.get(playerId)?.close();
  peers.delete(playerId);
});

joined = await signaling.connect();
console.log(joined.playerId, joined.peers);
```

The client also exposes `peer-left`, `answer`, `ice`, `error` and `close` events, plus `sendIceCandidate()`, `leave()` and `close()`. The current `PeerConnection` implementation gathers ICE candidates before returning an offer/answer (non-trickle mode), so separate ICE relay is only needed by applications implementing their own trickle-ICE flow. The backend remains optional: without it, applications can use QR/manual and copy/paste pairing with their own signaling exchange.


### Signaling-to-WebRTC transport integration

`createSignalingWebRTCTransportAdapter()` connects an already-authenticated `SignalingClient` to the platform transport contract. It creates `PeerConnection` instances, exchanges non-trickle offer/answer signals automatically and uses deterministic player-ID ordering so only one side initiates an offer for each peer pair.

```ts
import {
  SignalingClient,
  createSignalingWebRTCTransportAdapter,
  TransportRoom
} from "@gamelink-js/core";

const signaling = new SignalingClient({
  url: "wss://backend.example/signaling",
  gameId: "my-game",
  roomId: "room-123",
  token: playerToken,
  inviteOnly: true,
  roomSecret: invite.secret,
  inviteExpiresAt: invite.expiresAt
});

const transport = createSignalingWebRTCTransportAdapter(signaling);
const joined = await signaling.connect();
const room = new TransportRoom({
  gameId: joined.gameId,
  roomId: joined.roomId,
  localPlayerId: joined.playerId,
  transport
});

for (const peerId of joined.peers) {
  await room.connectPeer(peerId);
}
signaling.on("peer-joined", ({ playerId }) => {
  void room.connectPeer(playerId).catch(error => console.error("Peer connection failed", error));
});
signaling.on("peer-left", ({ playerId }) => room.removePeer(playerId));

room.on("message", ({ playerId, message }) => {
  console.log(playerId, message.type, message.payload);
});

// When the game session ends:
room.close();
transport.close();
signaling.leave();
```

The adapter buffers early offer/answer messages, bounds pending signaling messages, applies a negotiation timeout and closes peer connections when a remote player leaves. `transport.close()` releases its listeners and connections but deliberately does not close the `SignalingClient`; the application owns that authenticated session. It does not implement trickle ICE, host migration, game-state resynchronization or a server requirement for ordinary P2P pairing. If no backend is configured, keep using manual QR/copy-paste signaling with `createWebRTCTransportAdapter()`.


## Invite-only room links

Use `createRoomInvite()` to generate a 256-bit room secret and an expiring room invite. The secret is kept in the URL fragment and is not sent to the join-page web server in the HTTP request. The helper replaces any existing fragment, so use a dedicated join-page URL. The reference signaling backend stores only a SHA-256 hash of the secret and enforces the expiration during room admission.

```ts
import {
  createRoomInvite, createRoomInviteUrl, parseRoomInviteUrl, SignalingClient
} from "@gamelink-js/core";

// Host: create the invite, join first, then share the URL.
const invite = createRoomInvite({
  gameId: "my-game",
  roomId: crypto.randomUUID(),
  signalingUrl: "wss://backend.example/signaling",
  ttlMs: 60 * 60 * 1000
});
const host = new SignalingClient({
  url: invite.signalingUrl,
  gameId: invite.gameId,
  roomId: invite.roomId,
  token: hostPlayerToken,
  inviteOnly: true,
  roomSecret: invite.secret,
  inviteExpiresAt: invite.expiresAt
});
await host.connect();
const inviteUrl = createRoomInviteUrl(invite, "https://game.example/join");

// Guest: parse location.href on the join page and use the same invite credential.
const guestInvite = parseRoomInviteUrl(location.href);
if (!guestInvite) throw new Error("Missing room invite");
const guest = new SignalingClient({
  url: guestInvite.signalingUrl,
  gameId: guestInvite.gameId,
  roomId: guestInvite.roomId,
  token: guestPlayerToken,
  inviteOnly: true,
  roomSecret: guestInvite.secret,
  inviteExpiresAt: guestInvite.expiresAt
});
await guest.connect();
```

Invite-only rooms cannot be publicly discoverable. Every join must present the matching secret and the exact expiry originally registered by the first joiner. The server checks expiry and compares the SHA-256 hash; the raw secret is never stored in the backend or Redis. Room invites are reusable until expiration, not one-time tokens. The application still supplies its own player authentication token. Unlisted rooms without `inviteOnly: true` remain unlisted only, not access-controlled.


## Player presence lifecycle

RoomSession adds a transport-independent player/presence layer on top of an existing TransportRoom. It tracks remote joins, leaves, connection/reconnection state, display names and ready status. It does not create connections, discover peers or start a server.

```ts
import { RoomSession, TransportRoom } from "@gamelink-js/core";

const room = new TransportRoom({
  gameId: "my-game",
  roomId: "room-1",
  localPlayerId: playerId,
  transport
});
const session = new RoomSession({
  room,
  localPlayerId: playerId,
  localPlayerName: "Ada"
});

session.on("playerjoin", ({ player }) => console.log("Joined", player));
session.on("playerupdate", ({ player }) => console.log("Presence", player));
session.on("playerleave", ({ playerId }) => console.log("Left", playerId));

session.setReady(true);
session.setName("Ada Lovelace");
console.log(session.getPlayers());

// Release the presence layer separately from the transport room.
session.close();
room.close();
```

Presence frames are exchanged as reliable room messages. Names are limited to 64 characters. RoomSession emits playerjoin, playerupdate, playerleave, localplayerchange, error and close. getPlayers() returns snapshots; changing a returned object does not mutate session state. The local player is included in the returned list and in playerCount.

Presence is descriptive, not an authentication or authority mechanism. The application must authenticate/admit peers before connecting them and must not trust remote ready flags, names or client-reported game outcomes for competitive decisions. RoomSession.close() removes only its own listeners and state; it does not close the underlying TransportRoom.


## Host-coordinated lobby

`Lobby` builds on `RoomSession` and the underlying `TransportRoom`. It synchronizes lobby configuration, teams and the waiting/running/paused phase through reliable snapshots. The configured host is the only peer allowed to publish lobby state. No backend or background server is started.

```ts
import { Lobby, RoomSession, TransportRoom } from "@gamelink-js/core";

const room = new TransportRoom({ gameId: "my-game", roomId, localPlayerId, transport });
const session = new RoomSession({ room, localPlayerId, localPlayerName: "Ada" });
const lobby = new Lobby({ session, minPlayersToStart: 2 });

lobby.on("change", ({ snapshot }) => renderLobby(snapshot));
lobby.on("start", () => beginGame());

// Host-only operations:
lobby.updateConfig({ map: "forest", rounds: 3 });
lobby.createTeam("blue", "Blue");
lobby.assignPlayer(otherPlayerId, "blue");

// Every player sets their own ready state through RoomSession.
session.setReady(true);
// The host starts only after all connected players are ready.
lobby.start();
lobby.pause();
lobby.resume();
lobby.reset();

lobby.close();
session.close();
room.close();
```

A guest constructs Lobby with the same `hostPlayerId` and receives host snapshots; guest-side state mutations throw. Configuration must be JSON-serializable and is limited to 16 KiB by default. Team count defaults to 16, team IDs/names to 64 characters, and the minimum player count to 2. `start()` requires the minimum number of players and every listed player to be connected and ready. Configuration/team edits are locked after start; pause/resume/reset are host-only.

This is a lightweight coordination protocol, not a trusted authority. The host can coordinate lobby state but cannot safely adjudicate competitive game outcomes without a trusted backend. Peer IDs and sender checks do not replace application authentication. Host migration, voting, invitations, matchmaking and game-state synchronization are separate concerns; a lost host is reported through `hostleft` and is not automatically replaced.
