# GameLink.js

**A modular, framework-agnostic SDK for browser games.**

GameLink.js is intended to give HTML5 games a consistent API for local persistence, multiplayer networking, synchronization and common game services. It is designed to work with plain JavaScript and TypeScript, without requiring a UI framework.

> **Development status:** early foundation (0.1.0). The current code contains the SDK lifecycle, typed events and initial database adapters. WebRTC, QR pairing, rooms, synchronization and server adapters are planned and are not implemented yet.

## Goals

- One small, consistent API across different browser games.
- Use from a CDN or from a locally bundled file.
- Optional modules: games only initialize what they need.
- Local-first storage with explicit adapters.
- Peer-to-peer networking where browser and network conditions allow it.
- Optional signaling, TURN and authoritative backend services.
- Safe handling of concurrent updates, duplicate messages and reconnects.
- No modification of the host game's globals, CSS or DOM.

## Installation

### npm

```sh
npm install @gamelink-js/core
```

### Local file

Build the library with `npm run build` and copy `dist/gamelink.global.js` into your game.

### CDN

After a tagged release is published, use a pinned version:

```html
<script src="https://cdn.jsdelivr.net/gh/Craftersfist01/GameLink.js@v0.1.0/dist/gamelink.global.js"></script>
```

The classic browser bundle exposes the module exports under the `GameLink` global namespace. The constructor is accessed as `GameLink.GameLink`. CDN output is not available until a release build has been generated and published. Do not use an unpinned `@main` URL for production games.

## Current API foundation

```ts
import { GameLink } from "@gamelink-js/core";

const game = new GameLink({
  gameId: "my-browser-game",
  playerName: "Player 1",
  debug: true,
  database: {
    name: "my-browser-game",
    adapter: "memory"
  }
});

game.on("ready", ({ gameId }) => {
  console.log("GameLink ready:", gameId);
});

await game.init();

await game.db.set("settings", "audio", { enabled: true });
const audio = await game.db.get("settings", "audio");

await game.destroy();
```

The current database API is intentionally small. More collection/query/transaction features will be introduced only with defined consistency semantics.

## Architecture

- **Core:** instance lifecycle, configuration, typed events and module lifecycle.
- **Database:** local persistence adapters and schema management.
- **Network:** WebRTC transport, reliable/unreliable channels and signaling.
- **Rooms:** room lifecycle, player presence, lobby and teams.
- **Sync:** snapshots, operation log, versioning, conflict handling and offline queue.
- **Game services:** chat, timers, scores, inventory, turns, replays and tournaments.
- **Backend adapters:** optional signaling, relay and authoritative persistence services.

See [SPECIFICATION.md](./SPECIFICATION.md) for design rules and [PROJECT_CONTEXT.md](./PROJECT_CONTEXT.md) for contributor/agent guidance.

## Important network and trust limits

WebRTC does not remove the need for signaling. QR codes can manually exchange offer/answer data for a small number of peers, but this is a pairing method, not a scalable room directory. STUN helps discover connectivity paths; TURN relays traffic when direct connectivity fails. Some networks will not connect without TURN.

A peer-to-peer host is not a trusted authority. It can disconnect, lie or be modified by a player. Competitive scores, purchases, global rankings and other valuable outcomes require a trusted server or a verifiable protocol with clearly stated limitations.

Browsers may suspend background tabs, especially on iPadOS. GameLink cannot promise continuous background execution.

## Development

Requirements: Node.js 18+.

```sh
npm install
npm run typecheck
npm test
npm run build
```

## License

MIT. See [LICENSE](./LICENSE).