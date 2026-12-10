# GameLink.js

**A modular, framework-agnostic SDK for browser games.**

GameLink.js provides a consistent foundation for local persistence and browser-game infrastructure. The project is being developed in small, testable milestones; planned multiplayer features are not presented as implemented until their browser behavior has been verified.

## Development status

Current branch work adds a typed collection facade and makes GameLink initialization safe when multiple callers invoke it concurrently. The current release remains an early foundation. WebRTC, QR pairing, rooms, synchronization and server adapters are not implemented yet.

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

game.on("ready", ({ gameId }) => console.log("Ready:", gameId));
await game.init();

const players = game.db.collection<Player>("players");
await players.set("p1", { name: "Ada", score: 0 });
const player = await players.get("p1");

await game.destroy();
```

For plain JavaScript, build the library and load `dist/gamelink.global.js`. The current IIFE build exposes exports under the `GameLink` global namespace.

## Current functionality

- Per-instance lifecycle with idempotent cleanup.
- Typed event emitter.
- Memory storage for tests and ephemeral sessions.
- IndexedDB storage for browser persistence.
- Typed logical collections with get, set, delete, getAll and clear.
- CI checks for typecheck, unit tests and production bundle generation.

## Planned milestones

1. **Local data:** schema migrations, indexes, atomic local transactions, import/export and browser tests.
2. **Transport:** WebRTC peer abstraction, data channels, protocol validation, limits and backpressure.
3. **Pairing and rooms:** manual QR signaling, room lifecycle, player presence and lobby.
4. **Reliability:** ACK policy, deduplication, reconnect, snapshots and operation-log synchronization.
5. **Game services:** chat, teams, turns, timers and score helpers.
6. **Hybrid networking:** optional signaling service, TURN deployment guide and authoritative backend example.
7. **1.0:** cross-browser/device tests, security review, stable API and tagged release.

## Network and trust limitations

WebRTC needs signaling to exchange connection descriptions. QR can transport this information manually for small sessions, but it does not bypass NAT or firewalls. STUN helps discover paths; TURN relays traffic when direct connectivity fails. Some networks require TURN.

A peer-to-peer host is not a trusted authority. Competitive scores, purchases and global rankings need server-side validation or a separately reviewed verifiable protocol. Browser tabs may be suspended in the background, especially on iPadOS.

## Documentation

- [Technical specification](./SPECIFICATION.md)
- [Current API](./docs/API.md)
- [Network and trust boundaries](./docs/NETWORK-AND-TRUST.md)
- [Project context for contributors and AI agents](./PROJECT_CONTEXT.md)

## License

MIT. See [LICENSE](./LICENSE).
