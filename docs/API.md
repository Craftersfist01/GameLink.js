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

Offer/answer strings are scoped to the configured game and room. The application must transfer them, for example with a QR encoder. This library does not currently generate QR images.

Two data channels are created by the offerer:
- `reliable`: ordered and retransmitted by WebRTC.
- `unreliable`: unordered and configured with zero retransmissions; messages may be lost.

`send()` returns a message ID. It does not mean the other game has processed the message. There is no application ACK, retry, deduplication or persistence across disconnects yet.

## Browser requirements and limitations

The peer transport requires browser WebRTC support and a secure context in production. STUN/TURN settings depend on the deployment network. Manual QR signaling can become impractical when SDP and ICE candidates are large. A signaling service is the next step for robust pairing.

A P2P peer is not a trusted authority. Do not use client-reported values as authoritative competitive scores, purchases or leaderboard results.
