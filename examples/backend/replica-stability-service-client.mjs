/**
 * Trusted server-side client for the replica registry's service-authenticated
 * synchronization and compaction endpoints. Never bundle this module into a
 * browser application: registrySecret is a backend-only credential.
 */
export class ReplicaStabilityServiceClient {
  #baseUrl;
  #gameId;
  #roomId;
  #registrySecret;
  #getPlayerToken;
  #fetcher;

  constructor({ baseUrl, gameId, roomId, registrySecret, getPlayerToken, fetcher = fetch }) {
    if (!baseUrl || !gameId || !roomId || typeof getPlayerToken !== "function") {
      throw new TypeError("ReplicaStabilityServiceClient requires baseUrl, gameId, roomId and getPlayerToken.");
    }
    if (typeof registrySecret !== "string" || Buffer.byteLength(registrySecret, "utf8") < 32) {
      throw new TypeError("registrySecret must contain at least 32 bytes.");
    }
    const parsed = new URL(baseUrl);
    if (!["http:", "https:"].includes(parsed.protocol)) {
      throw new TypeError("Replica registry baseUrl must use HTTP or HTTPS.");
    }
    this.#baseUrl = parsed.toString().replace(/\/$/, "");
    this.#gameId = gameId;
    this.#roomId = roomId;
    this.#registrySecret = registrySecret;
    this.#getPlayerToken = getPlayerToken;
    this.#fetcher = fetcher;
  }

  async markSynchronized({ replicaId, sessionId, acknowledged }) {
    return this.#post("synchronized", { replicaId, sessionId, acknowledged });
  }

  async acknowledge({ replicaId, sessionId, acknowledged }) {
    return this.#post("acknowledge", { replicaId, sessionId, acknowledged });
  }

  async getStableVector() {
    const value = await this.#request("stable-vector", "GET");
    if (!isRecord(value) || !isRecord(value.stableVector)) {
      throw new TypeError("Replica registry returned an invalid stable vector.");
    }
    return value.stableVector;
  }

  async #post(action, body) {
    validateReplicaPayload(body);
    const value = await this.#request(action, "POST", body);
    if (!isRecord(value) || value.accepted !== true) {
      throw new TypeError("Replica registry returned an invalid acknowledgement response.");
    }
    return value;
  }

  async #request(action, method, body) {
    const token = await this.#getPlayerToken();
    if (typeof token !== "string" || token.trim().length === 0) {
      throw new Error("getPlayerToken() must return a non-empty player bearer token.");
    }
    const url = this.#baseUrl + "/api/games/" + encodeURIComponent(this.#gameId)
      + "/rooms/" + encodeURIComponent(this.#roomId) + "/replicas/" + action;
    const response = await this.#fetcher(url, {
      method,
      headers: {
        Authorization: "Bearer " + token,
        "X-GameLink-Replica-Registry-Key": this.#registrySecret,
        ...(method === "POST" ? { "Content-Type": "application/json" } : {})
      },
      ...(method === "POST" ? { body: JSON.stringify(body) } : {})
    });
    let payload;
    try { payload = await response.json(); }
    catch { throw new ReplicaStabilityServiceClientError("Replica registry returned invalid JSON.", response.status); }
    if (!response.ok) {
      const message = isRecord(payload) && typeof payload.error === "string"
        ? payload.error : "Replica registry request failed.";
      throw new ReplicaStabilityServiceClientError(message, response.status);
    }
    return payload;
  }
}

export class ReplicaStabilityServiceClientError extends Error {
  constructor(message, status) {
    super(message);
    this.name = "ReplicaStabilityServiceClientError";
    this.status = status;
  }
}

function validateReplicaPayload(value) {
  if (!isRecord(value) || typeof value.replicaId !== "string"
    || !/^[a-zA-Z0-9._-]{1,95}$/.test(value.replicaId)
    || typeof value.sessionId !== "string" || value.sessionId.length < 16 || value.sessionId.length > 256
    || !isRecord(value.acknowledged)) {
    throw new TypeError("replicaId, sessionId and acknowledged are required.");
  }
  const entries = Object.entries(value.acknowledged);
  if (entries.length > 256) throw new RangeError("Acknowledgement vector exceeds 256 actors.");
  for (const [actor, sequence] of entries) {
    if (!actor || actor.length > 128 || !Number.isSafeInteger(sequence) || sequence < 0) {
      throw new TypeError("Acknowledgement vectors require actor IDs and non-negative safe integer sequences.");
    }
  }
}

function isRecord(value) {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}
