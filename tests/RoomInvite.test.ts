import { describe, expect, it } from "vitest";
import {
  createRoomInvite, createRoomInviteUrl, parseRoomInvite,
  parseRoomInviteUrl, serializeRoomInvite
} from "../src/network/RoomInvite";

const randomBytes = (length: number) => Uint8Array.from({ length }, (_, index) => index);

describe("RoomInvite", () => {
  it("creates and round-trips an expiring room invite link with a secure secret", () => {
    const invite = createRoomInvite({
      gameId: "my-game", roomId: "room-123",
      signalingUrl: "wss://backend.example/signaling",
      now: 1_000, ttlMs: 60_000, randomBytes
    });
    expect(invite.secret).toHaveLength(64);
    expect(invite.secret).toMatch(/^[a-f0-9]{64}$/);
    expect(invite.inviteId).toMatch(/^[a-f0-9]{32}$/);
    expect(invite.oneTime).toBe(false);
    const link = createRoomInviteUrl(invite, "https://game.example/join?source=share");
    const url = new URL(link);
    expect(url.searchParams.get("source")).toBe("share");
    expect(url.search).not.toContain(invite.secret);
    expect(parseRoomInviteUrl(link, { now: 2_000 })).toEqual(invite);
    expect(parseRoomInvite(serializeRoomInvite(invite), { now: 2_000 })).toEqual(invite);
  });

  it("rejects non-boolean one-time configuration", () => {
    expect(() => createRoomInvite({ gameId: "game", roomId: "room", signalingUrl: "wss://backend.example/ws", oneTime: "yes" as unknown as boolean, randomBytes })).toThrow("oneTime must be a boolean");
  });

  it("supports one-time invite metadata", () => {
    const invite = createRoomInvite({ gameId: "game", roomId: "room", signalingUrl: "wss://backend.example/ws", oneTime: true, randomBytes });
    expect(invite.oneTime).toBe(true);
    expect(parseRoomInvite(serializeRoomInvite(invite))).toEqual(invite);
  });

  it("rejects expired, malformed and unsafe invites", () => {
    const invite = createRoomInvite({
      gameId: "my-game", roomId: "room-123",
      signalingUrl: "wss://backend.example/signaling",
      now: 1_000, ttlMs: 1_000, randomBytes
    });
    expect(() => parseRoomInvite(JSON.stringify(invite), { now: 2_000 })).toThrow("expired");
    expect(() => createRoomInvite({
      gameId: "my-game", roomId: "room-123",
      signalingUrl: "https://backend.example/signaling",
      randomBytes
    })).toThrow("ws:// or wss://");
    expect(() => parseRoomInviteUrl("https://game.example/join#gamelink-room-invite=bad")).toThrow();
    expect(() => createRoomInvite({
      gameId: "my-game", roomId: "room-123",
      signalingUrl: "wss://backend.example/signaling",
      randomBytes: () => new Uint8Array(4)
    })).toThrow("exactly 32 bytes");
  });
});
