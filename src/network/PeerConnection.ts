import { EventEmitter } from "../core/EventEmitter";
import { GAME_LINK_PROTOCOL, GAME_LINK_PROTOCOL_VERSION, isMessageEnvelope, parseSignal, serializeSignal } from "./protocol";
import type { DeliveryMode, MessageEnvelope } from "./protocol";

export interface PeerConnectionOptions {
  gameId: string;
  roomId: string;
  playerId: string;
  iceServers?: RTCIceServer[];
  maxMessageBytes?: number;
  maxSignalBytes?: number;
  maxBufferedAmount?: number;
  iceGatheringTimeoutMs?: number;
  maxRememberedMessageIds?: number;
  messageIdTtlMs?: number;
}

export interface PeerConnectionEvents {
  message: MessageEnvelope;
  statechange: RTCPeerConnectionState;
  error: { error: Error };
  close: undefined;
}

const RELIABLE_CHANNEL = "gamelink-reliable";
const UNRELIABLE_CHANNEL = "gamelink-unreliable";

function toError(value: unknown): Error {
  return value instanceof Error ? value : new Error(String(value));
}

/**
 * One WebRTC connection to one remote peer.
 *
 * The offer/answer strings can be transferred manually (for example as QR
 * content). ICE gathering is completed before returning a signal, so this
 * implementation uses non-trickle signaling.
 */
export class PeerConnection {
  readonly events = new EventEmitter<PeerConnectionEvents>();
  private readonly peer: RTCPeerConnection;
  private reliable: RTCDataChannel | undefined;
  private unreliable: RTCDataChannel | undefined;
  private sequence = 0;
  private closed = false;
  private readonly receivedMessageIds = new Map<string, number>();

  constructor(private readonly options: PeerConnectionOptions) {
    if (!options.gameId.trim()) throw new TypeError("gameId must not be empty.");
    if (!options.roomId.trim()) throw new TypeError("roomId must not be empty.");
    if (!options.playerId.trim()) throw new TypeError("playerId must not be empty.");
    for (const [name, value] of Object.entries({
      maxMessageBytes: options.maxMessageBytes,
      maxSignalBytes: options.maxSignalBytes,
      maxBufferedAmount: options.maxBufferedAmount,
      iceGatheringTimeoutMs: options.iceGatheringTimeoutMs,
      maxRememberedMessageIds: options.maxRememberedMessageIds,
      messageIdTtlMs: options.messageIdTtlMs
    })) {
      if (value !== undefined && (!Number.isSafeInteger(value) || value <= 0)) {
        throw new RangeError(`${name} must be a positive safe integer.`);
      }
    }

    if (typeof RTCPeerConnection === "undefined") {
      throw new Error("WebRTC is not available in this environment.");
    }

    this.peer = new RTCPeerConnection({ iceServers: options.iceServers ?? [] });
    this.peer.addEventListener("connectionstatechange", this.handleStateChange);
    this.peer.addEventListener("datachannel", this.handleDataChannel);
  }

  on<K extends keyof PeerConnectionEvents>(
    event: K,
    listener: (payload: PeerConnectionEvents[K]) => void
  ): () => void {
    return this.events.on(event, listener);
  }

  get gameId(): string {
    return this.options.gameId;
  }

  get roomId(): string {
    return this.options.roomId;
  }

  get playerId(): string {
    return this.options.playerId;
  }

  get connectionState(): RTCPeerConnectionState {
    return this.peer.connectionState;
  }

  get signalingState(): RTCSignalingState {
    return this.peer.signalingState;
  }

  async createOffer(): Promise<string> {
    this.assertOpen();
    if (this.peer.signalingState !== "stable") {
      throw new Error(`Cannot create an offer while signaling state is ${this.peer.signalingState}.`);
    }

    this.createDataChannels();
    try {
      const offer = await this.peer.createOffer();
      await this.peer.setLocalDescription(offer);
      await this.waitForIceGathering();
      this.assertOpen();
      const sdp = this.peer.localDescription?.sdp;
      if (!sdp) throw new Error("WebRTC did not produce a local offer.");
      return serializeSignal("offer", sdp, this.options.gameId, this.options.roomId, this.options.maxSignalBytes);
    } catch (error) {
      this.emitError(error);
      throw toError(error);
    }
  }

