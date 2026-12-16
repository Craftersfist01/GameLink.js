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
