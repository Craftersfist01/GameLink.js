# Current API

This document describes only functionality implemented in the repository. Planned networking APIs are intentionally omitted.

## Create and initialize

```ts
import { GameLink } from "./src";

const game = new GameLink({
  gameId: "my-game",
  playerName: "Player 1",
  database: {
    name: "my-game-data",
    adapter: "indexeddb" // or "memory"
  }
});

await game.init();
```

Options:
- `gameId` (required): identifies the game and forms the default database name.
- `playerName` (optional): local display name; defaults to `Player`.
- `debug` (optional): reserved for diagnostics.
- `database.name` (optional): IndexedDB database name.
- `database.version` (optional): IndexedDB schema version.
- `database.adapter` (optional): `indexeddb` or `memory`. Defaults to IndexedDB when available, otherwise Memory.

Concurrent calls to `init()` share the same initialization operation. An instance destroyed during initialization closes the database when opening completes and rejects initialization.

## Instance properties and lifecycle

- `game.gameId`
- `game.playerId`
- `game.playerName`
- `game.db` — available after successful `init()`.
- `game.isInitialized`
- `game.isDestroyed`

`destroy()` is idempotent. A destroyed instance cannot be initialized again; create a new instance instead.

## Events

```ts
const offReady = game.on("ready", ({ gameId }) => console.log(gameId));
game.on("error", ({ error }) => console.error(error));
game.on("destroyed", () => console.log("closed"));
offReady();
```

Supported events: `ready`, `error`, `destroyed`. Event subscriptions return an unsubscribe function.

## Database methods

The database keeps the low-level collection/key methods:

```ts
await game.db.set("settings", "audio", { enabled: true });
const audio = await game.db.get<{ enabled: boolean }>("settings", "audio");
await game.db.delete("settings", "audio");
await game.db.getAll("settings");
await game.db.clear("settings");
```

## Typed collections

A typed collection is a convenient view over one logical collection:

```ts
interface Player {
  name: string;
  score: number;
}

const players = game.db.collection<Player>("players");
await players.set("p1", { name: "Ada", score: 12 });

const player = await players.get("p1");
const allPlayers = await players.getAll();

await players.delete("p1");
await players.clear();
```

Collection methods: `get`, `set`, `delete`, `getAll` and `clear`. Collection names must not be empty. This API does not yet provide indexes, query predicates, schema migrations, transactions, change feeds or remote synchronization.

## Browser global bundle

Build with `npm run build`, then load `dist/gamelink.global.js`. The IIFE exports are exposed under the `GameLink` namespace:

```html
<script src="./dist/gamelink.global.js"></script>
<script>
  const game = new GameLink.GameLink({ gameId: "my-game" });
  await game.init();
</script>
```

WebRTC, QR pairing, rooms, chat and synchronization are not implemented yet.
