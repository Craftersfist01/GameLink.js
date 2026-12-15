import { describe, expect, it } from "vitest";
import {
  Ed25519FrameKeyring,
  SignedKeyManifestAuthority,
  SignedKeyManifestVerifier
} from "../src";

describe("SignedKeyManifestVerifier", () => {
  it("accepts manifests signed by the pinned authority and applies key rotation", async () => {
    const authority = await SignedKeyManifestAuthority.generate();
    const oldAlice = await Ed25519FrameKeyring.generate("alice", "key-old");
    const newAlice = await Ed25519FrameKeyring.generate("alice", "key-new");
    const bob = await Ed25519FrameKeyring.generate("bob", "bob-key");
    const verifier = await SignedKeyManifestVerifier.create(authority.publicKeySpki, bob.keyring);
    const now = 1_000_000;
    const manifest = {
      version: 1 as const,
      playerId: "alice",
      sequence: 1,
      issuedAt: now - 1000,
      expiresAt: now + 60_000,
      keys: [
        { keyId: "key-old", publicKeySpki: oldAlice.publicKeySpki },
        { keyId: "key-new", publicKeySpki: newAlice.publicKeySpki }
      ],
      revokedKeyIds: []
    };
    const envelope = await authority.sign(manifest);
    await verifier.apply(envelope, now);
    expect(await bob.keyring.verifyPayload("alice", "frame", await oldAlice.keyring.signPayload("frame"))).toBe(true);
    expect(await bob.keyring.verifyPayload("alice", "frame", await newAlice.keyring.signPayload("frame"))).toBe(true);

    const rotated = await authority.sign({
      ...manifest,
      sequence: 2,
      keys: [{ keyId: "key-new", publicKeySpki: newAlice.publicKeySpki }],
      revokedKeyIds: ["key-old"]
    });
    await verifier.apply(rotated, now);
    expect(await bob.keyring.verifyPayload("alice", "frame", await oldAlice.keyring.signPayload("frame"))).toBe(false);
    expect(await bob.keyring.verifyPayload("alice", "frame", await newAlice.keyring.signPayload("frame"))).toBe(true);
  });

  it("rejects forged, expired, replayed and rolled-back manifests", async () => {
    const authority = await SignedKeyManifestAuthority.generate();
    const otherAuthority = await SignedKeyManifestAuthority.generate();
    const alice = await Ed25519FrameKeyring.generate("alice", "key-1");
    const bob = await Ed25519FrameKeyring.generate("bob", "bob-key");
    const verifier = await SignedKeyManifestVerifier.create(authority.publicKeySpki, bob.keyring);
    const now = 1_000_000;
    const manifest = {
      version: 1 as const,
      playerId: "alice",
      sequence: 1,
      issuedAt: now - 1000,
      expiresAt: now + 60_000,
      keys: [{ keyId: "key-1", publicKeySpki: alice.publicKeySpki }],
      revokedKeyIds: []
    };
    await expect(verifier.apply(await otherAuthority.sign(manifest), now)).rejects.toThrow("signature");
    await expect(verifier.apply(await authority.sign(manifest), now + 100_000)).rejects.toThrow("valid");
    const signed = await authority.sign(manifest);
    await verifier.apply(signed, now);
    await expect(verifier.apply(signed, now)).rejects.toThrow("rollback");
    await expect(verifier.apply(await authority.sign({ ...manifest, sequence: 0 }), now)).rejects.toThrow("rollback");
  });


  it("rehydrates the authority from a securely stored PKCS#8 key", async () => {
    const generated = await SignedKeyManifestAuthority.generate();
    const restored = await SignedKeyManifestAuthority.importPrivateKey(
      generated.provisioningPrivateKeyPkcs8,
      generated.publicKeySpki
    );
    expect(restored.publicKeySpki).toBe(generated.publicKeySpki);
    const manifest = {
      version: 1 as const,
      playerId: "alice",
      sequence: 1,
      issuedAt: 1000,
      expiresAt: 2000,
      keys: [],
      revokedKeyIds: []
    };
    const envelope = await restored.sign(manifest);
    const bob = await Ed25519FrameKeyring.generate("bob", "bob-key");
    const verifier = await SignedKeyManifestVerifier.create(generated.publicKeySpki, bob.keyring);
    await expect(verifier.apply(envelope, 1500)).resolves.toBeUndefined();
    await expect(SignedKeyManifestAuthority.importPrivateKey(
      generated.provisioningPrivateKeyPkcs8,
      (await Ed25519FrameKeyring.generate("wrong", "wrong-key")).publicKeySpki
    )).rejects.toThrow("does not match");
  });



  it("serializes concurrent manifest applications to prevent sequence rollback races", async () => {
    const authority = await SignedKeyManifestAuthority.generate();
    const bob = await Ed25519FrameKeyring.generate("bob", "bob-key");
    const verifier = await SignedKeyManifestVerifier.create(authority.publicKeySpki, bob.keyring);
    const now = 1_000_000;
    const base = {
      version: 1 as const,
      playerId: "alice",
      issuedAt: now - 1000,
      expiresAt: now + 60_000,
      keys: [],
      revokedKeyIds: []
    };
    const sequenceThree = await authority.sign({ ...base, sequence: 3 });
    const sequenceTwo = await authority.sign({ ...base, sequence: 2 });
    const results = await Promise.allSettled([
      verifier.apply(sequenceThree, now),
      verifier.apply(sequenceTwo, now)
    ]);
    expect(results[0].status).toBe("fulfilled");
    expect(results[1].status).toBe("rejected");
    expect(verifier.exportState().players.alice.sequence).toBe(3);
  });

  it("restores sequence and revocation state across verifier restarts", async () => {
    const authority = await SignedKeyManifestAuthority.generate();
    const alice = await Ed25519FrameKeyring.generate("alice", "key-1");
    const bob = await Ed25519FrameKeyring.generate("bob", "bob-key");
    const first = await SignedKeyManifestVerifier.create(authority.publicKeySpki, bob.keyring);
    const now = 1_000_000;
    const manifest = {
      version: 1 as const,
      playerId: "alice",
      sequence: 1,
      issuedAt: now - 1000,
      expiresAt: now + 60_000,
      keys: [{ keyId: "key-1", publicKeySpki: alice.publicKeySpki }],
      revokedKeyIds: [] as string[]
    };
    await first.apply(await authority.sign(manifest), now);
    await first.apply(await authority.sign({
      ...manifest, sequence: 2, keys: [], revokedKeyIds: ["key-1"]
    }), now);
    const persisted = first.exportState();
    const restartedKeyring = await Ed25519FrameKeyring.generate("bob2", "bob2-key");
    const restarted = await SignedKeyManifestVerifier.create(authority.publicKeySpki, restartedKeyring.keyring);
    await restarted.restoreState(persisted);
    await expect(restarted.apply(await authority.sign({ ...manifest, sequence: 1 }), now)).rejects.toThrow("rollback");
    await expect(restarted.apply(await authority.sign({ ...manifest, sequence: 3 }), now)).rejects.toThrow("revoked");
  });

  it("restores active public keys as well as anti-rollback state after restart", async () => {
    const authority = await SignedKeyManifestAuthority.generate();
    const alice = await Ed25519FrameKeyring.generate("alice", "key-active");
    const firstKeyring = await Ed25519FrameKeyring.generate("bob", "bob-key");
    const first = await SignedKeyManifestVerifier.create(authority.publicKeySpki, firstKeyring.keyring);
    const now = 1_000_000;
    const manifest = {
      version: 1 as const,
      playerId: "alice",
      sequence: 7,
      issuedAt: now - 1000,
      expiresAt: now + 60_000,
      keys: [{ keyId: "key-active", publicKeySpki: alice.publicKeySpki }],
      revokedKeyIds: []
    };
    await first.apply(await authority.sign(manifest), now);
    const persisted = first.exportState();
    expect(persisted.players.alice.trustedKeys).toEqual(manifest.keys);

    const restartedKeyring = await Ed25519FrameKeyring.generate("bob-2", "bob-2-key");
    const restarted = await SignedKeyManifestVerifier.create(authority.publicKeySpki, restartedKeyring.keyring);
    await restarted.restoreState(persisted);
    expect(await restartedKeyring.keyring.verifyPayload(
      "alice", "restored-frame", await alice.keyring.signPayload("restored-frame")
    )).toBe(true);
    await expect(restarted.apply(await authority.sign(manifest), now)).rejects.toThrow("rollback");
  });

  it("rehydrates active keys once from legacy verifier state without resetting its sequence", async () => {
    const authority = await SignedKeyManifestAuthority.generate();
    const alice = await Ed25519FrameKeyring.generate("alice", "legacy-key");
    const bob = await Ed25519FrameKeyring.generate("bob", "bob-key");
    const verifier = await SignedKeyManifestVerifier.create(authority.publicKeySpki, bob.keyring);
    const legacyState = {
      version: 1 as const,
      players: { alice: { sequence: 4, revokedKeyIds: [] as string[] } }
    };
    await verifier.restoreState(legacyState);
    expect(verifier.exportState().players.alice.trustedKeys).toBeUndefined();

    const now = 1_000_000;
    const manifest = await authority.sign({
      version: 1 as const,
      playerId: "alice",
      sequence: 4,
      issuedAt: now - 1000,
      expiresAt: now + 60_000,
      keys: [{ keyId: "legacy-key", publicKeySpki: alice.publicKeySpki }],
      revokedKeyIds: []
    });
    await verifier.apply(manifest, now);
    expect(await bob.keyring.verifyPayload("alice", "legacy-frame", await alice.keyring.signPayload("legacy-frame"))).toBe(true);
    expect(verifier.exportState().players.alice.trustedKeys).toEqual([
      { keyId: "legacy-key", publicKeySpki: alice.publicKeySpki }
    ]);
  });

  it("does not allow a revoked key ID to be reintroduced", async () => {
    const authority = await SignedKeyManifestAuthority.generate();
    const alice = await Ed25519FrameKeyring.generate("alice", "key-1");
    const bob = await Ed25519FrameKeyring.generate("bob", "bob-key");
    const verifier = await SignedKeyManifestVerifier.create(authority.publicKeySpki, bob.keyring);
    const now = 1_000_000;
    const base = {
      version: 1 as const,
      playerId: "alice",
      issuedAt: now - 1000,
      expiresAt: now + 60_000,
      keys: [{ keyId: "key-1", publicKeySpki: alice.publicKeySpki }],
      revokedKeyIds: [] as string[]
    };
    await verifier.apply(await authority.sign({ ...base, sequence: 1 }), now);
    await verifier.apply(await authority.sign({ ...base, sequence: 2, keys: [], revokedKeyIds: ["key-1"] }), now);
    await expect(verifier.apply(await authority.sign({ ...base, sequence: 3 }), now)).rejects.toThrow("revoked");
  });
});
