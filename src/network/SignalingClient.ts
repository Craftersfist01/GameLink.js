import { EventEmitter } from "../core/EventEmitter";
import { parseSignal, serializeSignal } from "./protocol";
import type { SignalDescription } from "./protocol";

const SIGNAL_PROTOCOL = "gamelink-signaling";
const SIGNAL_VERSION = 1;

export interface SignalingClientSocket {
  readonly readyState: number;
  send(data: string): void;
  close(code?: number, reason?: string): void;
  addEventListener(type: "open", listener: (event: Event) => void): void;
  addEventListener(type: "message", listener: (event: MessageEvent) => void): void;
  addEventListener(type: "error", listener: (event: Event) => void): void;
  addEventListener(type: "close", listener: (event: CloseEvent) => void): void;
}

export interface SignalingClientOptions {
  url: string;
  gameId: string;
  roomId: string;
  token: string;
  discoverable?: boolean;
  roomName?: string;
  inviteOnly?: boolean;
  roomSecret?: string;
  inviteExpiresAt?: number;
  inviteId?: string;
  inviteOneTime?: boolean;
  connectTimeoutMs?: number;
  maxMessageBytes?: number;
  createWebSocket?: (url: string) => SignalingClientSocket;
}

export interface SignalingJoinResult {
  gameId: string;
  roomId: string;
  playerId: string;
  peers: string[];
  iceServers: Array<{ urls: string | string[]; username?: string; credential?: string }>;
}

export interface SignalingClientEvents {
  joined: SignalingJoinResult;
  "peer-joined": { playerId: string };
  "peer-left": { playerId: string };
  offer: { fromPlayerId: string; signal: string };
  answer: { fromPlayerId: string; signal: string };
  ice: { fromPlayerId: string; candidate: Record<string, unknown> };
  error: Error;
  "invite-revoked": { inviteId: string };
  "invite-rotated": { inviteId: string; expiresAt: number };
  close: { code: number; reason: string; wasClean: boolean };
}

/**
 * Authenticated WebSocket client for the optional GameLink signaling backend.
 * It exchanges negotiation data only; the application still owns PeerConnection
 * creation, identity policy and gameplay-state synchronization.
 */
export class SignalingClient {
  readonly events = new EventEmitter<SignalingClientEvents>();
  private socket: SignalingClientSocket | undefined;
  private connectPromise?: Promise<SignalingJoinResult>;
  private joined: SignalingJoinResult | undefined;
  private activeInviteId: string | undefined;
  private closed = false;

  constructor(private readonly options: SignalingClientOptions) {
    this.activeInviteId = options.inviteId;
    const url = new URL(options.url);
    if (url.protocol !== "wss:" && url.protocol !== "ws:") {
      throw new TypeError("SignalingClient requires a ws:// or wss:// URL.");
    }
    for (const [name, value] of Object.entries({
      gameId: options.gameId,
      roomId: options.roomId,
      token: options.token
    })) {
      if (typeof value !== "string" || !value.trim() || value.length > (name === "token" ? 4096 : 128)) {
        throw new TypeError(`${name} must be a non-empty string within its size limit.`);
      }
    }
    if (options.discoverable !== undefined && typeof options.discoverable !== "boolean") {
      throw new TypeError("discoverable must be a boolean.");
    }
    if (options.roomName !== undefined
      && (typeof options.roomName !== "string" || options.roomName.trim().length === 0 || options.roomName.trim().length > 80)) {
      throw new TypeError("roomName must contain 1 to 80 characters.");
    }
    if (options.inviteOnly !== undefined && typeof options.inviteOnly !== "boolean") {
      throw new TypeError("inviteOnly must be a boolean.");
    }
    if (options.inviteOnly === true) {
      if (options.discoverable === true) throw new TypeError("Invite-only rooms cannot be publicly discoverable.");
      if (typeof options.roomSecret !== "string" || !/^[a-f0-9]{64}$/.test(options.roomSecret)) {
        throw new TypeError("Invite-only rooms require a 256-bit roomSecret.");
      }
      if (!Number.isSafeInteger(options.inviteExpiresAt) || (options.inviteExpiresAt as number) <= Date.now()
        || (options.inviteExpiresAt as number) > Date.now() + 7 * 24 * 60 * 60 * 1000) {
        throw new TypeError("Invite-only rooms require a future inviteExpiresAt timestamp.");
      }
      if (typeof options.inviteId !== "string" || !/^[a-f0-9]{32}$/.test(options.inviteId)) throw new TypeError("Invite-only rooms require a 128-bit hexadecimal inviteId.");
      if (options.inviteOneTime !== undefined && typeof options.inviteOneTime !== "boolean") throw new TypeError("inviteOneTime must be a boolean.");
      if (options.inviteOneTime === true && !options.inviteId) throw new TypeError("One-time invites require inviteId.");
    } else if (options.roomSecret !== undefined || options.inviteExpiresAt !== undefined
      || options.inviteId !== undefined || options.inviteOneTime !== undefined) {
      throw new TypeError("roomSecret and inviteExpiresAt require inviteOnly: true.");
    }
    if (options.connectTimeoutMs !== undefined
      && (!Number.isSafeInteger(options.connectTimeoutMs) || options.connectTimeoutMs <= 0)) {
      throw new RangeError("connectTimeoutMs must be a positive safe integer.");
    }
    if (options.maxMessageBytes !== undefined
      && (!Number.isSafeInteger(options.maxMessageBytes) || options.maxMessageBytes <= 0)) {
      throw new RangeError("maxMessageBytes must be a positive safe integer.");
    }
  }

