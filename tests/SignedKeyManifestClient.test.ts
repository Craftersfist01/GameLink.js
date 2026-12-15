import { describe, expect, it, vi } from "vitest";
import {
  SignedKeyManifestClient,
  SignedKeyManifestClientError
} from "../src/network/SignedKeyManifestClient";

function envelope(sequence = 1) {
  return {
    manifest: {
      version: 1,
      playerId: "alice",
      sequence,
      issuedAt: 1000,
      expiresAt: 2000,
      keys: [],
      revokedKeyIds: []
    },
    signature: "signed-envelope"
  };
}

function json(value: unknown, status = 200): Response {
  return new Response(JSON.stringify(value), {
    status,
    headers: { "content-type": "application/json" }
  });
}

describe("SignedKeyManifestClient", () => {
  it("retrieves, publishes and revokes manifests with bearer authentication", async () => {
    const calls: Array<{ url: string; init?: RequestInit }> = [];
    const fetcher = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      calls.push({ url: String(input), init });
      return json(envelope(calls.length));
    });
    const client = new SignedKeyManifestClient({
      baseUrl: "https://api.example.test/",
      getToken: () => "player-token",
      fetcher
    });

    expect(await client.get("alice/user")).toEqual(envelope(1));
    expect(await client.publishOwnKey("key-1", "public-key-spki", "proof-signature")).toEqual(envelope(2));
    expect(await client.revokeOwnKey("key-1")).toEqual(envelope(3));

    expect(calls.map(call => call.url)).toEqual([
      "https://api.example.test/api/players/alice%2Fuser/key-manifest",
      "https://api.example.test/api/me/key-manifest",
      "https://api.example.test/api/me/key-manifest/key-1"
    ]);
    expect(calls.map(call => call.init?.method)).toEqual(["GET", "POST", "DELETE"]);
    expect(calls.every(call => (call.init?.headers as Record<string, string>).Authorization === "Bearer player-token")).toBe(true);
    expect(JSON.parse(String(calls[1].init?.body))).toEqual({
      keyId: "key-1",
      publicKeySpki: "public-key-spki",
      proof: "proof-signature"
    });
  });

  it("parses chunked key-manifest SSE events and suppresses duplicate sequences", async () => {
    const first = JSON.stringify(envelope(4));
    const duplicate = JSON.stringify(envelope(4));
    const newer = JSON.stringify(envelope(5));
    const streamText = [
      "retry: 2000\n\n",
      "id: 4\nevent: key-manifest\ndata: " + first + "\n\n",
      "id: 4\nevent: key-manifest\ndata: " + duplicate + "\n\n",
      "id: 5\nevent: key-manifest\ndata: " + newer + "\n\n"
    ].join("");
    const encoded = new TextEncoder().encode(streamText);
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(encoded.slice(0, 37));
        controller.enqueue(encoded.slice(37, 113));
        controller.enqueue(encoded.slice(113));
        controller.close();
      }
    });
    const fetcher = vi.fn(async () => new Response(body, {
      status: 200,
      headers: { "content-type": "text/event-stream" }
    }));
    const client = new SignedKeyManifestClient({
      baseUrl: "https://api.example.test",
      getToken: () => "player-token",
      fetcher
    });
    const received: number[] = [];
    await client.subscribe("alice", value => received.push(value.manifest.sequence));
    expect(received).toEqual([4, 5]);
  });

  it("preserves HTTP status and rejects malformed envelopes and invalid IDs", async () => {
    const failed = new SignedKeyManifestClient({
      baseUrl: "https://api.example.test",
      getToken: () => "player-token",
      fetcher: async () => json({ error: "not allowed" }, 403)
    });
    await expect(failed.get("alice")).rejects.toMatchObject({
      name: "SignedKeyManifestClientError",
      status: 403,
      message: "not allowed"
    });

    const malformed = new SignedKeyManifestClient({
      baseUrl: "https://api.example.test",
      getToken: () => "player-token",
      fetcher: async () => json({ manifest: {}, signature: "bad" })
    });
    await expect(malformed.get("alice")).rejects.toThrow("invalid signed envelope");
    await expect(failed.get("")).rejects.toThrow("playerId");
    await expect(failed.revokeOwnKey("bad key")).rejects.toThrow("keyId");
    expect(SignedKeyManifestClientError).toBeDefined();
  });
});
