# Networking and Data Trust Boundaries

GameLink is designed to support standalone, peer-to-peer and hybrid deployments. These modes have different guarantees.

## WebRTC connection setup

WebRTC peers need a signaling path to exchange session descriptions and ICE candidates. GameLink plans two options:

- Manual QR signaling: one peer displays an offer and the other returns an answer. This avoids a dedicated signaling service but is manual and best suited to small sessions.
- Signaling service: peers exchange setup messages through a lightweight service. The service need not relay application data when direct P2P works.

STUN helps peers discover candidate network paths. TURN relays traffic when direct paths cannot be established. A public STUN server alone cannot guarantee connectivity on every network.

## Delivery guarantees

A reliable ordered WebRTC DataChannel provides ordered reliable delivery while that channel/session remains alive. It does not persist messages across disconnection or page termination.

To support recovery, the application protocol needs:
- unique message and operation IDs;
- bounded ACK tracking;
- retry policy with backoff and expiration;
- deduplication at the receiver;
- per-sender sequence/cursor tracking;
- snapshots and replayable operations;
- bounded queues and backpressure.

An ACK confirms a defined processing stage only. The API must distinguish received, validated, committed and applied acknowledgements.

## Concurrent updates

Never resolve all conflicts by blindly replacing the whole game state with the last received object.

Use domain-specific operations. For example, an authoritative score increment can be validated and applied once by the room authority. A collaborative drawing may use CRDT operations. A player position is usually transient and can be superseded by a newer sample.

Local IndexedDB transactions are atomic only within the local database. They do not create a distributed transaction across devices.

## Authority

A room host is convenient but is not trusted against a malicious host. Clients can modify their JavaScript and fabricate messages.

For valuable or competitive results, use a trusted backend that validates:
- player identity and authorization;
- legal state transitions;
- score changes and match outcomes;
- rate limits and replay protection.

Do not put backend secrets in the browser SDK.

## Browser lifecycle

Safari and other browsers may throttle or suspend background tabs. iPadOS may freeze a page when it is backgrounded. GameLink must expose connection state and recovery hooks; it cannot promise an always-running background service.