export const ROOM_INVITE_KIND = "gamelink-room-invite" as const;
export const ROOM_INVITE_VERSION = 2 as const;
export const DEFAULT_ROOM_INVITE_TTL_MS = 60 * 60 * 1000;
export const MAX_ROOM_INVITE_TTL_MS = 7 * 24 * 60 * 60 * 1000;
export const MAX_ROOM_INVITE_BYTES = 16 * 1024;

export interface RoomInvite {
  kind: typeof ROOM_INVITE_KIND;
  version: typeof ROOM_INVITE_VERSION;
  gameId: string;
  roomId: string;
  signalingUrl: string;
  secret: string;
  inviteId: string;
  oneTime: boolean;
  createdAt: number;
  expiresAt: number;
}

export interface CreateRoomInviteOptions {
  gameId: string;
  roomId: string;
  signalingUrl: string;
  now?: number;
  ttlMs?: number;
  oneTime?: boolean;
  /** Override only for deterministic tests; production should use Web Crypto. */
  randomBytes?: (length: number) => Uint8Array;
}

export interface ParseRoomInviteOptions {
  now?: number;
  maxBytes?: number;
}

function isId(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0 && value.length <= 128;
}

function assertTimestamp(value: number, name: string): void {
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new RangeError(`${name} must be a non-negative safe integer timestamp.`);
  }
}

function randomHex(length: number, randomBytes?: (length: number) => Uint8Array): string {
  let bytes: Uint8Array;
  if (randomBytes) {
    bytes = randomBytes(length);
  } else {
    if (!globalThis.crypto?.getRandomValues) {
      throw new Error("Secure random generation is unavailable; room invites require Web Crypto.");
    }
    bytes = globalThis.crypto.getRandomValues(new Uint8Array(length));
  }
  if (!(bytes instanceof Uint8Array) || bytes.byteLength !== length) {
    throw new TypeError("Room invite randomBytes must return exactly " + length + " bytes.");
  }
  return Array.from(bytes, value => value.toString(16).padStart(2, "0")).join("");
}

function validateSignalingUrl(value: string): string {
  const url = new URL(value);
  if ((url.protocol !== "wss:" && url.protocol !== "ws:")
    || url.username || url.password) {
    throw new TypeError("Room invite signalingUrl must be a ws:// or wss:// URL without embedded credentials.");
  }
  return url.toString();
}

/** Creates an expiring invite with a 256-bit bearer secret for an invite-only room. */
export function createRoomInvite(options: CreateRoomInviteOptions): RoomInvite {
  if (!isId(options.gameId) || !isId(options.roomId)) {
    throw new TypeError("gameId and roomId must contain 1 to 128 characters.");
  }
  const now = options.now ?? Date.now();
  const ttlMs = options.ttlMs ?? DEFAULT_ROOM_INVITE_TTL_MS;
  assertTimestamp(now, "now");
  if (!Number.isSafeInteger(ttlMs) || ttlMs <= 0 || ttlMs > MAX_ROOM_INVITE_TTL_MS) {
    throw new RangeError("ttlMs must be between 1 ms and 7 days.");
  }
  if (options.oneTime !== undefined && typeof options.oneTime !== "boolean") {
    throw new TypeError("oneTime must be a boolean.");
  }
  const expiresAt = now + ttlMs;
  assertTimestamp(expiresAt, "expiresAt");
  return {
    kind: ROOM_INVITE_KIND,
    version: ROOM_INVITE_VERSION,
    gameId: options.gameId,
    roomId: options.roomId,
    signalingUrl: validateSignalingUrl(options.signalingUrl),
    secret: randomHex(32, options.randomBytes),
    inviteId: randomHex(16, options.randomBytes),
    oneTime: options.oneTime ?? false,
    createdAt: now,
    expiresAt
  };
}

