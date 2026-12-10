import { afterEach, describe, expect, it, vi } from "vitest";
import { PeerConnection } from "../src/network/PeerConnection";
import { parseSignal } from "../src/network/protocol";

class FakeDataChannel extends EventTarget {
  readyState = "open";
  bufferedAmount = 0;
  sent: string[] = [];

  constructor(readonly label: string) { super(); }

  send(data: string): void { this.sent.push(data); }
  close(): void {
    this.readyState = "closed";
    this.dispatchEvent(new Event("close"));
  }
}

class FakeRTCPeerConnection extends EventTarget {
  static instances: FakeRTCPeerConnection[] = [];
  connectionState: RTCPeerConnectionState = "new";
  signalingState: RTCSignalingState = "stable";
  iceGatheringState: RTCIceGatheringState = "complete";
  localDescription: RTCSessionDescriptionInit | null = null;
  channels: FakeDataChannel[] = [];
  gatherOnSetLocal = true;

  constructor(_configuration?: RTCConfiguration) {
    super();
    FakeRTCPeerConnection.instances.push(this);
  }

  createDataChannel(label: string): RTCDataChannel {
    const channel = new FakeDataChannel(label);
    this.channels.push(channel);
    return channel as unknown as RTCDataChannel;
  }

  async createOffer(): Promise<RTCSessionDescriptionInit> {
    return { type: "offer", sdp: "fake-offer-sdp" };
  }

  async createAnswer(): Promise<RTCSessionDescriptionInit> {
    return { type: "answer", sdp: "fake-answer-sdp" };
  }

  async setLocalDescription(description: RTCSessionDescriptionInit): Promise<void> {
    this.localDescription = description;
    this.signalingState = description.type === "offer" ? "have-local-offer" : "stable";
    if (this.gatherOnSetLocal) {
      this.iceGatheringState = "complete";
      this.dispatchEvent(new Event("icegatheringstatechange"));
    } else {
      this.iceGatheringState = "gathering";
    }
  }

  async setRemoteDescription(description: RTCSessionDescriptionInit): Promise<void> {
    this.signalingState = description.type === "offer" ? "have-remote-offer" : "stable";
  }

  close(): void {
    this.connectionState = "closed";
    this.signalingState = "closed";
    this.dispatchEvent(new Event("connectionstatechange"));
  }

  emitDataChannel(channel: FakeDataChannel): void {
    const event = new Event("datachannel");
    Object.defineProperty(event, "channel", { value: channel });
    this.dispatchEvent(event);
  }
}

