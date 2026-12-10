import { EventEmitter } from "../core/EventEmitter";
import {
  GAME_LINK_PROTOCOL,
  GAME_LINK_PROTOCOL_VERSION,
  isAcknowledgementFrame,
  isMessageEnvelope,
  parseSignal,
  serializeSignal
} from "./protocol";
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
  /** Time to wait for an application ACK before retrying a reliable message. Defaults to 2000 ms. */
  ackTimeoutMs?: number;
  /** Maximum retransmissions after the initial send. Defaults to 3. */
  maxRetries?: number;
  /** Maximum number of reliable messages awaiting ACK. Defaults to 256. */
  maxPendingAcks?: number;
}

export interface PeerConnectionEvents {
  message: MessageEnvelope;
  statechange: RTCPeerConnectionState;
  /** Emitted once both reliable and unreliable data channels are open. */
  channelsready: undefined;
  messageacknowledged: { messageId: string };
  messagedeliveryfailed: { messageId: string; error: Error };
  error: { error: Error };
  close: undefined;
}

const RELIABLE_CHANNEL = "gamelink-reliable";
const UNRELIABLE_CHANNEL = "gamelink-unreliable";

interface PendingReliableMessage {
  encoded: string;
  channel: RTCDataChannel;
  retries: number;
  timeout: ReturnType<typeof setTimeout>;
}

function toError(value: unknown): Error {
  return value instanceof Error ? value : new Error(String(value));
}

