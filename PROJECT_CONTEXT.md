# GameLink.js — Project Context

## Mission

Build a reusable, framework-independent TypeScript/JavaScript SDK for browser games. It should provide local persistence, transport, rooms, synchronization and common game services without taking over rendering, game rules or the UI.

Repository: https://github.com/Craftersfist01/GameLink.js

## Architecture rules

- The game owns rendering, game loop, physics and game rules.
- GameLink owns reusable infrastructure only.
- Keep the core small; optional features are modules.
- Never monkey-patch browser globals, inject CSS or mutate game-owned DOM.
- Local-only features must work without a server.
- WebRTC requires signaling; QR is a manual signaling transport, not a NAT/firewall bypass.
- STUN does not guarantee connectivity. TURN may be necessary.
- A P2P host is not trusted against a malicious host.
- Never describe client-side validation as anti-cheat.
- Shared concurrent writes require explicit authority and merge semantics.
- Network payloads are untrusted; validate and bound them.
- Every resource must be released by idempotent cleanup.

## Current implementation on main

- TypeScript build configuration and CI.
- Typed event emitter.
- GameLink lifecycle with concurrent-init protection.
- Memory and IndexedDB adapters.
- Typed logical collection facade with configured field-index lookups.
- Versioned IndexedDB upgrades with synchronous migration callbacks.
- Atomic multi-collection transactions in IndexedDB and staged transactions in memory.
- One-to-one WebRTC peer connection with offer/answer signaling.
- Host-side Room container for attaching existing peers, validating claimed sender IDs, direct sends and broadcasts.
- Separate ordered/reliable and unordered/unreliable data channels.
- Versioned message envelope, game/room scope validation, size limits, bounded duplicate filtering and a buffered-amount guard.
- Application-level ACK frames for reliable messages, bounded retransmission, a capped pending-ACK queue and delivery success/failure events.
- Persistent reliable outbox with bounded storage, ACK-based removal and replay after a replacement peer becomes ready.
- Reconnect manager with bounded exponential backoff, recovery cancellation and an application-provided signaling callback.
- One-peer shared key/value synchronization with bounded operation log, snapshots, tombstones and deterministic last-write-wins conflict resolution.
- Multi-peer state-based CRDT gossip using G-Counter and OR-Set, incremental delta frames, bounded relay paths, allowlist hooks and optional origin signatures.
- OR-Set stable tombstone compaction using actor sequence ranges; tombstone-aware stability watermarks are supplied by the application, with a persistent unique replica ID.
- Database-backed, game/room-scoped CRDT snapshot persistence with load-before-use, queued writes and explicit flush.
- Peer readiness signal when both reliable and unreliable data channels are open.
- QR-based manual offer/answer browser demo.
- Game services: bounded reliable Room chat, local team roster, deterministic turn manager, pausable one-shot timer and local scoreboard/ranking helpers.
- Hybrid backend primitives: authenticated transport-neutral SignalingHub with bounded room admission and offer/answer/ICE relay; optional server-provided ICE/TURN configuration.
- AuthoritativeRoom state engine with serialized actions, authorization callback, optimistic version checks, bounded idempotency ledger and optional atomic snapshot store.
- Node.js hybrid host with coturn REST credential generation, PostgreSQL snapshot persistence and cross-process advisory-lock serialization, authenticated HTTP snapshot/operation API, authenticated SSE snapshot subscriptions with Redis cross-instance fan-out, typed AuthoritativeClient, and Redis multi-instance signaling/rate limiting.
- Unit tests for signaling authentication, routing, concurrent room capacity, authoritative action ordering, persistence, replay and storage failure.
- Unit tests for local storage, lifecycle, signaling/message protocol, peer delivery and room behavior.

## Not implemented or not yet production-verified

