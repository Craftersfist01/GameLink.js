import { describe, expect, it } from "vitest";
import { Ed25519FrameKeyring } from "../src";

describe("Ed25519FrameKeyring", () => {
  it("signs mesh payloads and verifies them only for the trusted origin", async () => {
    const alice = await Ed25519FrameKeyring.generate("alice", "alice-2026-a");
    const bob = await Ed25519FrameKeyring.generate("bob", "bob-2026-a");
    await bob.keyring.trustPublicKey("alice", "alice-2026-a", alice.publicKeySpki);

    const payload = JSON.stringify({ room: "r1", version: 7, state: { score: 12 } });
    const signature = await alice.keyring.signPayload(payload);
    expect(await bob.keyring.verifyPayload("alice", payload, signature)).toBe(true);
    await bob.keyring.trustPublicKey("alice", "alias-key", alice.publicKeySpki);
    const aliasedEnvelope = "alias-key." + signature.slice(signature.lastIndexOf(".") + 1);
    expect(await bob.keyring.verifyPayload("alice", payload, aliasedEnvelope)).toBe(false);
    expect(await bob.keyring.verifyPayload("mallory", payload, signature)).toBe(false);
    expect(await bob.keyring.verifyPayload("alice", payload + " ", signature)).toBe(false);
    expect(await bob.keyring.verifyPayload("alice", payload, "unknown.bad-signature")).toBe(false);
  });

  it("supports overlapping key rotation and explicit revocation", async () => {
    const oldAlice = await Ed25519FrameKeyring.generate("alice", "key-old");
    const newAlice = await Ed25519FrameKeyring.generate("alice", "key-new");
    const bob = await Ed25519FrameKeyring.generate("bob", "bob-key");
    await bob.keyring.trustPublicKey("alice", "key-old", oldAlice.publicKeySpki);
    await bob.keyring.trustPublicKey("alice", "key-new", newAlice.publicKeySpki);

    const oldSignature = await oldAlice.keyring.signPayload("frame");
    const newSignature = await newAlice.keyring.signPayload("frame");
    expect(await bob.keyring.verifyPayload("alice", "frame", oldSignature)).toBe(true);
    expect(await bob.keyring.verifyPayload("alice", "frame", newSignature)).toBe(true);

    expect(bob.keyring.revokeKey("alice", "key-old")).toBe(true);
    expect(bob.keyring.revokeKey("alice", "key-old")).toBe(false);
    expect(await bob.keyring.verifyPayload("alice", "frame", oldSignature)).toBe(false);
    expect(await bob.keyring.verifyPayload("alice", "frame", newSignature)).toBe(true);
  });

  it("rejects malformed key IDs and non-Ed25519 public keys", async () => {
    const keyring = await Ed25519FrameKeyring.generate("alice", "key-1");
    await expect(keyring.keyring.trustPublicKey("bob", "bad key", keyring.publicKeySpki))
      .rejects.toThrow("keyId");
    const pair = await crypto.subtle.generateKey(
      { name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"]
    );
    expect(() => keyring.keyring.trustKey("bob", "ecdsa", pair.publicKey))
      .toThrow("Ed25519 public key");
  });
});
