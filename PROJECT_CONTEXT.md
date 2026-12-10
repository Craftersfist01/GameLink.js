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

## Current implementation on the development branch

- TypeScript build configuration and CI.
- Typed event emitter.
- GameLink lifecycle with concurrent-init protection.
- Memory and IndexedDB adapters.
- Typed logical collection facade.
- One-to-one WebRTC peer connection with offer/answer signaling.
- Host-side Room container for attaching existing peers, validating claimed sender IDs, direct sends and broadcasts.
- Separate ordered/reliable and unordered/unreliable data channels.
- Versioned message envelope, game/room scope validation, size limits, bounded duplicate filtering and a buffered-amount guard.
- Unit tests for local storage, lifecycle and signaling/message protocol validation.

## Not implemented or not yet production-verified

- QR encoding/scanning and a manual offer/answer browser demo are implemented; production-ready device pairing and secure identity verification are not.
- Room discovery/invitations/lobby and player presence; current Room only coordinates already-negotiated peer connections.
- Room directory/discovery, invitation flow, lobby and player presence.
- Application ACK tracking, retries and reconnect (transport-level duplicate message IDs are filtered in a bounded cache).
- Shared synchronization, operation log, snapshots and conflict handling.
- IndexedDB indexes, migrations, atomic transactions and browser integration tests.
- Signaling server, TURN deployment and authoritative backend.
- Real-device testing across iPadOS Safari, desktop browsers and restrictive NATs.

Do not claim the current peer primitive or pairing demo is a complete multiplayer system. The peer primitive represents one peer only. The demo manually transfers offer/answer strings using QR or copy/paste; it does not authenticate the other device. A reliable data channel is reliable only while the connection remains alive; the current protocol does not persist or replay messages.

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
6. Run `npm run typecheck`, `npm test` and `npm run build`.
7. Do not claim unimplemented behavior works.
8. Never commit secrets, credentials or private TURN keys.

## Definition of done

A feature is done only when its public contract is documented, behavior is tested, cleanup and failure cases are covered, browser limitations are stated and an example demonstrates actual behavior.

## Engineering sequence

1. Local data: migrations, indexes, atomic transactions, import/export and IndexedDB browser tests.
2. Transport: browser integration tests, signaling-size strategy, improved diagnostics and lifecycle.
3. Pairing/rooms: production signaling transport, secure peer identity, room lifecycle, invitations and lobby (a QR-based manual demo already exists).
4. Reliability: ACK policy, deduplication, reconnect, snapshots and operation log.
5. Game services: chat, teams, turns, timers and score helpers.
6. Hybrid mode: signaling service, TURN deployment guide and authoritative backend example.
7. 1.0: cross-browser/device testing, security review, stable API and tagged release.
