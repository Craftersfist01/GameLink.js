# Networking and Data Trust Boundaries

GameLink supports a local-only mode and is being extended toward peer-to-peer and hybrid deployments. The current WebRTC implementation is an early peer primitive, not a complete multiplayer system.

## Implemented WebRTC peer primitive

`PeerConnection` represents exactly one remote peer. It provides:
- WebRTC offer/answer creation with complete ICE gathering (non-trickle signaling).
- Separate ordered/reliable and unordered/unreliable data channels.
- Versioned JSON message envelopes.
- Game/room scope validation for signals and messages.
- Message-size limits and a buffered-amount backpressure guard.
- Application ACK frames for reliable messages.
- Bounded retransmissions, pending-ACK queue limits and delivery-failure events.
- Bounded duplicate filtering; duplicate reliable messages are acknowledged again but delivered to application listeners only once within the retention window.
- Connection-state, message, acknowledgement, delivery-failure, error and close events.

Example handshake:

```ts
// Device A: create a peer and show this string as a QR code.
const host = new PeerConnection({
  gameId: "my-game",
  roomId: "room-123",
  playerId: "host",
  iceServers: [{ urls: "stun:stun.example.org:3478" }]
});
const offerText = await host.createOffer();

// Device B: scan/read the offer string and create its answer.
const guest = new PeerConnection({
  gameId: "my-game",
  roomId: "room-123",
  playerId: "guest",
  iceServers: [{ urls: "stun:stun.example.org:3478" }]
});
const answerText = await guest.acceptOffer(offerText);

// Transfer answerText back to device A, then:
await host.acceptAnswer(answerText);

host.on("messageacknowledged", ({ messageId }) => console.log("ACK", messageId));
host.on("messagedeliveryfailed", ({ messageId, error }) => console.error(messageId, error));
host.on("message", message => console.log(message.type, message.payload));
guest.on("message", message => console.log(message.type, message.payload));
```

The application is responsible for encoding/decoding the returned strings as QR content or transferring them through another signaling path. The current primitive does not create rooms, reconnect peers, authenticate identities or synchronize shared state. ICE gathering is non-trickle and has a configurable timeout. Large SDP strings may not fit in a practical QR code; use a short-lived signaling service for those cases.

## Reliable message delivery

Reliable application messages are tracked until the remote GameLink peer returns an ACK. If no ACK arrives before the configured timeout, the sender retransmits the same message ID up to the configured retry limit. The defaults are 2 seconds, 3 retries and 256 pending ACKs per peer. The retry queue is bounded.

The receiver sends an ACK for every valid reliable envelope, including duplicates. It emits a duplicate message to application listeners only once within its bounded in-memory deduplication window. Applications can observe `messageacknowledged` and `messagedeliveryfailed`.

An ACK means only that the remote GameLink transport accepted the envelope. It is not proof that the game processed the message, authorized the action or accepted its outcome. ACK state is held in memory and is cleared when the peer connection closes. Messages are not persisted or replayed after disconnection. The unreliable channel intentionally has no ACK/retry guarantee.

A production recovery protocol still needs durable operation IDs/cursors, snapshots, replay policy and explicit reconnect behavior.

## WebRTC connection setup

WebRTC peers need a signaling path to exchange session descriptions and ICE candidates. Manual QR signaling is one possible exchange method for small sessions, not a scalable room directory or a NAT/firewall bypass.

STUN helps peers discover candidate network paths. TURN relays traffic when direct paths cannot be established. A STUN server alone cannot guarantee connectivity on every network. Pass ICE server configuration from the host application; never embed private TURN credentials in a public bundle.

## Concurrent updates

Never resolve all conflicts by blindly replacing the whole game state with the last received object. Use domain-specific operations. Local IndexedDB transactions are atomic only within the local database; they do not create a distributed transaction across devices.

## Authority

A room host is convenient but is not trusted against a malicious host. Clients can modify their JavaScript and fabricate messages. Competitive scores, purchases and public rankings need a trusted backend that validates player identity, authorization, legal state transitions and outcomes.

## Browser lifecycle

Safari and other browsers may throttle or suspend background tabs. iPadOS may freeze a page when it is backgrounded. GameLink cannot promise an always-running background service.
