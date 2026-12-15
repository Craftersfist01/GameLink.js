import type {
  PlatformDeliveryMode,
  PlatformTransportAdapter,
  PlatformTransportConnection,
  PlatformTransportMessage,
  PlatformTransportOptions
} from "../core/PlatformAdapter";
import type { PeerConnection } from "../network/PeerConnection";
import type { MessageEnvelope } from "../network/protocol";

const TRANSPORT_FRAME_TYPE = "gamelink:platform-transport:v1";

type WebRTCPeer = Pick<PeerConnection, "isReady" | "connectionState" | "send" | "on" | "close">;

export interface WebRTCTransportAdapterOptions {
  /** Maximum time to wait for both reliable and unreliable channels to open. Defaults to 15 seconds. */
  readyTimeoutMs?: number;
}

/**
 * The application owns peer creation and signaling. The connector must return a
 * PeerConnection after offer/answer signaling has been applied; this adapter waits
 * for its data channels and exposes it through the platform transport contract.
 */
export type WebRTCTransportConnector = (
  options: PlatformTransportOptions
) => Promise<PeerConnection> | PeerConnection;

function encodeBase64(bytes: Uint8Array): string {
  if (typeof globalThis.btoa !== "function") {
    throw new Error("Base64 encoding is unavailable in this runtime.");
  }
  let binary = "";
  for (let offset = 0; offset < bytes.length; offset += 0x8000) {
    binary += String.fromCharCode(...bytes.subarray(offset, Math.min(offset + 0x8000, bytes.length)));
  }
  return globalThis.btoa(binary);
}

function decodeBase64(value: unknown): Uint8Array | undefined {
  if (typeof value !== "string" || typeof globalThis.atob !== "function") return undefined;
  try {
    const binary = globalThis.atob(value);
    const bytes = new Uint8Array(binary.length);
    for (let index = 0; index < binary.length; index += 1) bytes[index] = binary.charCodeAt(index);
    return bytes;
  } catch {
    return undefined;
  }
}

function toTransportState(peer: WebRTCPeer, closed: boolean): PlatformTransportConnection["state"] {
  if (closed || peer.connectionState === "closed") return "closed";
  if (peer.connectionState === "failed") return "failed";
  if (peer.connectionState === "connected" && peer.isReady) return "open";
  return "connecting";
}

class WebRTCTransportConnection implements PlatformTransportConnection {
  private readonly messageListeners = new Set<(message: PlatformTransportMessage) => void>();
  private readonly stateListeners = new Set<(state: PlatformTransportConnection["state"]) => void>();
  private readonly unsubscribe: Array<() => void> = [];
  private closed = false;
  private currentState: PlatformTransportConnection["state"];

  constructor(private readonly peer: WebRTCPeer) {
    this.currentState = toTransportState(peer, false);
    this.unsubscribe.push(
      peer.on("message", this.handleMessage),
      peer.on("statechange", this.handlePeerState),
      peer.on("channelsready", this.handlePeerState),
      peer.on("close", this.handlePeerClose)
    );
  }

  get state(): PlatformTransportConnection["state"] {
    return toTransportState(this.peer, this.closed);
  }

  send(data: Uint8Array, delivery: PlatformDeliveryMode = "reliable"): void {
    if (this.state !== "open") throw new Error("WebRTC transport connection is not open.");
    if (!(data instanceof Uint8Array)) throw new TypeError("Transport data must be a Uint8Array.");
    this.peer.send(TRANSPORT_FRAME_TYPE, { base64: encodeBase64(data) }, delivery);
  }

  onMessage(listener: (message: PlatformTransportMessage) => void): () => void {
    this.messageListeners.add(listener);
    return () => this.messageListeners.delete(listener);
  }

  onStateChange(listener: (state: PlatformTransportConnection["state"]) => void): () => void {
    this.stateListeners.add(listener);
    listener(this.state);
    return () => this.stateListeners.delete(listener);
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    for (const unsubscribe of this.unsubscribe.splice(0)) unsubscribe();
    this.peer.close();
    this.notifyState();
    this.messageListeners.clear();
    this.stateListeners.clear();
  }

  private readonly handleMessage = (envelope: MessageEnvelope): void => {
    if (envelope.type !== TRANSPORT_FRAME_TYPE || !envelope.payload || typeof envelope.payload !== "object") return;
    const data = decodeBase64((envelope.payload as { base64?: unknown }).base64);
    if (!data) return;
    const message: PlatformTransportMessage = {
      data,
      delivery: envelope.delivery,
      senderId: envelope.senderId
    };
    for (const listener of this.messageListeners) listener(message);
  };

  private readonly handlePeerState = (): void => {
    this.notifyState();
  };

  private readonly handlePeerClose = (): void => {
    this.closed = true;
    for (const unsubscribe of this.unsubscribe.splice(0)) unsubscribe();
    this.notifyState();
    this.messageListeners.clear();
    this.stateListeners.clear();
  };

  private notifyState(): void {
    const next = this.state;
    if (next === this.currentState) return;
    this.currentState = next;
    for (const listener of this.stateListeners) listener(next);
  }
}

/**
 * Bridges an application-negotiated WebRTC PeerConnection into the platform
 * transport API. No signaling server or background service is created.
 */
export function createWebRTCTransportAdapter(
  connectPeer: WebRTCTransportConnector,
  options: WebRTCTransportAdapterOptions = {}
): PlatformTransportAdapter {
  if (typeof connectPeer !== "function") throw new TypeError("A WebRTC peer connector callback is required.");
  const timeoutMs = options.readyTimeoutMs ?? 15_000;
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs <= 0) {
    throw new RangeError("readyTimeoutMs must be a positive safe integer.");
  }

  return {
    async connect(connectOptions): Promise<PlatformTransportConnection> {
      if (!connectOptions.peerId.trim()) throw new TypeError("peerId must not be empty.");
      const peer = await connectPeer(connectOptions) as WebRTCPeer;
      if (peer.isReady) return new WebRTCTransportConnection(peer);

      await new Promise<void>((resolve, reject) => {
        let settled = false;
        const cleanup = (): void => {
          clearTimeout(timeout);
          unsubscribeReady();
          unsubscribeState();
          unsubscribeClose();
        };
        const finish = (error?: Error): void => {
          if (settled) return;
          settled = true;
          cleanup();
          if (error) reject(error);
          else resolve();
        };
        const unsubscribeReady = peer.on("channelsready", () => finish());
        const unsubscribeState = peer.on("statechange", state => {
          if (state === "failed" || state === "closed") {
            finish(new Error(`WebRTC peer became ${state} before its data channels opened.`));
          }
        });
        const unsubscribeClose = peer.on("close", () => {
          finish(new Error("WebRTC peer closed before its data channels opened."));
        });
        const timeout = setTimeout(() => {
          finish(new Error("Timed out waiting for WebRTC data channels to open."));
        }, timeoutMs);
        if (peer.isReady) finish();
        else if (peer.connectionState === "failed" || peer.connectionState === "closed") {
          finish(new Error(`WebRTC peer became ${peer.connectionState} before its data channels opened.`));
        }
      });

      return new WebRTCTransportConnection(peer);
    }
  };
}
