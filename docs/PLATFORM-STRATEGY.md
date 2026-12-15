# Platform strategy

GameLink.js is web-first, not browser-only. The public API and protocol should remain portable, while platform-specific capabilities are supplied through adapters.

## Support policy

| Environment | Current position | Integration |
| --- | --- | --- |
| Plain HTML + JavaScript | Primary target | Standalone IIFE bundle via a script tag |
| JavaScript / TypeScript web apps | Primary target | ESM package import |
| React, Vue, Svelte and similar | Supported through the framework-agnostic API | Use the same ESM API; framework hooks/components can live in separate optional packages |
| Browser-based game engines | Target | Use the JavaScript package where the engine exposes browser APIs |
| Node.js | Partial / service-side | Backend examples and server-side primitives; browser WebRTC APIs are not assumed to exist |
| Godot, Unity, Unreal and native apps | Not yet a direct integration | Require dedicated adapters or a bridge; the TypeScript browser SDK is not a native SDK |

Do not describe native engines as supported until an adapter has its own integration tests and a working example.

## Layer boundaries

1. **Core contracts:** IDs, message envelopes, serialization, validation, CRDT merge rules and service interfaces. Keep these independent of DOM, IndexedDB, WebRTC and Node.js.
2. **Platform adapters:** storage, peer transport, timers, cryptography and lifecycle. The browser implementation can use IndexedDB, WebRTC and WebCrypto. Other environments provide their own implementations.
3. **Application API:** GameLink, collections, rooms and game services. This layer should depend on contracts, not directly on a specific browser global wherever practical.
4. **Optional server components:** signaling, authoritative state and deployment services. They must remain opt-in and must not be required for local storage or direct peer-to-peer operation.

## Adapter requirements

An adapter should:
- implement a documented TypeScript interface (or the equivalent contract in another language);
- preserve the same protocol versioning, size limits, ordering and delivery guarantees;
- declare which capabilities it supports instead of silently pretending all features exist;
- have conformance tests shared with the browser implementation;
- close resources deterministically when a game session ends.

For a native engine, prefer a small, versioned bridge protocol over reimplementing all game logic. The engine adapter should translate native events and data into the GameLink protocol; it should not change CRDT semantics or security rules.

## Important limits

- IndexedDB is browser storage, not a universal persistence layer. Native platforms need a storage adapter.
- WebRTC is widely available in modern browsers but is not guaranteed in every runtime. Native engines need a compatible peer transport adapter.
- WebCrypto and native cryptography must agree on algorithms, encodings and key formats before signed frames can interoperate.
- A peer-to-peer connection does not make a client authoritative or trustworthy.
- The default architecture remains local-first and peer-to-peer. A persistent backend is optional and only needed for features such as centralized signaling, authoritative state, shared presence or durable shared services.

## Delivery order

1. Stabilize and test the browser contracts and standalone HTML bundle.
2. Extract explicit storage and transport interfaces from browser-specific implementations.
3. Publish adapter conformance tests and protocol fixtures.
4. Add one native adapter at a time, starting with a concrete engine integration and real-device tests.