/**
 * One WebRTC connection to one remote peer.
 *
 * Reliable application messages are acknowledged by the remote GameLink peer
 * and retransmitted a bounded number of times when an ACK is not received.
 * This is session-scoped delivery, not durable delivery across disconnects.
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
  private channelsReadyEmitted = false;
  private readonly receivedMessageIds = new Map<string, number>();
  private readonly pendingReliable = new Map<string, PendingReliableMessage>();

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
      messageIdTtlMs: options.messageIdTtlMs,
      ackTimeoutMs: options.ackTimeoutMs,
      maxPendingAcks: options.maxPendingAcks
    })) {
      if (value !== undefined && (!Number.isSafeInteger(value) || value <= 0)) {
        throw new RangeError(`${name} must be a positive safe integer.`);
      }
    }
    if (options.maxRetries !== undefined
      && (!Number.isSafeInteger(options.maxRetries) || options.maxRetries < 0)) {
      throw new RangeError("maxRetries must be a non-negative safe integer.");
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

  /** True when both GameLink data channels can send. */
  get isReady(): boolean {
    return this.reliable?.readyState === "open" && this.unreliable?.readyState === "open";
  }

  get pendingAcknowledgementCount(): number {
    return this.pendingReliable.size;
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
    if (delivery === "reliable" && this.pendingReliable.size >= (this.options.maxPendingAcks ?? 256)) {
      throw new Error("Too many reliable messages are awaiting acknowledgement.");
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

    if (delivery === "unreliable") {
      channel.send(encoded);
      return envelope.messageId;
    }

    const pending: PendingReliableMessage = {
      encoded,
      channel,
      retries: 0,
      timeout: undefined as unknown as ReturnType<typeof setTimeout>
    };
    this.pendingReliable.set(envelope.messageId, pending);
    try {
      channel.send(encoded);
      this.scheduleAcknowledgementTimeout(envelope.messageId, pending);
    } catch (error) {
      this.pendingReliable.delete(envelope.messageId);
      throw error;
    }
    return envelope.messageId;
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.failAllPending(new Error("PeerConnection closed before message acknowledgement."));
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
    if (this.peer.connectionState === "failed" || this.peer.connectionState === "closed") {
      this.failAllPending(new Error(`WebRTC connection became ${this.peer.connectionState} before acknowledgement.`));
    }
    if (this.peer.connectionState === "failed") {
      this.emitError(new Error("WebRTC connection failed. Check ICE/STUN/TURN configuration."));
    }
  };

  private readonly handleDataChannel = (event: RTCDataChannelEvent): void => {
    this.attachDataChannel(event.channel);
  };

  private readonly handleChannelOpen = (): void => {
    this.notifyChannelsReady();
  };

  private notifyChannelsReady(): void {
    if (this.channelsReadyEmitted || !this.isReady) return;
    this.channelsReadyEmitted = true;
    this.events.emit("channelsready", undefined);
  }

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
    channel.addEventListener("open", this.handleChannelOpen);
    this.notifyChannelsReady();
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
      if (isAcknowledgementFrame(parsed)) {
        if (channel.label !== RELIABLE_CHANNEL) {
          throw new Error("Acknowledgements must arrive on the reliable data channel.");
        }
        this.handleAcknowledgement(parsed);
        return;
      }
      if (!isMessageEnvelope(parsed)) throw new TypeError("Malformed GameLink message envelope.");
      if (parsed.gameId !== this.options.gameId || parsed.roomId !== this.options.roomId) {
        throw new Error("Received message belongs to a different game or room.");
      }
      if (parsed.delivery !== (channel.label === RELIABLE_CHANNEL ? "reliable" : "unreliable")) {
        throw new Error("Message delivery mode does not match its data channel.");
      }

      if (parsed.delivery === "reliable") this.sendAcknowledgement(parsed);
      if (this.hasReceivedMessage(parsed.messageId)) return;
      this.events.emit("message", parsed);
    } catch (error) {
      this.emitError(error);
    }
  }

  private sendAcknowledgement(message: MessageEnvelope): void {
    const channel = this.reliable;
    if (!channel || channel.readyState !== "open") return;
    const frame = JSON.stringify({
      protocol: GAME_LINK_PROTOCOL,
      protocolVersion: GAME_LINK_PROTOCOL_VERSION,
      control: "ack",
      gameId: this.options.gameId,
      roomId: this.options.roomId,
      messageId: message.messageId,
      senderId: this.options.playerId,
      recipientId: message.senderId
    });
    if (channel.bufferedAmount > (this.options.maxBufferedAmount ?? 1024 * 1024)) {
      throw new Error("Cannot acknowledge message while the reliable channel is backpressured.");
    }
    channel.send(frame);
  }

  private handleAcknowledgement(ack: {
    gameId: string;
    roomId: string;
    messageId: string;
    recipientId: string;
  }): void {
    if (ack.gameId !== this.options.gameId || ack.roomId !== this.options.roomId) {
      throw new Error("Received acknowledgement belongs to a different game or room.");
    }
    if (ack.recipientId !== this.options.playerId) return;

    const pending = this.pendingReliable.get(ack.messageId);
    if (!pending) return;
    clearTimeout(pending.timeout);
    this.pendingReliable.delete(ack.messageId);
    this.events.emit("messageacknowledged", { messageId: ack.messageId });
  }

  private scheduleAcknowledgementTimeout(messageId: string, pending: PendingReliableMessage): void {
    pending.timeout = setTimeout(() => {
      if (this.pendingReliable.get(messageId) !== pending) return;
      if (this.closed || pending.channel.readyState !== "open") {
        this.failPending(messageId, new Error("Reliable message could not be acknowledged because the connection closed."));
        return;
      }
      if (pending.retries >= (this.options.maxRetries ?? 3)) {
        this.failPending(messageId, new Error("Reliable message was not acknowledged after the retry limit."));
        return;
      }
      if (pending.channel.bufferedAmount > (this.options.maxBufferedAmount ?? 1024 * 1024)) {
        this.scheduleAcknowledgementTimeout(messageId, pending);
        return;
      }

      try {
        pending.channel.send(pending.encoded);
        pending.retries += 1;
        this.scheduleAcknowledgementTimeout(messageId, pending);
      } catch (error) {
        this.failPending(messageId, toError(error));
      }
    }, this.options.ackTimeoutMs ?? 2000);
  }

  private failPending(messageId: string, error: Error): void {
    const pending = this.pendingReliable.get(messageId);
    if (!pending) return;
    clearTimeout(pending.timeout);
    this.pendingReliable.delete(messageId);
    this.events.emit("messagedeliveryfailed", { messageId, error });
  }

  private failAllPending(error: Error): void {
    for (const messageId of [...this.pendingReliable.keys()]) {
      this.failPending(messageId, error);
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