  async acceptOffer(signalText: string): Promise<string> {
    this.assertOpen();
    const signal = parseSignal(signalText, this.options.maxSignalBytes);
    this.assertSignalScope(signal.gameId, signal.roomId);
    if (signal.type !== "offer") throw new TypeError("Expected an offer signal.");
    if (this.peer.signalingState !== "stable") {
      throw new Error(`Cannot accept an offer while signaling state is ${this.peer.signalingState}.`);
    }

    try {
      await this.peer.setRemoteDescription({ type: "offer", sdp: signal.sdp });
      const answer = await this.peer.createAnswer();
      await this.peer.setLocalDescription(answer);
      await this.waitForIceGathering();
      this.assertOpen();
      const sdp = this.peer.localDescription?.sdp;
      if (!sdp) throw new Error("WebRTC did not produce a local answer.");
      return serializeSignal("answer", sdp, this.options.gameId, this.options.roomId, this.options.maxSignalBytes);
    } catch (error) {
      this.emitError(error);
      throw toError(error);
    }
  }

  async acceptAnswer(signalText: string): Promise<void> {
    this.assertOpen();
    const signal = parseSignal(signalText, this.options.maxSignalBytes);
    this.assertSignalScope(signal.gameId, signal.roomId);
    if (signal.type !== "answer") throw new TypeError("Expected an answer signal.");
    if (this.peer.signalingState !== "have-local-offer") {
      throw new Error(`Cannot accept an answer while signaling state is ${this.peer.signalingState}.`);
    }

    try {
      await this.peer.setRemoteDescription({ type: "answer", sdp: signal.sdp });
    } catch (error) {
      this.emitError(error);
      throw toError(error);
    }
  }

  send<T>(type: string, payload: T, delivery: DeliveryMode = "reliable"): string {
    this.assertOpen();
    if (!type.trim()) throw new TypeError("Message type must not be empty.");
    if (payload === undefined) throw new TypeError("Message payload must not be undefined.");

    const channel = delivery === "reliable" ? this.reliable : this.unreliable;
    if (!channel || channel.readyState !== "open") {
      throw new Error(`The ${delivery} data channel is not open.`);
    }

    const sequence = ++this.sequence;
    const envelope: MessageEnvelope<T> = {
      protocol: GAME_LINK_PROTOCOL,
      protocolVersion: GAME_LINK_PROTOCOL_VERSION,
      gameId: this.options.gameId,
      roomId: this.options.roomId,
      messageId: this.createMessageId(sequence),
      senderId: this.options.playerId,
      sequence,
      sentAt: Date.now(),
      type,
      delivery,
      payload
    };

    let encoded: string;
    try {
      encoded = JSON.stringify(envelope);
    } catch (error) {
      throw new TypeError(`Message payload is not JSON serializable: ${toError(error).message}`);
    }
    if (encoded === undefined) throw new TypeError("Message payload is not JSON serializable.");

    const bytes = new TextEncoder().encode(encoded).byteLength;
    if (bytes > (this.options.maxMessageBytes ?? 64 * 1024)) {
      throw new RangeError("GameLink message exceeds the configured maximum size.");
    }
    if (channel.bufferedAmount > (this.options.maxBufferedAmount ?? 1024 * 1024)) {
      throw new Error("WebRTC data channel is backpressured; retry after bufferedAmount decreases.");
    }

    channel.send(encoded);
    return envelope.messageId;
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.reliable?.close();
    this.unreliable?.close();
    this.peer.removeEventListener("connectionstatechange", this.handleStateChange);
    this.peer.removeEventListener("datachannel", this.handleDataChannel);
    this.peer.close();
    this.receivedMessageIds.clear();
    this.events.emit("close", undefined);
    this.events.removeAllListeners();
  }

  private readonly handleStateChange = (): void => {
    this.events.emit("statechange", this.peer.connectionState);
    if (this.peer.connectionState === "failed") {
      this.emitError(new Error("WebRTC connection failed. Check ICE/STUN/TURN configuration."));
    }
  };

  private readonly handleDataChannel = (event: RTCDataChannelEvent): void => {
    this.attachDataChannel(event.channel);
  };

  private createDataChannels(): void {
    if (this.reliable || this.unreliable) return;
    this.reliable = this.peer.createDataChannel(RELIABLE_CHANNEL, { ordered: true });
    this.unreliable = this.peer.createDataChannel(UNRELIABLE_CHANNEL, {
      ordered: false,
      maxRetransmits: 0
    });
    this.attachDataChannel(this.reliable);
    this.attachDataChannel(this.unreliable);
  }