  on<K extends keyof SignalingClientEvents>(
    event: K,
    listener: (payload: SignalingClientEvents[K]) => void
  ): () => void {
    return this.events.on(event, listener);
  }

  get isJoined(): boolean { return this.joined !== undefined && !this.closed; }
  get playerId(): string | undefined { return this.joined?.playerId; }

  connect(): Promise<SignalingJoinResult> {
    if (this.connectPromise) return this.connectPromise;
    if (this.closed) return Promise.reject(new Error("SignalingClient has been closed."));
    const createSocket = this.options.createWebSocket ?? ((url: string) => {
      if (typeof WebSocket === "undefined") throw new Error("WebSocket is not available in this environment.");
      return new WebSocket(url) as unknown as SignalingClientSocket;
    });

    this.connectPromise = new Promise((resolve, reject) => {
      let settled = false;
      const timeout = setTimeout(() => {
        if (settled) return;
        settled = true;
        const error = new Error("Timed out connecting to the GameLink signaling backend.");
        this.events.emit("error", error);
        reject(error);
        this.close();
      }, this.options.connectTimeoutMs ?? 10_000);

      const finish = (error?: Error, result?: SignalingJoinResult) => {
        if (settled) return;
        settled = true;
        clearTimeout(timeout);
        if (error) reject(error);
        else if (result) resolve(result);
      };

      try {
        this.socket = createSocket(this.options.url);
      } catch (error) {
        const normalized = error instanceof Error ? error : new Error(String(error));
        this.events.emit("error", normalized);
        finish(normalized);
        return;
      }

      const socket = this.socket;
      socket.addEventListener("open", () => {
        if (this.closed || socket !== this.socket) return;
        try {
          this.sendRaw({
            type: "join",
            gameId: this.options.gameId,
            roomId: this.options.roomId,
            token: this.options.token,
            ...(this.options.discoverable === undefined ? {} : { discoverable: this.options.discoverable }),
            ...(this.options.roomName === undefined ? {} : { roomName: this.options.roomName.trim() }),
            ...(this.options.inviteOnly === true ? {
              inviteOnly: true, roomSecret: this.options.roomSecret, inviteExpiresAt: this.options.inviteExpiresAt,
              ...(this.options.inviteId === undefined ? {} : { inviteId: this.options.inviteId }),
              ...(this.options.inviteOneTime === undefined ? {} : { inviteOneTime: this.options.inviteOneTime })
            } : {})
          });
        } catch (error) {
          finish(error instanceof Error ? error : new Error(String(error)));
        }
      });
      socket.addEventListener("message", event => {
        if (this.closed || socket !== this.socket) return;
        if (typeof event.data !== "string") {
          const error = new Error("Signaling backend sent a non-text message.");
          this.events.emit("error", error);
          finish(error);
          return;
        }
        let message: unknown;
        try { message = JSON.parse(event.data); }
        catch {
          const error = new Error("Signaling backend sent invalid JSON.");
          this.events.emit("error", error);
          finish(error);
          return;
        }
        try {
          const result = this.handleMessage(message);
          if (result) finish(undefined, result);
          else if (this.isErrorMessage(message)) {
            const error = new Error(message.error);
            this.events.emit("error", error);
            finish(error);
          }
        } catch (error) {
          const normalized = error instanceof Error ? error : new Error(String(error));
          this.events.emit("error", normalized);
          finish(normalized);
        }
      });
      socket.addEventListener("error", () => {
        const error = new Error("WebSocket connection to the GameLink signaling backend failed.");
        this.events.emit("error", error);
        finish(error);
      });
      socket.addEventListener("close", event => {
        this.closed = true;
        this.joined = undefined;
        clearTimeout(timeout);
        this.events.emit("close", {
          code: event.code,
          reason: event.reason,
          wasClean: event.wasClean
        });
        if (!settled) finish(new Error("Signaling connection closed before joining the room."));
        this.events.removeAllListeners();
      });
    });
    return this.connectPromise;
  }

