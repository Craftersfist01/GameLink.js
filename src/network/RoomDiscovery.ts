export interface SignalingRoomSummary {
  gameId: string;
  roomId: string;
  playerCount: number;
  maxPlayers: number;
  name?: string;
}

export class RoomDiscoveryError extends Error {
  constructor(message: string, readonly status?: number) {
    super(message);
    this.name = "RoomDiscoveryError";
  }
}

export interface DiscoverRoomsOptions {
  /** Base URL of the optional GameLink reference backend. */
  endpoint: string;
  gameId: string;
  /** Short-lived bearer token issued by the application's authentication service. */
  token: string;
  limit?: number;
  /** Optional fetch implementation for tests, workers or custom runtimes. */
  fetcher?: typeof fetch;
}

function isRoomSummary(value: unknown, gameId: string): value is SignalingRoomSummary {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const room = value as Record<string, unknown>;
  return room.gameId === gameId
    && typeof room.roomId === "string" && room.roomId.length > 0
    && Number.isSafeInteger(room.playerCount) && (room.playerCount as number) > 0
    && Number.isSafeInteger(room.maxPlayers) && (room.maxPlayers as number) > 0
    && (room.name === undefined || (typeof room.name === "string" && room.name.length <= 80));
}

/** Fetches the authenticated public-room directory from an optional GameLink backend. */
export async function discoverRooms(options: DiscoverRoomsOptions): Promise<SignalingRoomSummary[]> {
  if (typeof options.gameId !== "string" || !options.gameId.trim() || options.gameId.length > 128) {
    throw new TypeError("gameId must contain 1 to 128 characters.");
  }
  if (typeof options.token !== "string" || !options.token.trim()) {
    throw new TypeError("A bearer token is required for room discovery.");
  }
  const limit = options.limit ?? 50;
  if (!Number.isSafeInteger(limit) || limit <= 0 || limit > 50) {
    throw new RangeError("limit must be an integer from 1 to 50.");
  }
  const endpoint = new URL(options.endpoint);
  if (endpoint.protocol !== "https:" && endpoint.protocol !== "http:") {
    throw new TypeError("Room discovery requires an HTTP(S) endpoint.");
  }
  const url = new URL(
    `/api/games/${encodeURIComponent(options.gameId)}/rooms`,
    endpoint
  );
  url.searchParams.set("limit", String(limit));
  const fetcher = options.fetcher ?? globalThis.fetch;
  if (typeof fetcher !== "function") {
    throw new RoomDiscoveryError("No fetch implementation is available in this runtime.");
  }

  let response: Response;
  try {
    response = await fetcher(url.toString(), {
      method: "GET",
      headers: {
        authorization: `Bearer ${options.token}`,
        accept: "application/json"
      }
    });
  } catch (error) {
    throw new RoomDiscoveryError(
      error instanceof Error ? `Room discovery request failed: ${error.message}` : "Room discovery request failed."
    );
  }
  if (!response.ok) {
    throw new RoomDiscoveryError(
      `Room discovery failed with HTTP ${response.status}.`,
      response.status
    );
  }

  let payload: unknown;
  try { payload = await response.json(); }
  catch { throw new RoomDiscoveryError("Room discovery returned invalid JSON.", response.status); }
  if (typeof payload !== "object" || payload === null || !Array.isArray((payload as Record<string, unknown>).rooms)) {
    throw new RoomDiscoveryError("Room discovery returned an invalid response.", response.status);
  }
  const rooms = (payload as { rooms: unknown[] }).rooms;
  if (rooms.length > limit) {
    throw new RoomDiscoveryError("Room discovery returned more rooms than requested.", response.status);
  }
  const validatedRooms: SignalingRoomSummary[] = [];
  for (const room of rooms) {
    if (!isRoomSummary(room, options.gameId)) {
      throw new RoomDiscoveryError("Room discovery returned invalid room metadata.", response.status);
    }
    validatedRooms.push(room);
  }
  return validatedRooms;
}
