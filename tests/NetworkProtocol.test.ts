import { describe, expect, it } from "vitest";
import {
  GAME_LINK_PROTOCOL,
  GAME_LINK_PROTOCOL_VERSION,
  isMessageEnvelope,
  parseSignal,
  serializeSignal
} from "../src/network/protocol";

describe("GameLink network protocol", () => {
  it("accepts a valid message envelope", () => {
    expect(isMessageEnvelope({
      protocol: GAME_LINK_PROTOCOL,
      protocolVersion: GAME_LINK_PROTOCOL_VERSION,
      gameId: "game",
      roomId: "room",
      messageId: "message-1",
      senderId: "player-1",
      sequence: 1,
      sentAt: Date.now(),
      type: "chat",
      delivery: "reliable",
      payload: { text: "hello" }
    })).toBe(true);
  });

  it("rejects malformed or incompatible envelopes", () => {
    expect(isMessageEnvelope({ protocol: "other" })).toBe(false);
    expect(isMessageEnvelope({
      protocol: GAME_LINK_PROTOCOL,
      protocolVersion: 999,
      gameId: "game"
    })).toBe(false);
  });

  it("round-trips an offer/answer signaling payload scoped to a room", () => {
    const encoded = serializeSignal("offer", "v=0\r\n...", "game", "room");
    expect(parseSignal(encoded)).toEqual({
      protocol: GAME_LINK_PROTOCOL,
      version: GAME_LINK_PROTOCOL_VERSION,
      gameId: "game",
      roomId: "room",
      type: "offer",
      sdp: "v=0\r\n..."
    });
  });

  it("rejects signaling for another room and oversized payloads", () => {
    expect(() => parseSignal(serializeSignal("offer", "sdp", "game", "other")))
      .not.toThrow();
    expect(() => parseSignal("x".repeat(100), 20)).toThrow("maximum size");
  });

  it("rejects empty identifiers and invalid message counters", () => {
    const valid = {
      protocol: GAME_LINK_PROTOCOL,
      protocolVersion: GAME_LINK_PROTOCOL_VERSION,
      gameId: "game",
      roomId: "room",
      messageId: "message-1",
      senderId: "player-1",
      sequence: 1,
      sentAt: Date.now(),
      type: "chat",
      delivery: "reliable",
      payload: null
    };
    expect(isMessageEnvelope({ ...valid, gameId: " " })).toBe(false);
    expect(isMessageEnvelope({ ...valid, sequence: 0 })).toBe(false);
    expect(isMessageEnvelope({ ...valid, sentAt: Number.NaN })).toBe(false);
  });

  it("rejects invalid signaling input and oversized outgoing signals", () => {
    expect(() => parseSignal("{")).toThrow("JSON");
    expect(() => parseSignal(JSON.stringify({ type: "offer", sdp: "x" }))).toThrow("incompatible");
    expect(() => serializeSignal("offer", "sdp", " ", "room")).toThrow("requires");
    expect(() => serializeSignal("offer", "x".repeat(100), "game", "room", 40))
      .toThrow("maximum size");
  });
});