  revokeInvite(): void {
    this.assertJoined();
    if (!this.activeInviteId) throw new Error("There is no active invite to revoke.");
    this.sendRaw({ type: "invite-revoke", inviteId: this.activeInviteId });
  }

  rotateInvite(invite: { gameId: string; roomId: string; secret: string; inviteId: string; expiresAt: number; oneTime: boolean }): void {
    this.assertJoined();
    if (!this.options.inviteOnly || invite.gameId !== this.options.gameId || invite.roomId !== this.options.roomId
      || !/^[a-f0-9]{64}$/.test(invite.secret) || !/^[a-f0-9]{32}$/.test(invite.inviteId)
      || typeof invite.oneTime !== "boolean" || !Number.isSafeInteger(invite.expiresAt)
      || invite.expiresAt <= Date.now() || invite.expiresAt > Date.now() + 7 * 24 * 60 * 60 * 1000) {
      throw new TypeError("rotateInvite requires a valid replacement invite for this room.");
    }
    this.sendRaw({ type: "invite-rotate", secret: invite.secret, inviteId: invite.inviteId,
      inviteExpiresAt: invite.expiresAt, inviteOneTime: invite.oneTime });
  }

  sendOffer(targetPlayerId: string, signalText: string): void {
    this.sendSignal("offer", targetPlayerId, signalText);
  }

  sendAnswer(targetPlayerId: string, signalText: string): void {
    this.sendSignal("answer", targetPlayerId, signalText);
  }

  sendIceCandidate(targetPlayerId: string, candidate: Record<string, unknown>): void {
    this.assertTarget(targetPlayerId);
    if (typeof candidate !== "object" || candidate === null || Array.isArray(candidate)) {
      throw new TypeError("ICE candidate must be an object.");
    }
    this.sendRaw({ type: "ice", targetPlayerId, candidate });
  }

  leave(): void {
    if (this.closed) return;
    if (this.joined) {
      try { this.sendRaw({ type: "leave" }); } catch { /* socket may already be closing */ }
    }
    this.close();
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    const socket = this.socket;
    this.socket = undefined;
    this.joined = undefined;
    if (socket && socket.readyState < 2) {
      try { socket.close(1000, "Leaving GameLink room"); }
      catch { this.events.removeAllListeners(); }
    } else {
      this.events.removeAllListeners();
    }
  }

  private assertJoined(): void {
    if (!this.joined || this.closed) throw new Error("Join a signaling room before managing its invite.");
  }

  private sendSignal(type: "offer" | "answer", targetPlayerId: string, signalText: string): void {
    this.assertTarget(targetPlayerId);
    const signal: SignalDescription = parseSignal(signalText);
    if (signal.type !== type) throw new TypeError(`Expected a ${type} signal.`);
    if (signal.gameId !== this.options.gameId || signal.roomId !== this.options.roomId) {
      throw new Error("Signal belongs to a different game or room.");
    }
    this.sendRaw({ type, targetPlayerId, sdp: signal.sdp });
  }

  private assertTarget(targetPlayerId: string): void {
    if (!this.joined || this.closed) throw new Error("Join a signaling room before sending negotiation data.");
    if (typeof targetPlayerId !== "string" || !targetPlayerId.trim() || targetPlayerId === this.joined.playerId) {
      throw new TypeError("targetPlayerId must identify another player.");
    }
  }

