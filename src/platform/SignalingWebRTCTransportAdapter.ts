import { PeerConnection } from "../network/PeerConnection";
import type { PeerConnectionOptions } from "../network/PeerConnection";
import { SignalingClient } from "../network/SignalingClient";
import type {
  PlatformTransportAdapter,
  PlatformTransportConnection,
  PlatformTransportOptions
} from "../core/PlatformAdapter";
import { createWebRTCTransportAdapter } from "./WebRTCTransportAdapter";

export interface SignalingWebRTCTransportAdapterOptions {
  /** Maximum time to wait for the remote offer/answer. Defaults to 15 seconds. */
  negotiationTimeoutMs?: number;
  /** Maximum time to wait for both WebRTC data channels. Defaults to 15 seconds. */
  readyTimeoutMs?: number;
  /** Override for deterministic tests or a custom PeerConnection implementation. */
  createPeer?: (options: PeerConnectionOptions) => PeerConnection;
}

export interface SignalingWebRTCTransportAdapter extends PlatformTransportAdapter {
  /** Releases peer connections and event listeners. Does not close the SignalingClient. */
  close(): void;
}

type NegotiationSignal = {
  type: "offer" | "answer";
  fromPlayerId: string;
  signal: string;
};
type BufferedNegotiationSignal = NegotiationSignal & { receivedAt: number };

const MAX_BUFFERED_SIGNALS = 64;
const BUFFERED_SIGNAL_TTL_MS = 30_000;

/**
 * Connects the optional authenticated SignalingClient to the WebRTC transport
 * bridge. The lexicographically smaller player ID initiates each peer offer,
 * preventing both clients from creating competing offers for the same pair.
 *
 * The SignalingClient must use non-trickle ICE-compatible PeerConnection signals.
 * Player authentication and gameplay authority remain application-owned.
 */
