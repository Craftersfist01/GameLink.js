import { describe, expect, it, vi } from "vitest";
import { AuthoritativeClient, AuthoritativeClientError } from "../src";

const snapshot = {
  roomId: "room-1",
  version: 3,
  state: { score: 9 },
  updatedAt: 123,
  recentOperations: [{ playerId: "p1", operationId: "op-1" }]
};

describe("AuthoritativeClient", () => {
  it("reads snapshots and submits authenticated idempotent operations", async () => {
    const requests: Array<{ url: string; init?: RequestInit }> = [];
    const fetcher: typeof fetch = async (input, init) => {
      requests.push({ url: String(input), init });
      const body = init?.method === "POST"
        ? { accepted: true, duplicate: false, snapshot }
        : snapshot;
      return new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });
    };
    const getToken = vi.fn(() => "short-lived-token");
    const client = new AuthoritativeClient<{ score: number }, { amount: number }>({
      baseUrl: "https://api.example.test/",
      gameId: "game 1",
      roomId: "room/1",
      getToken,
      fetcher
    });

    expect(await client.getSnapshot()).toEqual(snapshot);
    const result = await client.apply("op-2", { amount: 4 }, 3);
    expect(result).toMatchObject({ accepted: true, duplicate: false, snapshot });
    expect(requests[0].url).toBe("https://api.example.test/api/games/game%201/rooms/room%2F1/snapshot");
    expect(requests[1].init?.method).toBe("POST");
    expect(new Headers(requests[1].init?.headers).get("authorization")).toBe("Bearer short-lived-token");
    expect(JSON.parse(String(requests[1].init?.body))).toEqual({
      operationId: "op-2", action: { amount: 4 }, expectedVersion: 3
    });
    expect(getToken).toHaveBeenCalledTimes(2);
  });

  it("surfaces authoritative version conflicts with the HTTP status", async () => {
    const client = new AuthoritativeClient({
      baseUrl: "https://api.example.test",
      gameId: "g",
      roomId: "r",
      getToken: () => "token",
      fetcher: async () => new Response(JSON.stringify({ error: "Version conflict." }), { status: 409 })
    });
    await expect(client.apply("op", { amount: 1 }, 0)).rejects.toMatchObject({
      name: "AuthoritativeClientError",
      status: 409
    });
  });

  it("rejects malformed snapshots", async () => {
    const client = new AuthoritativeClient({
      baseUrl: "https://api.example.test",
      gameId: "g",
      roomId: "r",
      getToken: () => "token",
      fetcher: async () => new Response(JSON.stringify({ roomId: "r", version: "wrong" }), { status: 200 })
    });
    await expect(client.getSnapshot()).rejects.toThrow("invalid room snapshot");
  });
});
