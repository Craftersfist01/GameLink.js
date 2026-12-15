import type { SignedKeyManifestEnvelope } from "./SignedKeyManifest";

export interface SignedKeyManifestClientOptions {
  baseUrl: string;
  getToken(): string | Promise<string>;
  fetcher?: typeof fetch;
}

export interface SignedKeyManifestSubscribeOptions {
  signal?: AbortSignal;
}

export class SignedKeyManifestClientError extends Error {
  constructor(message: string, readonly status: number) {
    super(message);
    this.name = "SignedKeyManifestClientError";
  }
}

/**
 * Authenticated HTTP/SSE client for the reference key-manifest API.
 * This client transports envelopes only; callers must verify every envelope
 * with a pinned SignedKeyManifestVerifier before trusting its public keys.
 */
export class SignedKeyManifestClient {
  private readonly baseUrl: string;
  private readonly fetcher: typeof fetch;

  constructor(private readonly options: SignedKeyManifestClientOptions) {
    if (!options.baseUrl || typeof options.getToken !== "function") {
      throw new TypeError("SignedKeyManifestClient requires baseUrl and getToken.");
    }
    const parsed = new URL(options.baseUrl);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      throw new TypeError("Key manifest baseUrl must use HTTP or HTTPS.");
    }
    this.baseUrl = parsed.toString().replace(/\/$/, "");
    this.fetcher = options.fetcher ?? fetch;
  }

  /** Retrieve the current signed manifest for an authenticated player. */
  async get(playerId: string): Promise<SignedKeyManifestEnvelope> {
    this.assertPlayerId(playerId);
    const value = await this.request(
      "/api/players/" + encodeURIComponent(playerId) + "/key-manifest",
      "GET"
    );
    return readEnvelope(value);
  }

  /** Publish the caller's public key using its Ed25519 proof-of-possession. */
  async publishOwnKey(
    keyId: string,
    publicKeySpki: string,
    proof: string
  ): Promise<SignedKeyManifestEnvelope> {
    this.assertKeyId(keyId);
    if (typeof publicKeySpki !== "string" || publicKeySpki.length < 1 || publicKeySpki.length > 2048
      || typeof proof !== "string" || proof.length < 1 || proof.length > 2048) {
      throw new TypeError("publicKeySpki and proof must be bounded base64url strings.");
    }
    const value = await this.request("/api/me/key-manifest", "POST", { keyId, publicKeySpki, proof });
    return readEnvelope(value);
  }

  /** Revoke one of the caller's active signing keys. */
  async revokeOwnKey(keyId: string): Promise<SignedKeyManifestEnvelope> {
    this.assertKeyId(keyId);
    const value = await this.request("/api/me/key-manifest/" + encodeURIComponent(keyId), "DELETE");
    return readEnvelope(value);
  }

  /**
   * Subscribe to signed manifest updates for a player. Resolve when the stream
   * closes; pass an AbortSignal to stop it. Always verify each delivered envelope.
   */
  async subscribe(
    playerId: string,
    listener: (envelope: SignedKeyManifestEnvelope) => void,
    options: SignedKeyManifestSubscribeOptions = {}
  ): Promise<void> {
    this.assertPlayerId(playerId);
    if (typeof listener !== "function") throw new TypeError("subscribe() requires a manifest listener.");
    const token = await this.getToken();
    const url = this.baseUrl + "/api/players/" + encodeURIComponent(playerId) + "/key-manifest/events";
    const response = await this.fetcher(url, {
      method: "GET",
      headers: { Authorization: "Bearer " + token, Accept: "text/event-stream" },
      ...(options.signal ? { signal: options.signal } : {})
    });
    if (!response.ok || !response.body) {
      throw await this.readHttpError(response, "Key manifest subscription failed.");
    }

    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let buffer = "";
    let lastSequence = -1;
    const dispatchBlock = (rawBlock: string) => {
      const block = rawBlock.replace(/\r\n/g, "\n").replace(/\r/g, "\n");
      const event = block.split("\n").find(line => line.startsWith("event:"))?.slice(6).trim();
      if (event && event !== "key-manifest") return;
      const data = block.split("\n")
        .filter(line => line.startsWith("data:"))
        .map(line => line.slice(5).replace(/^ /, ""))
        .join("\n");
      if (!data) return;
      let parsed: unknown;
      try { parsed = JSON.parse(data); }
      catch { throw new TypeError("Key manifest event stream returned invalid JSON."); }
      const envelope = readEnvelope(parsed);
      if (envelope.manifest.sequence <= lastSequence) return;
      lastSequence = envelope.manifest.sequence;
      listener(envelope);
    };

    try {
      while (true) {
        const { value, done } = await reader.read();
        if (value) buffer += decoder.decode(value, { stream: true });
        if (done) buffer += decoder.decode();
        let boundary: RegExpExecArray | null;
        while ((boundary = /\r\n\r\n|\n\n|\r\r/.exec(buffer)) !== null) {
          const block = buffer.slice(0, boundary.index);
          buffer = buffer.slice(boundary.index + boundary[0].length);
          dispatchBlock(block);
        }
        if (done) {
          if (buffer.length > 0) dispatchBlock(buffer);
          break;
        }
      }
    } finally {
      reader.releaseLock();
    }
  }

  private async request(path: string, method: "GET" | "POST" | "DELETE", body?: unknown): Promise<unknown> {
    const token = await this.getToken();
    const response = await this.fetcher(this.baseUrl + path, {
      method,
      headers: {
        Authorization: "Bearer " + token,
        ...(method === "POST" ? { "Content-Type": "application/json" } : {})
      },
      ...(method === "POST" ? { body: JSON.stringify(body) } : {})
    });
    let payload: unknown;
    try { payload = await response.json(); }
    catch { throw new SignedKeyManifestClientError("Key manifest API returned invalid JSON.", response.status); }
    if (!response.ok) {
      const message = isRecord(payload) && typeof payload.error === "string"
        ? payload.error : "Key manifest API request failed.";
      throw new SignedKeyManifestClientError(message, response.status);
    }
    return payload;
  }

  private async getToken(): Promise<string> {
    const token = await this.options.getToken();
    if (typeof token !== "string" || token.trim().length === 0) {
      throw new Error("getToken() must return a non-empty bearer token.");
    }
    return token;
  }

  private async readHttpError(response: Response, fallback: string): Promise<SignedKeyManifestClientError> {
    let message = fallback;
    try {
      const payload: unknown = await response.json();
      if (isRecord(payload) && typeof payload.error === "string") message = payload.error;
    } catch { /* Keep fallback message. */ }
    return new SignedKeyManifestClientError(message, response.status);
  }

  private assertPlayerId(value: string): void {
    if (typeof value !== "string" || value.length < 1 || value.length > 128) {
      throw new TypeError("playerId must contain between 1 and 128 characters.");
    }
  }

  private assertKeyId(value: string): void {
    if (typeof value !== "string" || !/^[a-zA-Z0-9._-]{1,64}$/.test(value)) {
      throw new TypeError("keyId must be 1-64 characters using letters, numbers, dot, underscore or hyphen.");
    }
  }
}

function readEnvelope(value: unknown): SignedKeyManifestEnvelope {
  if (!isRecord(value) || !isRecord(value.manifest) || value.manifest.version !== 1
    || typeof value.manifest.playerId !== "string" || typeof value.manifest.sequence !== "number"
    || !Number.isSafeInteger(value.manifest.sequence)
    || typeof value.signature !== "string" || !Array.isArray(value.manifest.keys)
    || !Array.isArray(value.manifest.revokedKeyIds)) {
    throw new TypeError("Key manifest API returned an invalid signed envelope.");
  }
  return value as unknown as SignedKeyManifestEnvelope;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