  private attachDataChannel(channel: RTCDataChannel): void {
    if (channel.label === RELIABLE_CHANNEL) this.reliable = channel;
    else if (channel.label === UNRELIABLE_CHANNEL) this.unreliable = channel;
    else {
      channel.close();
      this.emitError(new Error(`Rejected unknown data channel: ${channel.label}`));
      return;
    }

    channel.addEventListener("message", event => this.handleMessage(event, channel));
    channel.addEventListener("error", () => {
      this.emitError(new Error(`WebRTC data channel error: ${channel.label}`));
    });
  }

  private handleMessage(event: MessageEvent, channel: RTCDataChannel): void {
    if (typeof event.data !== "string") {
      this.emitError(new TypeError("GameLink accepts text-encoded protocol messages only."));
      return;
    }
    if (new TextEncoder().encode(event.data).byteLength > (this.options.maxMessageBytes ?? 64 * 1024)) {
      this.emitError(new RangeError("Received GameLink message exceeds the configured maximum size."));
      return;
    }

    try {
      const parsed: unknown = JSON.parse(event.data);
      if (!isMessageEnvelope(parsed)) throw new TypeError("Malformed GameLink message envelope.");
      if (parsed.gameId !== this.options.gameId || parsed.roomId !== this.options.roomId) {
        throw new Error("Received message belongs to a different game or room.");
      }
      if (parsed.delivery !== (channel.label === RELIABLE_CHANNEL ? "reliable" : "unreliable")) {
        throw new Error("Message delivery mode does not match its data channel.");
      }
      if (this.hasReceivedMessage(parsed.messageId)) return;
      this.events.emit("message", parsed);
    } catch (error) {
      this.emitError(error);
    }
  }

  private async waitForIceGathering(): Promise<void> {
    if (this.closed) throw new Error("PeerConnection has been closed.");
    if (this.peer.iceGatheringState === "complete") return;
    const timeoutMs = this.options.iceGatheringTimeoutMs ?? 15000;

    await new Promise<void>((resolve, reject) => {
      const cleanup = (): void => {
        clearTimeout(timeout);
        this.peer.removeEventListener("icegatheringstatechange", onChange);
        unsubscribeClose();
      };
      const onClose = (): void => {
        cleanup();
        reject(new Error("PeerConnection closed during ICE gathering."));
      };
      const onChange = (): void => {
        if (this.peer.iceGatheringState === "complete") {
          cleanup();
          resolve();
        }
      };
      const timeout = setTimeout(() => {
        cleanup();
        reject(new Error("Timed out while gathering ICE candidates."));
      }, timeoutMs);
      const unsubscribeClose = this.on("close", onClose);

      this.peer.addEventListener("icegatheringstatechange", onChange);
      onChange();
    });
  }

  private hasReceivedMessage(messageId: string): boolean {
    const now = Date.now();
    const ttl = this.options.messageIdTtlMs ?? 5 * 60 * 1000;

    // Entries are inserted in timestamp order, so expired IDs are always at the front.
    const oldest = this.receivedMessageIds.entries().next();
    let next = oldest;
    while (!next.done && now - next.value[1] > ttl) {
      this.receivedMessageIds.delete(next.value[0]);
      next = this.receivedMessageIds.entries().next();
    }

    if (this.receivedMessageIds.has(messageId)) return true;
    this.receivedMessageIds.set(messageId, now);

    const maximum = this.options.maxRememberedMessageIds ?? 4096;
    while (this.receivedMessageIds.size > maximum) {
      const firstId = this.receivedMessageIds.keys().next().value as string | undefined;
      if (firstId === undefined) break;
      this.receivedMessageIds.delete(firstId);
    }
    return false;
  }

  private assertSignalScope(gameId: string, roomId: string): void {
    if (gameId !== this.options.gameId || roomId !== this.options.roomId) {
      throw new Error("GameLink signal belongs to a different game or room.");
    }
  }

  private createMessageId(sequence: number): string {
    if (typeof globalThis.crypto?.randomUUID === "function") return globalThis.crypto.randomUUID();
    return `msg_${Date.now().toString(36)}_${sequence.toString(36)}`;
  }

  private assertOpen(): void {
    if (this.closed) throw new Error("PeerConnection has been closed.");
  }

  private emitError(error: unknown): void {
    this.events.emit("error", { error: toError(error) });
  }
}