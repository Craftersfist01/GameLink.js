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

export interface SignalDescription {
  protocol: typeof GAME_LINK_PROTOCOL;
  version: 1;
  gameId: string;
  roomId: string;
  type: "offer" | "answer";
  sdp: string;
}

export function isMessageEnvelope(value: unknown): value is MessageEnvelope {
  if (typeof value !== "object" || value === null) return false;
  const item = value as Record<string, unknown>;
  return item.protocol === GAME_LINK_PROTOCOL
    && item.protocolVersion === GAME_LINK_PROTOCOL_VERSION
    && typeof item.gameId === "string"
    && typeof item.roomId === "string"
    && typeof item.messageId === "string"
    && typeof item.senderId === "string"
    && Number.isSafeInteger(item.sequence)
    && typeof item.sentAt === "number"
    && Number.isFinite(item.sentAt)
    && typeof item.type === "string"
    && item.type.length > 0
    && (item.delivery === "reliable" || item.delivery === "unreliable")
    && Object.prototype.hasOwnProperty.call(item, "payload");
}

export function parseSignal(value: string, maxBytes = 128 * 1024): SignalDescription {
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
    || typeof signal.gameId !== "string"
    || typeof signal.roomId !== "string"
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
  roomId: string
): string {
  if (!gameId.trim() || !roomId.trim() || !sdp) {
    throw new TypeError("GameLink signaling requires gameId, roomId and SDP.");
  }
  return JSON.stringify({
    protocol: GAME_LINK_PROTOCOL,
    version: GAME_LINK_PROTOCOL_VERSION,
    gameId,
    roomId,
    type,
    sdp
  } satisfies SignalDescription);
}