export function serializeRoomInvite(invite: RoomInvite, maxBytes = MAX_ROOM_INVITE_BYTES): string {
  if (!Number.isSafeInteger(maxBytes) || maxBytes <= 0) {
    throw new RangeError("maxBytes must be a positive safe integer.");
  }
  const encoded = JSON.stringify(invite);
  if (encoded === undefined) throw new TypeError("Room invite is not serializable.");
  if (new TextEncoder().encode(encoded).byteLength > maxBytes) {
    throw new RangeError("GameLink room invite exceeds the configured maximum size.");
  }
  return encoded;
}

/** Creates a link whose invite secret is kept in the URL fragment, not the HTTP request. */
export function createRoomInviteUrl(invite: RoomInvite, joinPageUrl: string): string {
  const url = new URL(joinPageUrl);
  if (url.protocol !== "https:" && url.protocol !== "http:") {
    throw new TypeError("Room invite links require an HTTP(S) join page.");
  }
  const params = new URLSearchParams();
  params.set("gamelink-room-invite", serializeRoomInvite(invite));
  url.hash = params.toString();
  return url.toString();
}

export function parseRoomInvite(
  text: string,
  options: ParseRoomInviteOptions = {}
): RoomInvite {
  const maxBytes = options.maxBytes ?? MAX_ROOM_INVITE_BYTES;
  if (!Number.isSafeInteger(maxBytes) || maxBytes <= 0) {
    throw new RangeError("maxBytes must be a positive safe integer.");
  }
  if (new TextEncoder().encode(text).byteLength > maxBytes) {
    throw new RangeError("GameLink room invite exceeds the configured maximum size.");
  }
  let value: unknown;
  try { value = JSON.parse(text); }
  catch { throw new TypeError("Invalid GameLink room invite: expected JSON."); }
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new TypeError("Invalid GameLink room invite: expected an object.");
  }
  const item = value as Record<string, unknown>;
  if (item.kind !== ROOM_INVITE_KIND || item.version !== ROOM_INVITE_VERSION
    || !isId(item.gameId) || !isId(item.roomId)
    || typeof item.signalingUrl !== "string"
    || typeof item.secret !== "string" || !/^[a-f0-9]{64}$/.test(item.secret)
    || typeof item.inviteId !== "string" || !/^[a-f0-9]{32}$/.test(item.inviteId)
    || typeof item.oneTime !== "boolean"
    || !Number.isSafeInteger(item.createdAt) || !Number.isSafeInteger(item.expiresAt)
    || (item.createdAt as number) < 0
    || (item.expiresAt as number) <= (item.createdAt as number)
    || (item.expiresAt as number) - (item.createdAt as number) > MAX_ROOM_INVITE_TTL_MS) {
    throw new TypeError("Invalid or unsupported GameLink room invite.");
  }
  const signalingUrl = validateSignalingUrl(item.signalingUrl);
  const now = options.now ?? Date.now();
  assertTimestamp(now, "now");
  if ((item.createdAt as number) > now + 60_000) {
    throw new TypeError("Room invite creation time is in the future.");
  }
  if ((item.expiresAt as number) <= now) {
    throw new Error("GameLink room invite has expired. Ask the host for a new invite.");
  }
  return {
    kind: ROOM_INVITE_KIND,
    version: ROOM_INVITE_VERSION,
    gameId: item.gameId,
    roomId: item.roomId,
    signalingUrl,
    secret: item.secret,
    inviteId: item.inviteId,
    oneTime: item.oneTime,
    createdAt: item.createdAt as number,
    expiresAt: item.expiresAt as number
  };
}

export function parseRoomInviteUrl(
  input: string | URL,
  options: ParseRoomInviteOptions = {}
): RoomInvite | null {
  const url = new URL(input.toString());
  const params = new URLSearchParams(url.hash.replace(/^#/, ""));
  const values = params.getAll("gamelink-room-invite");
  if (values.length === 0) return null;
  if (values.length !== 1) {
    throw new TypeError("Room invite URL must contain exactly one invite payload.");
  }
  const payload = values[0];
  if (payload === undefined) throw new TypeError("Room invite URL is missing its payload.");
  return parseRoomInvite(payload, options);
}
