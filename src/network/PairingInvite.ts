import { parseSignal } from "./protocol";

export const PAIRING_INVITE_KIND = "gamelink-pairing" as const;
export const PAIRING_INVITE_VERSION = 1 as const;
export const DEFAULT_PAIRING_INVITE_TTL_MS = 5 * 60 * 1000;
export const DEFAULT_PAIRING_INVITE_MAX_BYTES = 160 * 1024;

interface PairingInviteBase {
  kind: typeof PAIRING_INVITE_KIND;
  version: typeof PAIRING_INVITE_VERSION;
  fromPlayerId: string;
  signal: string;
  createdAt: number;
  expiresAt: number;
}

export interface PairingOfferInvite extends PairingInviteBase {
  role: "offer";
}

export interface PairingAnswerInvite extends PairingInviteBase {
  role: "answer";
  toPlayerId: string;
}

export type PairingInvite = PairingOfferInvite | PairingAnswerInvite;

export interface CreatePairingInviteOptions {
  role: "offer" | "answer";
  fromPlayerId: string;
  signal: string;
  toPlayerId?: string;
  now?: number;
  ttlMs?: number;
}

export interface ParsePairingInviteOptions {
  now?: number;
  maxBytes?: number;
}

function isPlayerId(value: unknown): value is string {
  return typeof value === "string" && /^[a-zA-Z0-9_-]{1,32}$/.test(value);
}

function assertTimestamp(value: number, name: string): void {
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new RangeError(`${name} must be a non-negative safe integer timestamp.`);
  }
}

/** Creates a short-lived, versioned QR/text pairing payload. This is not authentication. */
export function createPairingInvite(options: CreatePairingInviteOptions): PairingInvite {
  if (!isPlayerId(options.fromPlayerId)) {
    throw new TypeError("fromPlayerId must contain 1-32 letters, numbers, underscores or hyphens.");
  }
  const now = options.now ?? Date.now();
  const ttlMs = options.ttlMs ?? DEFAULT_PAIRING_INVITE_TTL_MS;
  assertTimestamp(now, "now");
  if (!Number.isSafeInteger(ttlMs) || ttlMs <= 0) {
    throw new RangeError("ttlMs must be a positive safe integer.");
  }
  const expiresAt = now + ttlMs;
  assertTimestamp(expiresAt, "expiresAt");

  const signal = parseSignal(options.signal);
  if (signal.type !== options.role) {
    throw new TypeError(`A pairing ${options.role} invite must contain a ${options.role} signal.`);
  }

  if (options.role === "offer") {
    if (options.toPlayerId !== undefined) throw new TypeError("Offer invites must not specify toPlayerId.");
    return {
      kind: PAIRING_INVITE_KIND,
      version: PAIRING_INVITE_VERSION,
      role: "offer",
      fromPlayerId: options.fromPlayerId,
      signal: options.signal,
      createdAt: now,
      expiresAt
    };
  }

  if (!isPlayerId(options.toPlayerId)) {
    throw new TypeError("Answer invites require a valid toPlayerId.");
  }
  if (options.toPlayerId === options.fromPlayerId) {
    throw new TypeError("An answer invite must target a different player.");
  }
  return {
    kind: PAIRING_INVITE_KIND,
    version: PAIRING_INVITE_VERSION,
    role: "answer",
    fromPlayerId: options.fromPlayerId,
    toPlayerId: options.toPlayerId,
    signal: options.signal,
    createdAt: now,
    expiresAt
  };
}

/** Encodes an invite as the UTF-8 JSON string used by QR codes and copy/paste. */
export function serializePairingInvite(invite: PairingInvite, maxBytes = DEFAULT_PAIRING_INVITE_MAX_BYTES): string {
  if (!Number.isSafeInteger(maxBytes) || maxBytes <= 0) {
    throw new RangeError("maxBytes must be a positive safe integer.");
  }
  const encoded = JSON.stringify(invite);
  if (encoded === undefined) throw new TypeError("Pairing invite is not serializable.");
  if (new TextEncoder().encode(encoded).byteLength > maxBytes) {
    throw new RangeError("GameLink pairing invite exceeds the configured maximum size.");
  }
  return encoded;
}

