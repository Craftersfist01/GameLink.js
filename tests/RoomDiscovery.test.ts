import { describe, expect, it } from "vitest";
import { discoverRooms, RoomDiscoveryError } from "../src/network/RoomDiscovery";

describe("discoverRooms", () => {
  it("requests a bounded authenticated directory and returns typed room metadata", async () => {
    let requestUrl = "";
    let requestHeaders: HeadersInit | undefined;
    const rooms = await discoverRooms({
      endpoint: "https://backend.example/base",
      gameId: "my-game",
      token: "short-lived-token",
      limit: 12,
      fetcher: async (input, init) => {
        requestUrl = String(input);
        requestHeaders = init?.headers;
        return new Response(JSON.stringify({
          rooms: [{ gameId: "my-game", roomId: "room-1", playerCount: 2, maxPlayers: 8, name: "Co-op" }]
        }), { status: 200, headers: { "content-type": "application/json" } });
      }
    });
    expect(new URL(requestUrl).pathname).toBe("/api/games/my-game/rooms");
    expect(new URL(requestUrl).searchParams.get("limit")).toBe("12");
    expect(new Headers(requestHeaders).get("authorization")).toBe("Bearer short-lived-token");
    expect(rooms).toEqual([{ gameId: "my-game", roomId: "room-1", playerCount: 2, maxPlayers: 8, name: "Co-op" }]);
  });

  it("rejects authentication failures with the HTTP status", async () => {
    await expect(discoverRooms({
      endpoint: "https://backend.example",
      gameId: "my-game",
      token: "expired",
      fetcher: async () => new Response("unauthorized", { status: 401 })
    })).rejects.toMatchObject({ name: "RoomDiscoveryError", status: 401 });
  });

  it("rejects invalid responses and invalid options", async () => {
    await expect(discoverRooms({
      endpoint: "https://backend.example",
      gameId: "my-game",
      token: "token",
      fetcher: async () => new Response(JSON.stringify({ rooms: [{ roomId: "missing-fields" }] }), { status: 200 })
    })).rejects.toBeInstanceOf(RoomDiscoveryError);
    await expect(discoverRooms({
      endpoint: "file:///tmp/backend",
      gameId: "my-game",
      token: "token"
    })).rejects.toThrow("HTTP(S)");
    await expect(discoverRooms({
      endpoint: "https://backend.example",
      gameId: "my-game",
      token: "token",
      limit: 51
    })).rejects.toThrow("limit");
  });
});