- Production TLS/WSS ingress, deployment validation and operational monitoring. The Node.js host includes a Redis-backed multi-instance room directory, presence and signaling relay, distributed IP rate limiting, and authenticated live snapshot fan-out; proxy/TLS operation still needs deployment validation.
- Room discovery/invitations/lobby and player presence; current Room only coordinates already-negotiated peer connections.
- Network-authoritative replication and persistence for team, turn, timer and score state; current helpers are local utilities, while ChatService uses Room reliable broadcast.
- Automatic CRDT replica membership/stability tracking for safe tombstone compaction; authoritative room snapshots and operations now use the PostgreSQL HTTP API.
- IndexedDB browser integration tests and broader upgrade/migration fixtures.
- Production coturn deployment/monitoring and secure TURN secret operations; coturn REST credential generation and an example server configuration are implemented.
- Cryptographic peer authentication and trusted identity binding.
- Real-device testing across iPadOS Safari, desktop browsers and restrictive NATs.
- npm package publication and production-stable 1.0 release.

Do not claim the current peer primitive or pairing demo is a complete multiplayer system. The peer primitive represents one peer only. The demo manually transfers offer/answer strings using QR or copy/paste; it does not authenticate the other device. Application ACKs confirm transport receipt only; they do not prove game processing. The optional outbox persists unacknowledged messages and replays them after a new peer is established, with at-least-once semantics. ReconnectManager automates retry timing but delegates signaling and peer negotiation to the application.

## Coding standards

- TypeScript strict mode.
- Small modules with one responsibility.
- Public APIs need exported types and JSDoc.
- Use `unknown` at untrusted boundaries; validate before casting.
- Avoid `any` unless an external API forces it and the reason is documented.
- Public failures need explicit error types/codes.
- Async APIs must document timeout, retry and cancellation behavior.
- Bound queues, caches, payloads and logs.
- Do not add runtime dependencies without a bundle-size and maintenance rationale.
- Tests must cover success, failure, cleanup and concurrent use.

## Required workflow

1. Read `README.md`, `SPECIFICATION.md` and this file.
2. Inspect existing code before editing.
3. State scope and public API impact.
4. Implement one vertical slice at a time.
5. Add tests and docs with each feature.
6. **Update `README.md` in every pull request whenever implementation, behavior, requirements or project status changes.**
7. Run `npm run typecheck`, `npm test` and `npm run build`.
8. Do not claim unimplemented behavior works.
9. Never commit secrets, credentials or private TURN keys.

## Definition of done

A feature is done only when its public contract is documented, behavior is tested, cleanup and failure cases are covered, browser limitations are stated and an example demonstrates actual behavior.

## Engineering sequence

1. Local data: migration fixtures, import/export and IndexedDB browser integration tests.
2. Transport: browser integration tests, signaling-size strategy, improved diagnostics and lifecycle.
3. Pairing/rooms: production signaling transport, secure peer identity, room lifecycle, invitations and lobby (a QR-based manual demo already exists).
4. Reliability and synchronization: ACK policy, bounded retries, a persistent at-least-once message outbox, application-signaled reconnect, one-peer snapshot/operation synchronization and bounded multi-peer G-Counter/OR-Set gossip are implemented; next are automatic replica stability tracking and server authority.
5. Game services: chat, teams, turns, timers and score helpers.
6. Hybrid mode:
   - [x] Authenticated SignalingHub and AuthoritativeRoom primitives.
   - [x] Runnable Node.js WebSocket host, HMAC token verification, origin/connection/message limits, health endpoint and graceful shutdown.
   - [x] Coturn REST credential issuer and deployment configuration example.
   - [x] PostgreSQL snapshot store with transaction-scoped advisory locks.
   - [x] Authenticated HTTP API for snapshots and idempotent authoritative operations.
   - [x] Redis multi-instance room membership, presence, signaling relay and distributed IP rate limiting.
   - [ ] Production TLS/WSS ingress, live coturn deployment, monitoring and real deployment validation.
7. 1.0: cross-browser/device testing, security review, stable API and tagged release.
