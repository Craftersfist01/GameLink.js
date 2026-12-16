# RoomManager

`RoomManager` provides a small high-level lifecycle API for applications that manage more than one GameLink room.

```ts
import { RoomManager, createSignalingWebRTCTransportAdapter } from "@gamelink-js/core";

const manager = new RoomManager();
const room = manager.createRoom({
  gameId: "my-game",
  roomId: "match-42",
  localPlayerId: "player-host",
  localPlayerName: "Host",
  transport: transportAdapter
});

room.on("close", () => console.log("Room closed"));
await room.connectPeer("player-guest");
const lobby = room.createLobby({ minPlayersToStart: 2 });

lobby.updateConfig({ map: "forest" });
room.session.setReady(true);

// When a guest joins, use joinRoom with the host's player ID and
// the same game/room identifiers and an adapter configured for that guest.
const guestRoom = manager.joinRoom({
  gameId: "my-game",
  roomId: "match-42",
  localPlayerId: "player-guest",
  hostPlayerId: "player-host",
  transport: guestTransportAdapter
});

manager.leaveRoom("my-game", "match-42");
manager.destroy();
```

## API

- `createRoom(options)`: create a locally managed room; the local player is its configured host.
- `joinRoom(options)`: create a local room session with an expected remote host ID.
- `connectPeer(playerId)` / `removePeer(playerId)`: attach or remove an already discoverable peer through the injected transport.
- `createLobby(options)`: create the existing host-coordinated lobby once the configured host is present in the session.
- `leaveRoom(gameId, roomId)` / `room.leave()`: close one room and release its listeners and connections.
- `getRoom()`, `getRooms()`, `roomCount`: inspect managed local rooms.
- `destroy()`: close all rooms owned by the manager.

The manager supports multiple rooms with the same game ID as long as their room IDs differ. It rejects duplicate game/room keys. Closing a room removes it from the manager automatically.

## Boundaries

This API does not create a signaling server, discover peers, authenticate player identities, reserve capacity, or guarantee a successful WebRTC path. The supplied `PlatformTransportAdapter` owns peer connection/signaling. A host ID is an expected peer identifier, not cryptographic proof. Applications must authenticate peers before connecting them and must not treat a P2P lobby host as trusted authority for competitive game results.

The room manager is local lifecycle orchestration. Invite revocation/one-time consumption, a hosted join page, and secure host migration are separate capabilities and are not provided by this API.
