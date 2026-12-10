# Current API

This document describes only the API implemented in the current foundation.

## Create and initialize

```ts
import { GameLink } from "@gamelink-js/core";

const game = new GameLink({
  gameId: "my-game",
  playerName: "Player 1",
  debug: false,
  database: {
    name: "my-game-data",
    adapter: "indexeddb" // or "memory"
  }
});

await game.init();
```

Options:
- `gameId` (required): isolates the local database name and identifies the game.
- `playerName` (optional): local display name; defaults to `Player`.
- `debug` (optional): reserved for future diagnostics.
- `database.name` (optional): IndexedDB database name.
- `database.version` (optional): IndexedDB schema version.
- `database.adapter` (optional): `indexeddb` or `memory`. Defaults to IndexedDB when available, otherwise Memory.

## Instance properties

- `game.gameId`
- `game.playerId`
- `game.playerName`
- `game.db` — available after `init()`.
- `game.isInitialized`

## Events

```ts
const off = game.on("ready", ({ gameId }) => console.log(gameId));
game.on("error", ({ error }) => console.error(error));
game.on("destroyed", () => console.log("closed"));
off();
```

Supported events: `ready`, `error`, `destroyed`. Event subscriptions return an unsubscribe function.

## Database

```ts
await game.db.set("players", "p1", { name: "Ada", score: 0 });
const player = await game.db.get<{ name: string; score: number }>("players", "p1");
const allPlayers = await game.db.getAll("players");
await game.db.delete("players", "p1");
await game.db.clear("players");
```

The current adapter API is deliberately minimal. It does not yet provide indexes, queries, cross-device transactions, change feeds or remote synchronization.

## Cleanup

```ts
await game.destroy();
```

Destroy is idempotent and closes the local database connection. A destroyed instance cannot be initialized again; create a new instance instead.

## Browser global bundle

The IIFE bundle is intended to expose the module exports under the `GameLink` global namespace. The constructor is therefore accessed as `GameLink.GameLink`:

```html
<script src="./dist/gamelink.global.js"></script>
<script>
  const game = new GameLink.GameLink({ gameId: "my-game" });
  game.init();
</script>
```

Networking, QR pairing, rooms, chat and sync are not implemented in this release.