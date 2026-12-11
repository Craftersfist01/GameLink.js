# GameLink Node.js backend example

This example hosts the SDK's transport-neutral `SignalingHub` with Node.js and the `ws` package.

## Requirements

- Node.js 18 or newer.
- Run `npm install` at the repository root.
- Set `GAMELINK_TOKEN_SECRET` to at least 32 random bytes.
- Set `ALLOWED_ORIGINS` to exact browser origins (scheme + host + optional port).

## Start

Copy `.env.example` to your deployment environment, configure the values, then run:

```sh
npm run start:backend
```

The default bind is `127.0.0.1:8787`. Health is exposed at `GET /health`; signaling upgrades use `/signaling`.

## Authentication token

The sample verifier accepts:

```
base64url(JSON.stringify({ sub: playerId, exp: unixSeconds, nbf?: unixSeconds }))
  + "."
  + base64url(HMAC-SHA256(encodedPayload, GAMELINK_TOKEN_SECRET))
```

Your trusted application backend must issue this token only after authenticating the player. The browser must never receive the HMAC secret. The signaling join message still includes `gameId`, `roomId` and `token`; any client-provided `playerId` is ignored.

## Security and production notes

- The WebSocket server rejects missing or unlisted Origin headers.
- It enforces global and per-IP connection caps, maximum frame size, per-connection message rate limits and ping/pong liveness checks.
- Use HTTPS/WSS in production. Bind behind a TLS-terminating reverse proxy; do not expose this plain HTTP listener publicly.
- Configure proxy forwarding and trusted client IP handling deliberately before relying on per-IP limits. This sample uses the direct TCP peer address and does not trust `X-Forwarded-For`.
- Use a distributed rate limiter and shared room routing before running multiple instances.
- Add a TURN credential issuer and an atomic database implementation for `AuthoritativeRoomStore` before production use.
- The health endpoint is intentionally unauthenticated and exposes only process-level room/client counts.
- This is a runnable reference host, not a managed hosting service or a complete authoritative HTTP API.
