# GameLink.js

**A modular, framework-agnostic SDK for browser games.**

GameLink.js provides a consistent foundation for local persistence and browser-game infrastructure. The project is developed in testable milestones; planned functionality is not presented as complete until browser behavior has been verified.

## Development status

The current development branch includes:
- GameLink lifecycle and typed events.
- Memory and IndexedDB storage adapters with a typed collection facade.
- A one-to-one WebRTC peer primitive with offer/answer signaling.
- A host-side room container for attaching peers, sending direct messages and broadcasting to attached peers.
- Separate reliable and unreliable data channels.
- Versioned, size-limited message envelopes, bounded duplicate filtering and backpressure checks.
- Unit tests for local storage, lifecycle and protocol validation.

Still outstanding: QR image generation, room discovery/invitations/lobby and player presence, ACK/retry/deduplication, reconnect, state synchronization, game services, signaling/TURN deployment and real-device browser testing. This is not yet a production-ready multiplayer SDK.

## Installation

The package is not yet published to npm. For development:

```sh
git clone https://github.com/Craftersfist01/GameLink.js.git
cd GameLink.js
npm install
npm run typecheck
npm test
npm run build
```

## Quick start

```ts
import { GameLink } from "./src";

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
await game.destroy();
```

## WebRTC peer handshake

```ts
import { PeerConnection } from "./src";

const host = new PeerConnection({
  gameId: "my-game",
  roomId: "room-1",
  playerId: "host",
  iceServers: [{ urls: "stun:stun.example.org:3478" }]
});
const offer = await host.createOffer();
// Transfer offer to the other device, for example using a QR encoder.

const guest = new PeerConnection({
  gameId: "my-game",
  roomId: "room-1",
  playerId: "guest",
  iceServers: [{ urls: "stun:stun.example.org:3478" }]
});
const answer = await guest.acceptOffer(offer);
// Transfer answer back to the host.
await host.acceptAnswer(answer);

host.on("message", message => console.log(message.type, message.payload));
guest.send("hello", { text: "Hi!" });
```

The SDK returns signaling strings; the application supplies the QR encoder or signaling transport. ICE gathering is non-trickle, so large SDP strings may not fit in a QR code.

Once each peer has been negotiated, attach it to a host-side `Room` to manage a small group:

```ts
import { Room } from "./src";
const room = new Room({ gameId: "my-game", roomId: "room-1", localPlayerId: "host", maxPeers: 4 });
room.attachPeer("guest-1", guestPeer);
room.on("message", ({ playerId, message }) => console.log(playerId, message));
room.broadcast("round-start", { round: 1 });
room.close();
```

`Room` manages already-connected peers only; it is not a matchmaking, invitation, authentication or reconnect service. See [Current API](./docs/API.md) for the full contract.

## Planned milestones

1. **Local data:** schema migrations, indexes, atomic local transactions, import/export and browser tests.
2. **Transport:** browser integration tests, improved diagnostics and connection lifecycle.
3. **Pairing and rooms:** QR workflow, room lifecycle, player presence and lobby.
4. **Reliability:** ACK policy, deduplication, reconnect, snapshots and operation-log synchronization.
5. **Game services:** chat, teams, turns, timers and score helpers.
6. **Hybrid networking:** optional signaling service, TURN deployment guide and authoritative backend example.
7. **1.0:** cross-browser/device tests, security review, stable API and tagged release.

## Network and trust limitations

WebRTC needs signaling to exchange connection descriptions. QR can transport this information manually for small sessions, but it does not bypass NAT or firewalls. STUN helps discover paths; TURN relays traffic when direct connectivity fails. Some networks require TURN.

A peer-to-peer host is not a trusted authority. Competitive scores, purchases and global rankings need server-side validation. Browser tabs may be suspended in the background, especially on iPadOS.

## Documentation

- [Technical specification](./SPECIFICATION.md)
- [Current API](./docs/API.md)
- [Network and trust boundaries](./docs/NETWORK-AND-TRUST.md)
- [Project context for contributors and AI agents](./PROJECT_CONTEXT.md)

## License

MIT. See [LICENSE](./LICENSE).
