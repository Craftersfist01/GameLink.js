import type { AuthoritativeRoomSnapshot } from "./AuthoritativeRoom";

export interface AuthoritativeClientOptions {
  baseUrl: string;
  gameId: string;
  roomId: string;
  getToken(): string | Promise<string>;
  fetcher?: typeof fetch;
}

export interface AuthoritativeClientApplyResult<TState> {
  accepted: true;
  duplicate: boolean;
  snapshot: AuthoritativeRoomSnapshot<TState>;
}

/** HTTP error returned by an authoritative GameLink backend. */
export class AuthoritativeClientError extends Error {
  constructor(message: string, readonly status: number) {
    super(message);
    this.name = "AuthoritativeClientError";
  }
}

/**
 * Small browser/server-neutral HTTP client for the reference authoritative API.
 * The application supplies a short-lived bearer token; secrets must never be embedded here.
 */
export class AuthoritativeClient<TState = unknown, TAction = unknown> {
  private readonly baseUrl: string;
  private readonly fetcher: typeof fetch;

  constructor(private readonly options: AuthoritativeClientOptions) {
    if (!options.baseUrl || !options.gameId || !options.roomId || typeof options.getToken !== "function") {
      throw new TypeError("AuthoritativeClient requires baseUrl, gameId, roomId and getToken.");
    }
    const parsed = new URL(options.baseUrl);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      throw new TypeError("Authoritative API baseUrl must use HTTP or HTTPS.");
    }
    this.baseUrl = parsed.toString().replace(/\/$/, "");
    this.fetcher = options.fetcher ?? fetch;
  }

  async getSnapshot(): Promise<AuthoritativeRoomSnapshot<TState>> {
    const value = await this.request("snapshot", "GET");
    return this.readSnapshot(value);
  }

  /**
   * Subscribe to versioned room snapshots over an authenticated SSE stream.
   * Resolves when the stream ends; pass an AbortSignal to stop it.
   */
  async subscribe(
    listener: (snapshot: AuthoritativeRoomSnapshot<TState>) => void,
    options: { signal?: AbortSignal } = {}
  ): Promise<void> {
    if (typeof listener !== "function") throw new TypeError("subscribe() requires a snapshot listener.");
    const token = await this.options.getToken();
    if (typeof token !== "string" || token.trim().length === 0) {
      throw new Error("getToken() must return a non-empty bearer token.");
    }
    const url = this.baseUrl + "/api/games/" + encodeURIComponent(this.options.gameId)
      + "/rooms/" + encodeURIComponent(this.options.roomId) + "/events";
    const response = await this.fetcher(url, {
      method: "GET",
      headers: { Authorization: "Bearer " + token, Accept: "text/event-stream" },
      ...(options.signal ? { signal: options.signal } : {})
    });
    if (!response.ok || !response.body) {
      let message = "Authoritative snapshot subscription failed.";
      try {
        const payload: unknown = await response.json();
        if (isRecord(payload) && typeof payload.error === "string") message = payload.error;
      } catch { /* Keep fallback message. */ }
      throw new AuthoritativeClientError(message, response.status);
    }
    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let buffer = "";
    let lastVersion = -1;

    const dispatchBlock = (rawBlock: string) => {
      const block = rawBlock.replace(/\\r\\n/g, "\\n").replace(/\\r/g, "\\n");
      const data = block.split("\\n")
        .filter(line => line.startsWith("data:"))
        .map(line => line.slice(5).replace(/^ /, ""))
        .join("\\n");
      if (!data) return;
      let parsed: unknown;
      try { parsed = JSON.parse(data); }
      catch { throw new TypeError("Authoritative event stream returned invalid JSON."); }
      const snapshot = this.readSnapshot(parsed);
      if (snapshot.version <= lastVersion) return;
      lastVersion = snapshot.version;
      listener(snapshot);
    };

    try {
      while (true) {
        const { value, done } = await reader.read();
        if (value) buffer += decoder.decode(value, { stream: true });
        if (done) buffer += decoder.decode();
        let boundary: RegExpExecArray | null;
        while ((boundary = /\\r\\n\\r\\n|\\n\\n|\\r\\r/.exec(buffer)) !== null) {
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

  async apply(
    operationId: string,
    action: TAction,
    expectedVersion?: number
  ): Promise<AuthoritativeClientApplyResult<TState>> {
    if (typeof operationId !== "string" || operationId.trim().length === 0 || operationId.length > 128) {
      throw new TypeError("operationId must contain between 1 and 128 characters.");
    }
    const body: Record<string, unknown> = { operationId, action };
    if (expectedVersion !== undefined) body.expectedVersion = expectedVersion;
    const value = await this.request("operations", "POST", body);
    if (!isRecord(value) || value.accepted !== true || typeof value.duplicate !== "boolean") {
      throw new TypeError("Authoritative API returned an invalid operation result.");
    }
    return {
      accepted: true,
      duplicate: value.duplicate,
      snapshot: this.readSnapshot(value.snapshot)
    };
  }

  private async request(endpoint: "snapshot" | "operations", method: "GET" | "POST", body?: unknown): Promise<unknown> {
    const token = await this.options.getToken();
    if (typeof token !== "string" || token.trim().length === 0) throw new Error("getToken() must return a non-empty bearer token.");
    const url = `${this.baseUrl}/api/games/${encodeURIComponent(this.options.gameId)}/rooms/${encodeURIComponent(this.options.roomId)}/${endpoint}`;
    const response = await this.fetcher(url, {
      method,
      headers: {
        Authorization: `Bearer ${token}`,
        ...(method === "POST" ? { "Content-Type": "application/json" } : {})
      },
      ...(method === "POST" ? { body: JSON.stringify(body) } : {})
    });
    let payload: unknown;
    try { payload = await response.json(); }
    catch { throw new AuthoritativeClientError("Authoritative API returned invalid JSON.", response.status); }
    if (!response.ok) {
      const message = isRecord(payload) && typeof payload.error === "string" ? payload.error : "Authoritative API request failed.";
      throw new AuthoritativeClientError(message, response.status);
    }
    return payload;
  }

  private readSnapshot(value: unknown): AuthoritativeRoomSnapshot<TState> {
    if (!isRecord(value) || typeof value.roomId !== "string"
      || !Number.isSafeInteger(value.version) || (value.version as number) < 0
      || !Number.isSafeInteger(value.updatedAt) || (value.updatedAt as number) < 0
      || !Array.isArray(value.recentOperations) || !("state" in value)) {
      throw new TypeError("Authoritative API returned an invalid room snapshot.");
    }
    return value as unknown as AuthoritativeRoomSnapshot<TState>;
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