describe("PeerConnection", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.useRealTimers();
    FakeRTCPeerConnection.instances = [];
  });

  function setup(): void {
    vi.stubGlobal("RTCPeerConnection", FakeRTCPeerConnection);
  }

  it("creates a scoped offer and opens the two expected channels", async () => {
    setup();
    const peer = new PeerConnection({ gameId: "game", roomId: "room", playerId: "host" });
    const nativePeer = FakeRTCPeerConnection.instances.at(-1)!;

    const offer = parseSignal(await peer.createOffer());
    expect(offer).toMatchObject({ type: "offer", gameId: "game", roomId: "room" });
    expect(nativePeer.channels.map(channel => channel.label)).toEqual([
      "gamelink-reliable",
      "gamelink-unreliable"
    ]);
    peer.close();
  });


  it("announces readiness once both data channels are open", async () => {
    setup();
    const peer = new PeerConnection({ gameId: "game", roomId: "room", playerId: "host" });
    const ready = vi.fn();
    peer.on("channelsready", ready);

    await peer.createOffer();

    expect(peer.isReady).toBe(true);
    expect(ready).toHaveBeenCalledTimes(1);
    peer.close();
  });

  it("sends a versioned message over the selected channel", async () => {
    setup();
    const peer = new PeerConnection({ gameId: "game", roomId: "room", playerId: "host" });
    const nativePeer = FakeRTCPeerConnection.instances.at(-1)!;
    await peer.createOffer();

    const id = peer.send("chat", { text: "hello" });
    const sent = JSON.parse(nativePeer.channels[0].sent[0]) as Record<string, unknown>;
    expect(sent).toMatchObject({
      protocol: "gamelink",
      gameId: "game",
      roomId: "room",
      senderId: "host",
      type: "chat",
      delivery: "reliable",
      payload: { text: "hello" }
    });
    expect(sent.messageId).toBe(id);
    expect(sent.sequence).toBe(1);

    peer.send("position", { x: 1 }, "unreliable");
    expect(nativePeer.channels[1].sent).toHaveLength(1);
    peer.close();
  });

  it("rejects a signal for another room and enforces outgoing signal limits", async () => {
    setup();
    const peer = new PeerConnection({ gameId: "game", roomId: "room", playerId: "guest" });
    await expect(peer.acceptOffer(JSON.stringify({
      protocol: "gamelink",
      version: 1,
      gameId: "game",
      roomId: "other",
      type: "offer",
      sdp: "sdp"
    }))).rejects.toThrow("different game or room");
    peer.close();

    const limitedPeer = new PeerConnection({
      gameId: "game",
      roomId: "room",
      playerId: "guest",
      maxSignalBytes: 32
    });
    await expect(limitedPeer.createOffer()).rejects.toThrow("maximum size");
    limitedPeer.close();
  });

  it("acknowledges reliable messages and still filters duplicate delivery", async () => {
    setup();
    const peer = new PeerConnection({ gameId: "game", roomId: "room", playerId: "host" });
    const nativePeer = FakeRTCPeerConnection.instances.at(-1)!;
    const channel = new FakeDataChannel("gamelink-reliable");
    nativePeer.emitDataChannel(channel);
    const received = vi.fn();
    peer.on("message", received);

    const message = {
      protocol: "gamelink",
      protocolVersion: 1,
      gameId: "game",
      roomId: "room",
      messageId: "same-message",
      senderId: "guest",
      sequence: 1,
      sentAt: Date.now(),
      type: "chat",
      delivery: "reliable",
      payload: { text: "hello" }
    };
    const encoded = JSON.stringify(message);
    channel.dispatchEvent(new MessageEvent("message", { data: encoded }));
    channel.dispatchEvent(new MessageEvent("message", { data: encoded }));

    expect(received).toHaveBeenCalledTimes(1);
    expect(channel.sent).toHaveLength(2);
    expect(JSON.parse(channel.sent[0])).toMatchObject({
      control: "ack",
      messageId: "same-message",
      senderId: "host",
      recipientId: "guest"
    });
    peer.close();
  });

  it("clears pending reliable delivery when its acknowledgement arrives", async () => {
    setup();
    const peer = new PeerConnection({ gameId: "game", roomId: "room", playerId: "host" });
    const nativePeer = FakeRTCPeerConnection.instances.at(-1)!;
    await peer.createOffer();
    const acknowledged = vi.fn();
    peer.on("messageacknowledged", acknowledged);

    const messageId = peer.send("chat", { text: "hello" });
    expect(peer.pendingAcknowledgementCount).toBe(1);
    nativePeer.channels[0].dispatchEvent(new MessageEvent("message", {
      data: JSON.stringify({
        protocol: "gamelink",
        protocolVersion: 1,
        control: "ack",
        gameId: "game",
        roomId: "room",
        messageId,
        senderId: "guest",
        recipientId: "host"
      })
    }));

    expect(peer.pendingAcknowledgementCount).toBe(0);
    expect(acknowledged).toHaveBeenCalledWith({ messageId });
    peer.close();
  });

  it("retries reliable messages a bounded number of times then reports failure", async () => {
    setup();
    vi.useFakeTimers();
    const peer = new PeerConnection({
      gameId: "game",
      roomId: "room",
      playerId: "host",
      ackTimeoutMs: 50,
      maxRetries: 2
    });
    const nativePeer = FakeRTCPeerConnection.instances.at(-1)!;
    await peer.createOffer();
    const failed = vi.fn();
    peer.on("messagedeliveryfailed", failed);

    const messageId = peer.send("chat", { text: "retry me" });
    const channel = nativePeer.channels[0];
    expect(channel.sent).toHaveLength(1);

    await vi.advanceTimersByTimeAsync(50);
    expect(channel.sent).toHaveLength(2);
    await vi.advanceTimersByTimeAsync(50);
    expect(channel.sent).toHaveLength(3);
    await vi.advanceTimersByTimeAsync(50);

    expect(channel.sent).toHaveLength(3);
    expect(peer.pendingAcknowledgementCount).toBe(0);
    expect(failed).toHaveBeenCalledWith(expect.objectContaining({
      messageId,
      error: expect.objectContaining({ message: expect.stringContaining("retry limit") })
    }));
    peer.close();
  });

  it("rejects undefined payloads before sending", async () => {
    setup();
    const peer = new PeerConnection({ gameId: "game", roomId: "room", playerId: "host" });
    await peer.createOffer();
    expect(() => peer.send("missing-payload", undefined)).toThrow("must not be undefined");
    peer.close();
  });

  it("rejects sending before the channel is open and after close", () => {
    setup();
    const peer = new PeerConnection({ gameId: "game", roomId: "room", playerId: "host" });
    expect(() => peer.send("chat", {})).toThrow("not open");
    peer.close();
    expect(() => peer.send("chat", {})).toThrow("closed");
  });

  it("cancels ICE gathering promptly when the peer is closed", async () => {
    setup();
    const peer = new PeerConnection({
      gameId: "game",
      roomId: "room",
      playerId: "host",
      iceGatheringTimeoutMs: 10000
    });
    const nativePeer = FakeRTCPeerConnection.instances.at(-1)!;
    nativePeer.gatherOnSetLocal = false;
    const pending = peer.createOffer();
    await new Promise(resolve => setTimeout(resolve, 0));
    peer.close();
    await expect(pending).rejects.toThrow("closed during ICE gathering");
  });
});
