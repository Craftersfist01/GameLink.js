export const GAME_LINK_PROTOCOL = "gamelink" as const;
export const GAME_LINK_PROTOCOL_VERSION = 1;

export type DeliveryMode = "reliable" | "unreliable";

export interface MessageEnvelope<T = unknown> {
  protocol: typeof GAME_LINK_PROTOCOL;
  protocolVersion: number;
  gameId: string;
  roomId: string;
  messageId: string;
  senderId: string;
  sequence: number;
  sentAt: number;
  type: string;
  delivery: DeliveryMode;
  payload: T;
}

/** Internal transport frame. It is never emitted as an application message. */
export interface AcknowledgementFrame {
  protocol: typeof GAME_LINK_PROTOCOL;
  protocolVersion: typeof GAME_LINK_PROTOCOL_VERSION;
  control: "ack";
  gameId: string;
  roomId: string;
  messageId: string;
  senderId: string;
  recipientId: string;
}

export interface SignalDescription {
  protocol: typeof GAME_LINK_PROTOCOL;
  version: 1;
  gameId: string;
  roomId: string;
  type: "offer" | "answer";
  sdp: string;
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

export function isAcknowledgementFrame(value: unknown): value is AcknowledgementFrame {
  if (typeof value !== "object" || value === null) return false;
  const item = value as Record<string, unknown>;
  return item.protocol === GAME_LINK_PROTOCOL
    && item.protocolVersion === GAME_LINK_PROTOCOL_VERSION
    && item.control === "ack"
    && isNonEmptyString(item.gameId)
    && isNonEmptyString(item.roomId)
    && isNonEmptyString(item.messageId)
    && isNonEmptyString(item.senderId)
    && isNonEmptyString(item.recipientId);
}

export function isMessageEnvelope(value: unknown): value is MessageEnvelope {
  if (typeof value !== "object" || value === null) return false;
  const item = value as Record<string, unknown>;
  return item.protocol === GAME_LINK_PROTOCOL
    && item.protocolVersion === GAME_LINK_PROTOCOL_VERSION
    && isNonEmptyString(item.gameId)
    && isNonEmptyString(item.roomId)
    && isNonEmptyString(item.messageId)
    && isNonEmptyString(item.senderId)
    && Number.isSafeInteger(item.sequence)
    && (item.sequence as number) > 0
    && typeof item.sentAt === "number"
    && Number.isFinite(item.sentAt)
    && item.sentAt >= 0
    && isNonEmptyString(item.type)
    && (item.delivery === "reliable" || item.delivery === "unreliable")
    && Object.prototype.hasOwnProperty.call(item, "payload");
}

export function parseSignal(value: string, maxBytes = 128 * 1024): SignalDescription {
  if (!Number.isSafeInteger(maxBytes) || maxBytes <= 0) {
    throw new RangeError("maxBytes must be a positive safe integer.");
  }
  if (new TextEncoder().encode(value).byteLength > maxBytes) {
    throw new RangeError("GameLink signaling payload exceeds the configured maximum size.");
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(value);
  } catch {
    throw new TypeError("Invalid GameLink signal: expected JSON.");
  }

  if (typeof parsed !== "object" || parsed === null) {
    throw new TypeError("Invalid GameLink signal: expected an object.");
  }

  const signal = parsed as Record<string, unknown>;
  if (
    signal.protocol !== GAME_LINK_PROTOCOL
    || signal.version !== GAME_LINK_PROTOCOL_VERSION
    || !isNonEmptyString(signal.gameId)
    || !isNonEmptyString(signal.roomId)
    || (signal.type !== "offer" && signal.type !== "answer")
    || typeof signal.sdp !== "string"
    || signal.sdp.length === 0
  ) {
    throw new TypeError("Invalid or incompatible GameLink signal.");
  }

  return signal as unknown as SignalDescription;
}

export function serializeSignal(
  type: "offer" | "answer",
  sdp: string,
  gameId: string,
  roomId: string,
  maxBytes = 128 * 1024
): string {
  if (!isNonEmptyString(gameId) || !isNonEmptyString(roomId) || !sdp) {
    throw new TypeError("GameLink signaling requires gameId, roomId and SDP.");
  }
  if (!Number.isSafeInteger(maxBytes) || maxBytes <= 0) {
    throw new RangeError("maxBytes must be a positive safe integer.");
  }

  const encoded = JSON.stringify({
    protocol: GAME_LINK_PROTOCOL,
    version: GAME_LINK_PROTOCOL_VERSION,
    gameId,
    roomId,
    type,
    sdp
  } satisfies SignalDescription);

  if (new TextEncoder().encode(encoded).byteLength > maxBytes) {
    throw new RangeError("GameLink signaling payload exceeds the configured maximum size.");
  }
  return encoded;
}
