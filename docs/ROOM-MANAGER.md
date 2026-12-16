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


## Player profiles, roles and lobby controls

`room.session.setProfile({ avatar: "blue", level: 4 })` distributes a small JSON profile (up to 32 primitive fields and 4 KiB). `setName`, `setReady`, and `setLocalRole` update the local presence. The configured host can call `room.session.assignRole(playerId, "spectator" | "moderator" | "player")` and that assignment is distributed to connected peers. Roles are descriptive application metadata; never use them alone to authorize valuable actions because P2P identity and role frames require an authenticated trust layer.

The host can call `room.lobby.setLocked(true)` to publish the admission state, `kickPlayer(playerId)` to remove a connected peer, and `startCountdown(5000)` / `cancelCountdown()` to manage a bounded start countdown. `maxPlayersPerTeam` and `allowSpectators` configure team and spectator policy. Lock state is advisory to clients and must be enforced by the admission/signaling layer if it must prevent new connections. Kick closes the current peer connection; it is not a permanent ban.


## Invite lifecycle (optional signaling backend)

Create a version-2 invite with `createRoomInvite({ gameId, roomId, signalingUrl, oneTime: true })`. Pass its `secret`, `inviteId`, `expiresAt`, and `oneTime` into `SignalingClient` as `roomSecret`, `inviteId`, `inviteExpiresAt`, and `inviteOneTime`, with `inviteOnly: true`. The same invite payload must be supplied by the joining peer. A one-time invite lets the host create the room and exactly one guest consume it; subsequent attempts are rejected. The reference Redis adapter enforces consumption atomically across server instances.

The host can revoke the current invite with `signaling.revokeInvite()`. To rotate it, create a replacement invite for the same game and room and call `signaling.rotateInvite(replacementInvite)`. Rotation invalidates the previous secret and ID. These commands are authorized against the authenticated host identity in the single-process hub and the Redis room's recorded host identity in clustered deployments. Reusable invites remain valid until revoked, rotated or expired.

The single-process signaling hub retains invite state in memory while the invite is valid, even if every peer disconnects; a process restart loses that state. The Redis adapter retains invite metadata and one-time consumption until the invite expiry, even after the room becomes empty. Multi-instance deployments should use the included Redis adapter; custom cluster adapters must implement atomic one-time admission plus host-authorized `revokeInvite` and `rotateInvite`. Invite secrets are bearer credentials: do not log them or put them in URL query strings. The invite URL helper keeps the payload in the fragment.
