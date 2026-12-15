# Local-first CRDT synchronization

GameLink's default multiplayer data path is peer-to-peer. A game creates its
`Room`, negotiates WebRTC connections using its chosen signaling method, and
uses `MeshCrdtSync` to exchange CRDT state directly between connected peers.
The SDK does not require a hosted GameLink server for this data path.

## Choose the storage level

- `MeshCrdtSync` keeps CRDT state in memory. Use it when persistence is not
  required or when the application manages snapshots itself.
- `PersistentMeshCrdtSync` stores the room-scoped snapshot in the application's
  local `Database`. Open the database with the IndexedDB adapter to retain
  state across browser reloads.
- The reference backend, PostgreSQL, Redis, replica registry API and signed key
  manifest service are optional deployment components. They are not required
  by the local IndexedDB persistence wrapper or by WebRTC data-channel gossip.

## Local persistent peer-to-peer example

```ts
import {
  Database,
  PersistentMeshCrdtSync,
  Room
} from "@gamelink-js/core";

const database = await Database.open({
  name: "my-game",
  adapter: "indexeddb"
});

const room = new Room({
  gameId: "my-game",
  roomId: "match-1",
  localPlayerId: persistentInstallationId
});

// Attach already-negotiated WebRTC peers to the Room before or after opening
// the wrapper. Signaling can be provided by QR/manual exchange or an optional
// signaling service; CRDT frames travel over the peer data channels.
const mesh = await PersistentMeshCrdtSync.open(room, database, {
  replicaId: persistentInstallationId,
  authorizePeer: id => trustedPeerIds.has(id)
});

mesh.on("synced", ({ peerId }) => {
  // For this durable wrapper, synced is exposed only after the local snapshot
  // has been committed to IndexedDB.
  console.log("Durably synchronized with", peerId);
});

const score = mesh.counter("score");
score.increment(1);

// Local CRDT mutation APIs are synchronous. Await flush before treating the
// current local state as safely committed (for example, before confirming a
// save action to the player).
await mesh.flush();

// A full snapshot is persisted before it is sent to connected peers.
await mesh.syncNow();

// On orderly shutdown, persist the final state before closing the database.
await mesh.close();
room.close();
database.close();
```

Use a unique, stable installation ID as `replicaId`. Keep it while the local
CRDT database is retained. If the database is lost, create a new replica ID;
reusing an old ID after losing its state can make actor sequence numbers
ambiguous.

## When a server is useful

A server can be added when a game needs hosted matchmaking or signaling,
account-backed identity, shared presence, authoritative validation, cross-device
recovery, or centralized key distribution. These are separate capabilities.
A game can use peer-to-peer CRDT synchronization and local IndexedDB storage
without deploying the reference backend.

A peer-to-peer host is still not a trusted authority. Competitive scores,
purchases and other valuable outcomes need trusted validation. Likewise, WebRTC
still needs a signaling exchange to establish connections; that exchange can be
manual or supplied by an optional service.
