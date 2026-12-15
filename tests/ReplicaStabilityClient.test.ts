import { afterEach, describe, expect, it, vi } from "vitest";
import { ReplicaStabilityClient, ReplicaStabilityClientError } from "../src/network/ReplicaStabilityClient";

afterEach(() => {
  vi.useRealTimers();
});

function json(value: unknown, status = 200): Response {
  return new Response(JSON.stringify(value), {
    status,
    headers: { "content-type": "application/json" }
  });
}

describe("ReplicaStabilityClient", () => {
  it("registers after room join, renews its lease and unregisters on stop", async () => {
    vi.useFakeTimers();
    const calls: Array<{ url: string; init?: RequestInit }> = [];
    const fetcher = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      calls.push({ url, init });
      if (url.endsWith("/register")) {
        return json({ replicaId: "device-a", sessionId: "session-secret-123456789", epoch: 4, requiresSnapshot: true }, 201);
      }
      if (url.endsWith("/heartbeat")) return json({ expiresAt: 123_456 });
      if (url.endsWith("/unregister")) return json({ accepted: true, removed: true });
      return json({ error: "not found" }, 404);
    });
    const client = new ReplicaStabilityClient({
      baseUrl: "https://api.example.test/",
      gameId: "game",
      roomId: "room",
      replicaId: "device-a",
      getToken: () => "player-token",
      heartbeatIntervalMs: 10_000,
      fetcher
    });

    const registration = await client.start();
    expect(registration).toMatchObject({ replicaId: "device-a", epoch: 4, requiresSnapshot: true });
    expect(registration.sessionId).toBe("session-secret-123456789");
    expect(await client.start()).toEqual(registration);
    expect(fetcher).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(10_000);
    expect(calls.some(call => call.url.endsWith("/heartbeat"))).toBe(true);
    expect(await client.heartbeat()).toBe(123_456);
    expect(await client.stop()).toBe(true);
    expect(client.isRegistered).toBe(false);
    expect(calls.at(-1)?.url).toMatch(/\/replicas\/unregister$/);
    expect(calls.every(call => (call.init?.headers as Record<string, string>)["x-gamelink-replica-registry-key"] === undefined)).toBe(true);
    await expect(client.start()).rejects.toThrow("stopped");
  });

  it("coalesces concurrent start calls into one registration", async () => {
    let release!: (response: Response) => void;
    const pending = new Promise<Response>(resolve => { release = resolve; });
    const fetcher = vi.fn((input: RequestInfo | URL) => String(input).endsWith("/register")
      ? pending
      : Promise.resolve(json({ accepted: true, removed: true })));
    const client = new ReplicaStabilityClient({
      baseUrl: "https://api.example.test",
      gameId: "game",
      roomId: "room",
      replicaId: "device-a",
      getToken: () => "player-token",
      fetcher
    });
    const first = client.start();
    const second = client.start();
    await Promise.resolve();
    expect(fetcher).toHaveBeenCalledTimes(1);
    release(json({ replicaId: "device-a", sessionId: "session-secret-123456789", epoch: 1, requiresSnapshot: true }, 201));
    expect(await first).toEqual(await second);
    await client.stop();
  });

  it("surfaces lease renewal errors without exposing the service secret", async () => {
    vi.useFakeTimers();
    const fetcher = vi.fn(async (input: RequestInfo | URL) => {
      if (String(input).endsWith("/register")) {
        return json({ replicaId: "device-a", sessionId: "session-secret-123456789", epoch: 1, requiresSnapshot: true }, 201);
      }
      if (String(input).endsWith("/unregister")) return json({ accepted: true, removed: true });
      return json({ error: "room membership expired" }, 403);
    });
    const client = new ReplicaStabilityClient({
      baseUrl: "https://api.example.test",
      gameId: "game",
      roomId: "room",
      replicaId: "device-a",
      getToken: () => "player-token",
      heartbeatIntervalMs: 1000,
      fetcher
    });
    const errors: Error[] = [];
    client.on("error", event => errors.push(event.error));
    await client.start();
    await vi.advanceTimersByTimeAsync(1000);
    expect(errors).toHaveLength(1);
    expect(errors[0]).toBeInstanceOf(ReplicaStabilityClientError);
    expect((errors[0] as ReplicaStabilityClientError).status).toBe(403);
    await client.stop();
  });

  it("rejects malformed registration responses and invalid identifiers", async () => {
    const client = new ReplicaStabilityClient({
      baseUrl: "https://api.example.test",
      gameId: "game",
      roomId: "room",
      replicaId: "device-a",
      getToken: () => "player-token",
      fetcher: async () => json({ replicaId: "device-a", sessionId: "short", epoch: 1, requiresSnapshot: true }, 201)
    });
    await expect(client.start()).rejects.toThrow("invalid registration");
    expect(() => new ReplicaStabilityClient({
      baseUrl: "https://api.example.test",
      gameId: "game",
      roomId: "room",
      replicaId: "bad id",
      getToken: () => "player-token"
    })).toThrow("replicaId");
  });
});
