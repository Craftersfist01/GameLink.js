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


  /** Subscribe to authoritative snapshots; reconnects with bounded exponential backoff. */
  subscribe(
    onSnapshot: (snapshot: AuthoritativeRoomSnapshot<TState>) => void,
    options: { signal?: AbortSignal; initialDelayMs?: number; maxDelayMs?: number } = {}
  ): () => void {
    if (typeof onSnapshot !== "function") throw new TypeError("onSnapshot must be a function.");
    const controller = new AbortController();
    const externalSignal = options.signal;
    const abort = () => controller.abort(externalSignal?.reason);
    if (externalSignal?.aborted) abort();
    else externalSignal?.addEventListener("abort", abort, { once: true });
    const initialDelay = options.initialDelayMs ?? 500;
    const maxDelay = options.maxDelayMs ?? 10_000;
    if (!Number.isSafeInteger(initialDelay) || initialDelay < 0
      || !Number.isSafeInteger(maxDelay) || maxDelay < initialDelay) {
      throw new RangeError("Invalid live subscription retry delays.");
    }
    let lastVersion = -1;
    const wait = (ms: number) => new Promise<void>(resolve => {
      const timer = setTimeout(resolve, ms);
      controller.signal.addEventListener("abort", () => { clearTimeout(timer); resolve(); }, { once: true });
    });
    const run = async () => {
      let attempt = 0;
      while (!controller.signal.aborted) {
        try {
          const token = await this.options.getToken();
          if (typeof token !== "string" || !token.trim()) throw new Error("getToken() must return a bearer token.");
          const url = `${this.baseUrl}/api/games/${encodeURIComponent(this.options.gameId)}/rooms/${encodeURIComponent(this.options.roomId)}/events`;
          const response = await this.fetcher(url, {
            headers: { Authorization: `Bearer ${token}`, Accept: "text/event-stream" },
            signal: controller.signal
          });
          if (!response.ok || !response.body) {
            if (response.status >= 400 && response.status < 500) break;
            throw new AuthoritativeClientError("Live subscription failed.", response.status);
          }
          attempt = 0;
          const reader = response.body.getReader();
          const decoder = new TextDecoder();
          let buffer = "";
          while (!controller.signal.aborted) {
            const { value, done } = await reader.read();
            if (done) break;
            buffer += decoder.decode(value, { stream: true });
            let boundary = buffer.indexOf("\n\n");
            while (boundary >= 0) {
              const frame = buffer.slice(0, boundary);
              buffer = buffer.slice(boundary + 2);
              const data = frame.split(/\r?\n/).filter(line => line.startsWith("data:"))
                .map(line => line.slice(5).trimStart()).join("\n");
              if (data) {
                const snapshot = this.readSnapshot(JSON.parse(data));
                if (snapshot.roomId !== this.options.roomId) throw new TypeError("Live snapshot belongs to another room.");
                if (snapshot.version > lastVersion) {
                  lastVersion = snapshot.version;
                  onSnapshot(snapshot);
                }
              }
              boundary = buffer.indexOf("\n\n");
            }
          }
          try { await reader.cancel(); } catch { /* stream already closed */ }
        } catch {
          if (controller.signal.aborted) break;
        }
        if (!controller.signal.aborted) await wait(Math.min(maxDelay, initialDelay * 2 ** Math.min(attempt++, 8)));
      }
    };
    void run();
    return () => {
      externalSignal?.removeEventListener("abort", abort);
      controller.abort();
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
