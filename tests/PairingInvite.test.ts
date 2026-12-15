import { describe, expect, it } from "vitest";
import {
  createPairingInvite,
  parsePairingInvite,
  serializePairingInvite
} from "../src/network/PairingInvite";
import { serializeSignal } from "../src/network/protocol";

const offerSignal = serializeSignal("offer", "v=0\\r\\n", "game", "room");
const answerSignal = serializeSignal("answer", "v=0\\r\\n", "game", "room");

describe("PairingInvite", () => {
  it("creates and round-trips an expiring offer invite", () => {
    const invite = createPairingInvite({
      role: "offer", fromPlayerId: "host", signal: offerSignal,
      now: 1_000, ttlMs: 30_000
    });
    const parsed = parsePairingInvite(serializePairingInvite(invite), { now: 2_000 });
    expect(parsed).toEqual({
      kind: "gamelink-pairing",
      version: 1,
      role: "offer",
      fromPlayerId: "host",
      signal: offerSignal,
      createdAt: 1_000,
      expiresAt: 31_000
    });
  });

  it("requires a distinct target for answer invites", () => {
    const invite = createPairingInvite({
      role: "answer", fromPlayerId: "guest", toPlayerId: "host",
      signal: answerSignal, now: 100
    });
    expect(parsePairingInvite(serializePairingInvite(invite), { now: 101 })).toMatchObject({
      role: "answer", fromPlayerId: "guest", toPlayerId: "host"
    });
    expect(() => createPairingInvite({
      role: "answer", fromPlayerId: "guest", toPlayerId: "guest", signal: answerSignal
    })).toThrow("different player");
  });

  it("rejects expired invites and role/signal mismatches", () => {
    const invite = createPairingInvite({
      role: "offer", fromPlayerId: "host", signal: offerSignal,
      now: 1_000, ttlMs: 1_000
    });
    const encoded = serializePairingInvite(invite);
    expect(() => parsePairingInvite(encoded, { now: 2_000 })).toThrow("expired");
    expect(() => createPairingInvite({
      role: "answer", fromPlayerId: "guest", toPlayerId: "host", signal: offerSignal
    })).toThrow("must contain a answer signal");
  });

  it("rejects malformed identities, invalid JSON and oversized payloads", () => {
    expect(() => createPairingInvite({
      role: "offer", fromPlayerId: "bad id", signal: offerSignal
    })).toThrow("fromPlayerId");
    expect(() => parsePairingInvite("{")).toThrow("expected JSON");
    const invite = createPairingInvite({
      role: "offer", fromPlayerId: "host", signal: offerSignal
    });
    expect(() => serializePairingInvite(invite, 8)).toThrow("maximum size");
    expect(() => parsePairingInvite(serializePairingInvite(invite), { maxBytes: 8 })).toThrow("maximum size");
  });

  it("rejects signaling payloads with the wrong room role or malformed signal", () => {
    expect(() => createPairingInvite({
      role: "offer", fromPlayerId: "host", signal: answerSignal
    })).toThrow("must contain a offer signal");
    expect(() => createPairingInvite({
      role: "offer", fromPlayerId: "host", signal: "not-json"
    })).toThrow();
  });
});
