# Replica lifecycle and durable acknowledgements

The reference backend separates the replica lease from trusted synchronization progress. This is intentional: a browser may renew its own lease with a player token, but it must never receive `REPLICA_REGISTRY_SECRET` or be allowed to invent a compaction watermark.

## 1. Register after joining the signaling room

Use `ReplicaStabilityClient` in the browser or other player runtime. Start it only after the signaling server has accepted the room join:

```ts
import { ReplicaStabilityClient } from "@gamelink-js/core";

const replica = new ReplicaStabilityClient({
  baseUrl: "https://api.example.com",
  gameId,
  roomId,
  // Stable installation ID, generated with crypto.randomUUID() and stored locally.
  replicaId: installationId,
  getToken: () => auth.getShortLivedGameLinkToken()
});

const registration = await replica.start();
// registration.requiresSnapshot is always true for a new session.
// Send sessionId only to your authenticated game backend; never log it or send it to peers.
```

The client renews the lease every 15 seconds by default. Configure a shorter interval only if the backend lease duration is also changed. If the browser is suspended long enough for the lease to expire, stop using that session, register again and load a fresh full snapshot. A heartbeat failure is emitted as an `error` event.

When the player leaves the room, call `await replica.stop()`. The backend also removes all of the player's room leases after signaling leave, and expired leases are removed by the registry. Do not rely on page-unload handlers as the only cleanup mechanism.

## 2. Mark synchronized from trusted backend code

The browser cannot call the `synchronized`, `acknowledge` or `stable-vector` routes because those require the service-only registry secret. Use the reference helper only inside your trusted game backend:

```js
import { ReplicaStabilityServiceClient } from "./replica-stability-service-client.mjs";

const replicaRegistry = new ReplicaStabilityServiceClient({
  baseUrl: process.env.GAMELINK_BACKEND_URL,
  gameId,
  roomId,
  registrySecret: process.env.REPLICA_REGISTRY_SECRET,
  getPlayerToken: () => issueOrRefreshPlayerToken(authenticatedPlayer)
});

// After validating the player's authenticated application session:
await replicaRegistry.markSynchronized({
  replicaId: registration.replicaId,
  sessionId: registration.sessionId,
  acknowledged: await gameStore.readDurableActorWatermarks(playerId, roomId)
});
```

The trusted backend must verify that the supplied replica registration belongs to the authenticated player and the active room before forwarding it. Do not trust a `replicaId`, `sessionId` or watermark supplied without that binding.

## 3. Watermarks must come from the game's durable operation protocol

There is deliberately no generic `MeshCrdtSnapshot -> acknowledgement vector` helper. A watermark is safe only when the game protocol defines one monotonic sequence per actor across every structure that uses that actor. The current G-Counter and OR-Set structures have different sequence semantics; combining their maxima can claim that a replica observed operations it never received and can make tombstone compaction unsafe.

Your application must therefore:

1. Assign each actor a monotonic operation sequence in its authoritative game-operation protocol.
2. Persist the operation and resulting CRDT state in one durable transaction, or persist the state before advancing the durable watermark.
3. On full snapshot load, wait for `await persistentMesh.applySnapshot(snapshot)` and `await persistentMesh.flush()` before recording the snapshot's verified actor watermarks.
4. Send those watermarks to `markSynchronized` only after the full snapshot has been validated and durably applied.
5. Advance them through `acknowledge` only after each corresponding operation has been durably merged.
6. Never advance an actor watermark based only on receiving a WebRTC frame or transport ACK.

Example acknowledgement after an application-owned durable commit:

```js
await gameStore.commitOperationAndState(operation); // atomic durable transaction
const watermarks = await gameStore.readDurableActorWatermarks(playerId, roomId);
await replicaRegistry.acknowledge({
  replicaId,
  sessionId,
  acknowledged: watermarks
});
```

The registry validates that watermarks are non-negative safe integers and advances them monotonically. It cannot determine whether your application has actually persisted the corresponding operations; that invariant belongs to the game backend.

## 4. Key manifest verifier state must survive reloads

The verifier state contains anti-rollback sequence numbers, revoked key IDs and the active public keys needed to verify peers after a restart. Persist it in the same trusted local database used by the application:

```ts
const verifier = await SignedKeyManifestVerifier.create(pinnedAuthorityPublicKeySpki, keyring);
const saved = await db.get<SignedKeyManifestVerifierState>("security", "key-manifest-verifier-v1");
if (saved) await verifier.restoreState(saved);

await verifier.apply(envelope);
await db.set("security", "key-manifest-verifier-v1", verifier.exportState());
```

Await `restoreState` before accepting peer frames or applying new manifests. The verifier restores active public keys atomically per player. Older saved states that do not contain active public keys can rehydrate them once from the currently signed manifest at the saved sequence; revoked key IDs remain blocked. Keep the authority public key pinned out of band. The authority private PKCS#8 key belongs in a secret manager or HSM, never in the browser bundle, repository or client database.

### Fetch and verify manifests through the SDK client

`SignedKeyManifestClient` wraps the reference backend's authenticated HTTP and SSE endpoints. It transports signed envelopes but does not make them trusted; always pass each envelope through the verifier pinned to your authority public key.

```ts
import {
  SignedKeyManifestClient,
  SignedKeyManifestVerifier,
  type SignedKeyManifestVerifierState
} from "@gamelink-js/core";

const manifests = new SignedKeyManifestClient({
  baseUrl: "https://api.example.com",
  getToken: () => auth.getShortLivedGameLinkToken()
});

const verifier = await SignedKeyManifestVerifier.create(pinnedAuthorityPublicKeySpki, keyring);
const savedVerifierState = await db.get<SignedKeyManifestVerifierState>(
  "security",
  "key-manifest-verifier-v1"
);
if (savedVerifierState) await verifier.restoreState(savedVerifierState);

const current = await manifests.get(peerPlayerId);
await verifier.apply(current);
await db.set("security", "key-manifest-verifier-v1", verifier.exportState());

const controller = new AbortController();
let manifestTail = Promise.resolve();
const subscription = manifests.subscribe(peerPlayerId, envelope => {
  manifestTail = manifestTail.then(async () => {
    await verifier.apply(envelope);
    await db.set("security", "key-manifest-verifier-v1", verifier.exportState());
  }).catch(reportManifestError);
}, { signal: controller.signal }).catch(reportManifestError);

// On leaving the room or disposing the key service:
controller.abort();
await subscription;
await manifestTail;
```

For your own signing identity, call `publishOwnKey(keyId, publicKeySpki, proof)` after generating a proof-of-possession signature, and `revokeOwnKey(keyId)` when rotating or removing a key. The server verifies ownership and signs the resulting manifest. Never accept peer-supplied public keys outside this signed-manifest flow.

## 5. Production requirements that code cannot complete

The repository provides the scripts and configuration, but an operator must still provision real credentials and infrastructure:

- Configure `REPLICA_REGISTRY_SECRET`, HMAC token secret, database and Redis credentials in the deployment secret store.
- Configure the manifest private/public key pair; back up the private key securely and test key rotation.
- Configure age recipient and rclone remote credentials, install and enable the systemd timer, then perform a real encrypted restore drill.
- Configure coturn public hostnames, certificates, relay port ranges and both host/provider firewalls.
- Test browser suspension, real mobile devices, restrictive NATs, multiple backend instances, failover, load and reconnect storms.

A green CI run proves repository-level checks only. It does not prove that the target network, credentials, external secret manager or restore destination work.
