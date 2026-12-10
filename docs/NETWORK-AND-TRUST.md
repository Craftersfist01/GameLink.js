# Networking and Data Trust Boundaries

GameLink supports a local-only mode and is being extended toward peer-to-peer and hybrid deployments. The transport code in the current branch is an early WebRTC peer primitive, not a complete room or multiplayer system.

## Implemented WebRTC peer primitive

`PeerConnection` represents exactly one remote peer. It provides:
- WebRTC offer/answer creation with complete ICE gathering (non-trickle signaling).
- Separate ordered/reliable and unordered/unreliable data channels.
- Versioned JSON message envelopes.
- Game/room scope validation for signals and messages.
- Message-size limits and a buffered-amount backpressure guard.
- Connection-state, message, error and close events.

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

host.on("message", message => console.log(message.type, message.payload));
guest.on("message", message => console.log(message.type, message.payload));
```

The application is responsible for encoding/decoding the returned strings as QR content or transferring them through another signaling path. The current primitive does not generate QR images, create rooms, reconnect peers, acknowledge application messages or synchronize state. ICE gathering is non-trickle and has a configurable timeout. Large SDP strings may not fit in a practical QR code; use a short-lived signaling service for those cases.

## WebRTC connection setup

WebRTC peers need a signaling path to exchange session descriptions and ICE candidates. Manual QR signaling is one possible exchange method for small sessions, not a scalable room directory or a NAT/firewall bypass.

STUN helps peers discover candidate network paths. TURN relays traffic when direct paths cannot be established. A STUN server alone cannot guarantee connectivity on every network. Pass ICE server configuration from the host application; never embed private TURN credentials in a public bundle.

## Delivery guarantees

An ordered reliable WebRTC DataChannel provides ordered reliable delivery while that channel/session remains alive. It does not persist messages across disconnection or page termination. The unreliable channel intentionally allows loss and reordering and is appropriate only for replaceable state samples.

The current message envelope includes a message ID and per-connection sequence number, but the SDK does not yet implement ACK tracking, retries or deduplication. Do not treat a successful `send()` as proof that the remote game processed the message.

A production recovery protocol needs bounded ACK tracking, retry policy with backoff and expiration, deduplication at the receiver, per-sender cursors, snapshots and replayable operations.

## Concurrent updates

Never resolve all conflicts by blindly replacing the whole game state with the last received object. Use domain-specific operations. Local IndexedDB transactions are atomic only within the local database; they do not create a distributed transaction across devices.

## Authority

A room host is convenient but is not trusted against a malicious host. Clients can modify their JavaScript and fabricate messages. Competitive scores, purchases and public rankings need a trusted backend that validates player identity, authorization, legal state transitions and outcomes.

## Browser lifecycle

Safari and other browsers may throttle or suspend background tabs. iPadOS may freeze a page when it is backgrounded. GameLink cannot promise an always-running background service.