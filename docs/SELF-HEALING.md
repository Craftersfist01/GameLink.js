# Lightweight Self-Healing

GameLink's self-healing coordinator is event-driven. It performs no polling, creates no
worker, and sends no network traffic by itself. In normal operation it is idle.

## Usage

```ts
import { GameLink } from "@gamelink-js/core";

const game = new GameLink({
  gameId: "my-game",
  selfHealing: {
    mode: "safe",
    maxAttempts: 3
  }
});

game.selfHealing.registerRepair("peer-disconnected", async ({ attempt }) => {
  // Delegate to the application's existing reconnect flow.
  // Return false or throw when recovery did not succeed.
  return reconnectUsingExistingFlow(attempt);
});

await game.init();

// Report only when an existing subsystem detects a real fault.
await game.selfHealing.report({
  id: "peer-disconnected",
  reason: "WebRTC connection failed"
});

await game.destroy();
```

## Modes

- `safe` (default): executes only repairs registered with risk `safe`.
- `auto`: executes both `safe` and `guarded` repairs.
- `manual`: emits `manualrequired` without executing a repair.

The engine defaults to enabled. Set `selfHealing: false` to disable it, or pass
`{ enabled: false }`.

## Resource and safety behavior

- No intervals, polling loops, workers, or independent heartbeats.
- No repair is run until an incident is reported.
- Duplicate reports for an active incident share one promise.
- Repeated reports are rate-limited by a per-incident cooldown.
- A repair has a bounded attempt count and exponential retry delay.
- Repair handlers are supplied by the owning subsystem; the coordinator does not
  invent reconnection credentials, overwrite state, or modify application code.
- Call `game.destroy()` to release registrations and listeners.

## Built-in subsystem integrations

Pass the same `game.selfHealing` instance to the subsystems that should participate.
Each integration is opt-in; without the option, existing subsystem behavior is unchanged.

```ts
import { GameLink, MeshCrdtSync, ReconnectManager, ReliableOutbox } from "@gamelink-js/core";

const game = new GameLink({
  gameId: "my-game",
  selfHealing: { mode: "safe", maxAttempts: 3 }
});
await game.init();

const outbox = new ReliableOutbox(game.db, {
  gameId: "my-game",
  roomId: "room-1",
  selfHealing: game.selfHealing
});

const reconnect = new ReconnectManager(peer, {
  outbox,
  selfHealing: game.selfHealing,
  connect: async ({ attempt, previousPeer }) =>
    negotiateReplacementPeer({ attempt, previousPeer })
});

const mesh = new MeshCrdtSync(room, {
  selfHealing: game.selfHealing
});
```

- **ReconnectManager** reports when its own bounded retries are exhausted. Self-healing may start one additional bounded reconnect cycle for that outage. It reuses the configured signaling callback; it does not create a signaling service. The recovery allowance resets after a successful connection.
- **MeshCrdtSync** reports failed sends and retries a full state-based snapshot. CRDT merges are idempotent; the resync is limited to two attempts per incident. `PersistentMeshCrdtSync` passes the same option through and persists before broadcasting.
- **ReliableOutbox** can retry a persisted message after transport delivery failure when its peer is still ready. This is marked `guarded`, because replay is at-least-once and the remote game may already have processed the message before its ACK was lost. It runs only in `mode: "auto"`; in `safe` mode the engine emits `manualrequired`. Keep message handlers idempotent.

A repair may override the engine-wide attempt count:

```ts
game.selfHealing.registerRepair(
  "custom-recovery",
  async () => recoverApplicationState(),
  "safe",
  { maxAttempts: 1 }
);
```

The retry override is still bounded by the same event-driven scheduling and cooldown rules. Closing the owning subsystem unregisters its repair. `game.destroy()` closes the coordinator and cancels pending retry delays.