  private sendRaw(payload: Record<string, unknown>): void {
    const socket = this.socket;
    if (!socket || socket.readyState !== 1 || this.closed) {
      throw new Error("Signaling WebSocket is not open.");
    }
    const encoded = JSON.stringify({
      protocol: SIGNAL_PROTOCOL,
      version: SIGNAL_VERSION,
      ...payload
    });
    if (new TextEncoder().encode(encoded).byteLength > (this.options.maxMessageBytes ?? 64 * 1024)) {
      throw new RangeError("Signaling message exceeds the configured maximum size.");
    }
    socket.send(encoded);
  }

  private handleMessage(value: unknown): SignalingJoinResult | undefined {
    if (typeof value !== "object" || value === null || Array.isArray(value)) {
      throw new TypeError("Invalid signaling server message.");
    }
    const message = value as Record<string, unknown>;
    if (message.protocol !== SIGNAL_PROTOCOL || message.version !== SIGNAL_VERSION || typeof message.type !== "string") {
      throw new TypeError("Unsupported signaling server message.");
    }
    if (message.type === "error") {
      if (typeof message.error !== "string") throw new TypeError("Invalid signaling error response.");
      return undefined;
    }
    if (message.gameId !== this.options.gameId || message.roomId !== this.options.roomId) {
      throw new Error("Signaling server message belongs to a different game or room.");
    }
    if (message.type === "invite-revoked") {
      if (typeof message.inviteId !== "string" || message.inviteId !== this.activeInviteId) {
        throw new TypeError("Invalid invite revocation acknowledgement.");
      }
      this.activeInviteId = undefined;
      this.events.emit("invite-revoked", { inviteId: message.inviteId });
      return undefined;
    }
    if (message.type === "invite-rotated") {
      if (typeof message.inviteId !== "string" || !/^[a-f0-9]{32}$/.test(message.inviteId)
        || !Number.isSafeInteger(message.expiresAt) || (message.expiresAt as number) <= Date.now()) {
        throw new TypeError("Invalid invite rotation acknowledgement.");
      }
      this.activeInviteId = message.inviteId;
      this.events.emit("invite-rotated", { inviteId: message.inviteId, expiresAt: message.expiresAt as number });
      return undefined;
    }
    if (message.type === "joined") {
      if (typeof message.playerId !== "string" || !message.playerId.trim() || !Array.isArray(message.peers)
        || !message.peers.every(peer => typeof peer === "string")
        || !Array.isArray(message.iceServers)) {
        throw new TypeError("Invalid signaling join response.");
      }
      const result: SignalingJoinResult = {
        gameId: this.options.gameId,
        roomId: this.options.roomId,
        playerId: message.playerId,
        peers: message.peers as string[],
        iceServers: message.iceServers as SignalingJoinResult["iceServers"]
      };
      this.joined = result;
      this.events.emit("joined", result);
      return result;
    }
    if (message.type === "peer-joined" || message.type === "peer-left") {
      if (typeof message.playerId !== "string" || !message.playerId) {
        throw new TypeError("Invalid peer presence message.");
      }
      this.events.emit(message.type, { playerId: message.playerId });
      return undefined;
    }
    if (message.type === "offer" || message.type === "answer") {
      if (typeof message.fromPlayerId !== "string" || typeof message.sdp !== "string" || !message.sdp) {
        throw new TypeError("Invalid remote signaling description.");
      }
      this.events.emit(message.type, {
        fromPlayerId: message.fromPlayerId,
        signal: serializeSignal(message.type, message.sdp, this.options.gameId, this.options.roomId)
      });
      return undefined;
    }
    if (message.type === "ice") {
      if (typeof message.fromPlayerId !== "string" || typeof message.candidate !== "object"
        || message.candidate === null || Array.isArray(message.candidate)) {
        throw new TypeError("Invalid remote ICE candidate.");
      }
      this.events.emit("ice", {
        fromPlayerId: message.fromPlayerId,
        candidate: message.candidate as Record<string, unknown>
      });
      return undefined;
    }
    throw new TypeError("Unknown signaling server message type.");
  }

  private isErrorMessage(value: unknown): value is { error: string } {
    return typeof value === "object" && value !== null
      && (value as Record<string, unknown>).type === "error"
      && typeof (value as Record<string, unknown>).error === "string";
  }

}
