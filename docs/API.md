# Current API

This document describes only functionality implemented in the repository. Planned room and synchronization APIs are intentionally omitted.

## GameLink lifecycle

```ts
import { GameLink } from "./src";

const game = new GameLink({
  gameId: "my-game",
  playerName: "Player 1",
  database: { adapter: "indexeddb" }
});
await game.init();
await game.destroy();
```

Concurrent calls to `init()` share one initialization. A destroyed instance cannot be initialized again. The `ready`, `error` and `destroyed` events are available through `game.on()`.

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

Collections expose `get`, `set`, `delete`, `getAll` and `clear`. Indexes, query predicates, schema migrations and transactions are not implemented yet.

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
peer.on("error", ({ error }) => console.error(error));

// Initiating side:
const offerText = await peer.createOffer();
// Transfer offerText to the other device.

// Receiving side:
const answerText = await peer.acceptOffer(offerText);
// Transfer answerText to the initiating side.

// Initiating side:
await peer.acceptAnswer(answerText);

peer.send("player-ready", { ready: true });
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

Offer/answer strings are scoped to the configured game and room. The SDK core does not generate or scan QR images; the companion browser example in `examples/pairing-demo` demonstrates QR generation, camera scanning and a complete offer/answer round-trip.

Two data channels are created by the offerer:
- `reliable`: ordered and retransmitted by WebRTC.
- `unreliable`: unordered and configured with zero retransmissions; messages may be lost.

`send()` returns a message ID. It does not mean the other game has processed the message. Duplicate message IDs are filtered in a bounded in-memory cache (default: 4096 IDs for 5 minutes). There is no application ACK, retry or persistence across disconnects yet; the deduplication cache is cleared when the peer closes.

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

The supplied remote player ID is an application-level claim, not cryptographic authentication. Room membership, invitation codes, presence discovery, host migration, reconnect and message acknowledgements are not implemented.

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