/**
 * Creates a shareable web link. The payload is stored in the URL fragment so it
 * is not sent in HTTP requests, access logs or referrer headers.
 * The existing fragment is replaced; use a dedicated join-page URL.
 */
export function createPairingInviteUrl(invite: PairingInvite, baseUrl: string): string {
  const url = new URL(baseUrl);
  if (url.protocol !== "https:" && url.protocol !== "http:") {
    throw new TypeError("Pairing invite links require an HTTP(S) URL.");
  }
  const params = new URLSearchParams();
  params.set("gamelink-invite", serializePairingInvite(invite));
  url.hash = params.toString();
  return url.toString();
}

/**
 * Reads and validates a GameLink invite from a link fragment.
 * Returns null when the URL is not a GameLink invite link.
 */
export function parsePairingInviteUrl(
  input: string | URL,
  options: ParsePairingInviteOptions = {}
): PairingInvite | null {
  const url = new URL(input.toString());
  const params = new URLSearchParams(url.hash.replace(/^#/, ""));
  const values = params.getAll("gamelink-invite");
  if (values.length === 0) return null;
  if (values.length !== 1) throw new TypeError("Pairing invite URL must contain exactly one invite payload.");
  const payload = values[0];
  if (payload === undefined) throw new TypeError("Pairing invite URL is missing its payload.");
  return parsePairingInvite(payload, options);
}

/** Parses, validates and checks expiry before an invite is used for WebRTC signaling. */
export function parsePairingInvite(
  text: string,
  options: ParsePairingInviteOptions = {}
): PairingInvite {
  const maxBytes = options.maxBytes ?? DEFAULT_PAIRING_INVITE_MAX_BYTES;
  if (!Number.isSafeInteger(maxBytes) || maxBytes <= 0) {
    throw new RangeError("maxBytes must be a positive safe integer.");
  }
  if (new TextEncoder().encode(text).byteLength > maxBytes) {
    throw new RangeError("GameLink pairing invite exceeds the configured maximum size.");
  }

  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    throw new TypeError("Invalid GameLink pairing invite: expected JSON.");
  }
  if (typeof value !== "object" || value === null) {
    throw new TypeError("Invalid GameLink pairing invite: expected an object.");
  }
  const item = value as Record<string, unknown>;
  if (
    item.kind !== PAIRING_INVITE_KIND
    || item.version !== PAIRING_INVITE_VERSION
    || (item.role !== "offer" && item.role !== "answer")
    || !isPlayerId(item.fromPlayerId)
    || typeof item.signal !== "string"
    || !Number.isSafeInteger(item.createdAt)
    || !Number.isSafeInteger(item.expiresAt)
    || (item.createdAt as number) < 0
    || (item.expiresAt as number) <= (item.createdAt as number)
  ) {
    throw new TypeError("Invalid or unsupported GameLink pairing invite.");
  }

  const now = options.now ?? Date.now();
  assertTimestamp(now, "now");
  if ((item.expiresAt as number) <= now) {
    throw new Error("GameLink pairing invite has expired. Create a new offer.");
  }

  const signal = parseSignal(item.signal);
  if (signal.type !== item.role) {
    throw new TypeError("Pairing invite role does not match its signaling payload.");
  }

  if (item.role === "offer") {
    if (item.toPlayerId !== undefined) throw new TypeError("Offer invite must not specify toPlayerId.");
    return item as unknown as PairingOfferInvite;
  }

  if (!isPlayerId(item.toPlayerId) || item.toPlayerId === item.fromPlayerId) {
    throw new TypeError("Answer invite has an invalid target player ID.");
  }
  return item as unknown as PairingAnswerInvite;
}
