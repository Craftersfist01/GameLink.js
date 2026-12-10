# GameLink.js — Project Context

## Mission

Build a reusable, framework-free JavaScript/TypeScript SDK for browser games. It should make local persistence, networking, rooms, multiplayer state, synchronization and common game utilities easy to integrate through one consistent API.

Repository: https://github.com/Craftersfist01/GameLink.js

## Non-negotiable architecture rules

- The game owns rendering, game loop, physics and game rules.
- GameLink owns reusable infrastructure only.
- Keep the core small; optional features are modules.
- No global browser monkey-patching, no CSS injection and no unsolicited DOM changes.
- Local-only features must work without a server.
- WebRTC requires signaling; QR is a manual signaling transport, not a magic network bypass.
- STUN does not guarantee connectivity. TURN may be necessary.
- P2P host data is not trusted for competitive outcomes.
- Do not describe client-side validation as anti-cheat.
- Shared concurrent writes require explicit authority/merge semantics.
- Do not silently drop, duplicate or overwrite important operations.
- All network payloads are untrusted and must be validated and size-limited.
- Every resource must be released by idempotent `destroy()`.

## Current implementation

Version 0.1.0 is a starting scaffold:
- TypeScript build configuration.
- Typed event emitter.
- GameLink instance lifecycle.
- Initial Memory and IndexedDB adapter abstractions.

Before extending database functionality, review IndexedDB schema creation and transaction behavior. Do not assume the current adapters are production-ready. Add tests before changing contracts.

Not implemented yet:
- WebRTC, QR pairing, signaling, STUN/TURN.
- Rooms, players, lobby, chat and teams.
- Reliable message protocol, ACK, deduplication and reconnect.
- Shared synchronization, operation log, snapshots and conflict handling.
- Remote database/backend adapters.
- Browser integration tests and CI.

## Coding standards

- TypeScript strict mode.
- Prefer small modules with one responsibility.
- Public APIs need exported types and JSDoc.
- Use `unknown` at untrusted boundaries; validate before casting.
- Avoid `any` unless an external API forces it and the reason is documented.
- Use explicit error classes/codes for public failures.
- Async APIs must document cancellation, timeout and retry behavior.
- Bound queues, caches and logs.
- Do not add a runtime dependency without explaining bundle size and maintenance trade-offs.
- Tests must cover success, failure, cleanup and concurrent use.

## Required workflow for agents

1. Read `README.md`, `SPECIFICATION.md` and this file.
2. Inspect existing code before editing.
3. State the exact scope and public API impact.
4. Implement one vertical slice at a time.
5. Add unit tests and update docs in the same change.
6. Run `npm run typecheck`, `npm test` and `npm run build`.
7. Report unimplemented behavior honestly; do not use placeholder methods that appear functional.
8. Never commit secrets, credentials or private TURN keys.

## Definition of done

A feature is done only when:
- Its public contract is documented.
- Its behavior is tested.
- Errors and lifecycle cleanup are covered.
- It does not break unrelated modules.
- Browser support and limitations are stated.
- The example demonstrates actual working behavior.

## First engineering priorities

1. Fix and test IndexedDB schema management; current object-store design needs review before use.
2. Add test configuration and core/database unit tests.
3. Define typed error and capability models.
4. Implement the WebRTC transport behind an interface.
5. Implement manual QR offer/answer signaling with bounded payload handling.
6. Add message envelope, validation, ACK/dedup and backpressure.
7. Add small-room host topology and explicit authority model.