export function createSignalingWebRTCTransportAdapter(
  signaling: SignalingClient,
  options: SignalingWebRTCTransportAdapterOptions = {}
): SignalingWebRTCTransportAdapter {
  if (!signaling || typeof signaling.connect !== "function") {
    throw new TypeError("An authenticated SignalingClient is required.");
  }
  const negotiationTimeoutMs = options.negotiationTimeoutMs ?? 15_000;
  if (!Number.isSafeInteger(negotiationTimeoutMs) || negotiationTimeoutMs <= 0) {
    throw new RangeError("negotiationTimeoutMs must be a positive safe integer.");
  }
  const createPeer = options.createPeer ?? (peerOptions => new PeerConnection(peerOptions));
  const knownPeers = new Set<string>();
  const peers = new Map<string, PeerConnection>();
  const buffered = new Map<string, BufferedNegotiationSignal>();
  const waiters = new Map<string, { resolve: (signal: NegotiationSignal) => void; reject: (error: Error) => void; timer: ReturnType<typeof setTimeout> }>();
  let joined: Awaited<ReturnType<SignalingClient["connect"]>> | undefined;
  let closed = false;

  const keyOf = (type: "offer" | "answer", playerId: string): string => type + ":" + playerId;
  const receive = (signal: NegotiationSignal): void => {
    const key = keyOf(signal.type, signal.fromPlayerId);
    const waiter = waiters.get(key);
    if (waiter) {
      waiters.delete(key);
      clearTimeout(waiter.timer);
      waiter.resolve(signal);
      return;
    }
    if (!buffered.has(key) && buffered.size >= MAX_BUFFERED_SIGNALS) {
      const oldest = buffered.keys().next().value as string | undefined;
      if (oldest) buffered.delete(oldest);
    }
    buffered.set(key, { ...signal, receivedAt: Date.now() });
  };

  const subscriptions = [
    signaling.on("peer-joined", ({ playerId }) => knownPeers.add(playerId)),
    signaling.on("peer-left", ({ playerId }) => {
      knownPeers.delete(playerId);
      peers.get(playerId)?.close();
      peers.delete(playerId);
      buffered.delete(keyOf("offer", playerId));
      buffered.delete(keyOf("answer", playerId));
      for (const type of ["offer", "answer"] as const) {
        const key = keyOf(type, playerId);
        const waiter = waiters.get(key);
        if (waiter) {
          waiters.delete(key);
          clearTimeout(waiter.timer);
          waiter.reject(new Error(`Peer "${playerId}" left during signaling negotiation.`));
        }
      }
    }),
    signaling.on("offer", event => receive({ type: "offer", ...event })),
    signaling.on("answer", event => receive({ type: "answer", ...event }))
  ];

  const waitForSignal = (type: "offer" | "answer", playerId: string): Promise<NegotiationSignal> => {
    const key = keyOf(type, playerId);
    const queued = buffered.get(key);
    if (queued) {
      buffered.delete(key);
      if (Date.now() - queued.receivedAt <= BUFFERED_SIGNAL_TTL_MS) return Promise.resolve(queued);
    }
    if (waiters.has(key)) return Promise.reject(new Error("A negotiation for this peer is already waiting."));
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        waiters.delete(key);
        reject(new Error(`Timed out waiting for remote ${type} from "${playerId}".`));
      }, negotiationTimeoutMs);
      waiters.set(key, { resolve, reject, timer });
    });
  };

  const bridge = createWebRTCTransportAdapter(async (transportOptions: PlatformTransportOptions) => {
    if (closed) throw new Error("Signaling transport adapter has been closed.");
    joined ??= await signaling.connect();
    if (closed) throw new Error("Signaling transport adapter has been closed.");
    if (!signaling.isJoined) throw new Error("The SignalingClient is not connected to a room.");
    const localPlayerId = joined.playerId;
    const remotePlayerId = transportOptions.peerId;
    if (!remotePlayerId.trim() || remotePlayerId === localPlayerId) {
      throw new TypeError("peerId must identify another player.");
    }
    for (const peerId of joined.peers) knownPeers.add(peerId);
    if (!knownPeers.has(remotePlayerId)) {
      throw new Error(`Player "${remotePlayerId}" is not a member of the signaling room.`);
    }
    if (peers.has(remotePlayerId)) {
      throw new Error(`A WebRTC connection to "${remotePlayerId}" already exists.`);
    }

    const peer = createPeer({
      gameId: joined.gameId,
      roomId: joined.roomId,
      playerId: localPlayerId,
      iceServers: joined.iceServers
    });
    peers.set(remotePlayerId, peer);
    peer.on("close", () => {
      if (peers.get(remotePlayerId) === peer) peers.delete(remotePlayerId);
    });

    try {
      if (localPlayerId < remotePlayerId) {
        const offer = await peer.createOffer();
        signaling.sendOffer(remotePlayerId, offer);
        const answer = await waitForSignal("answer", remotePlayerId);
        await peer.acceptAnswer(answer.signal);
      } else {
        const offer = await waitForSignal("offer", remotePlayerId);
        const answer = await peer.acceptOffer(offer.signal);
        signaling.sendAnswer(remotePlayerId, answer);
      }
      return peer;
    } catch (error) {
      if (peers.get(remotePlayerId) === peer) peers.delete(remotePlayerId);
      peer.close();
      throw error;
    }
  }, options.readyTimeoutMs === undefined ? {} : { readyTimeoutMs: options.readyTimeoutMs });

  return {
    connect: async (transportOptions): Promise<PlatformTransportConnection> => {
      if (closed) throw new Error("Signaling transport adapter has been closed.");
      const result = await signaling.connect();
      if (closed) throw new Error("Signaling transport adapter has been closed.");
      if (!signaling.isJoined) throw new Error("The SignalingClient is not connected to a room.");
      joined ??= result;
      for (const peerId of result.peers) knownPeers.add(peerId);
      return bridge.connect(transportOptions);
    },
    close: () => {
      if (closed) return;
      closed = true;
      for (const unsubscribe of subscriptions) unsubscribe();
      for (const peer of peers.values()) peer.close();
      peers.clear();
      buffered.clear();
      for (const waiter of waiters.values()) {
        clearTimeout(waiter.timer);
        waiter.reject(new Error("Signaling transport adapter has been closed."));
      }
      waiters.clear();
    }
  };
}
