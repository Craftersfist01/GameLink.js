import QRCode from "qrcode";
import { Html5Qrcode } from "html5-qrcode";
import { PeerConnection, Room, parseSignal } from "../../src/index";
import type { MessageEnvelope } from "../../src/index";
import "./style.css";

const GAME_ID = "gamelink-qr-demo";
const QR_SAFE_LIMIT = 2600;

type PairingEnvelope =
  | {
      kind: "gamelink-pairing";
      version: 1;
      role: "offer";
      fromPlayerId: string;
      signal: string;
    }
  | {
      kind: "gamelink-pairing";
      version: 1;
      role: "answer";
      fromPlayerId: string;
      toPlayerId: string;
      signal: string;
    };

let hostPeer: PeerConnection | null = null;
let hostRoom: Room | null = null;
let hostRoomId = "";
let hostPlayerId = "";
let guestPlayerId = "";
let guestPeer: PeerConnection | null = null;
let activeScanner: Html5Qrcode | null = null;

function element<T extends HTMLElement>(id: string): T {
  const found = document.getElementById(id);
  if (!found) throw new Error(`Missing demo element: ${id}`);
  return found as T;
}

function status(id: string, message: string, state: "idle" | "working" | "connected" | "error" = "idle"): void {
  const target = element<HTMLParagraphElement>(id);
  target.textContent = message;
  target.dataset.state = state;
}

function log(id: string, message: string): void {
  const target = element<HTMLDivElement>(id);
  const line = document.createElement("p");
  line.textContent = message;
  target.append(line);
  target.scrollTop = target.scrollHeight;
}

function makeId(prefix: string): string {
  const random = globalThis.crypto?.randomUUID?.().slice(0, 8)
    ?? Math.random().toString(36).slice(2, 10);
  return `${prefix}-${random}`;
}

function playerIdFrom(id: string): string {
  const value = element<HTMLInputElement>(id).value.trim().replace(/[^a-zA-Z0-9_-]/g, "").slice(0, 32);
  if (!value) throw new TypeError("Die Spieler-ID darf nicht leer sein.");
  return value;
}

function parsePairing(text: string): PairingEnvelope {
  if (new TextEncoder().encode(text).byteLength > 160 * 1024) {
    throw new RangeError("Die Kopplungsdaten überschreiten die erlaubte Größe.");
  }
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    throw new TypeError("Der QR-Inhalt ist kein gültiges JSON.");
  }
  if (typeof value !== "object" || value === null) {
    throw new TypeError("Ungültige GameLink-Kopplungsdaten.");
  }
  const item = value as Record<string, unknown>;
  if (
    item.kind !== "gamelink-pairing"
    || item.version !== 1
    || (item.role !== "offer" && item.role !== "answer")
    || typeof item.fromPlayerId !== "string"
    || !/^[a-zA-Z0-9_-]{1,32}$/.test(item.fromPlayerId)
    || typeof item.signal !== "string"
  ) {
    throw new TypeError("Ungültiges oder nicht unterstütztes GameLink-Kopplungsformat.");
  }
  if (item.role === "answer") {
    if (typeof item.toPlayerId !== "string" || !item.toPlayerId.trim()) {
      throw new TypeError("Die Antwort enthält keine Ziel-Spieler-ID.");
    }
    return item as unknown as PairingEnvelope;
  }
  return item as PairingEnvelope;
}

async function stopScanner(): Promise<void> {
  const scanner = activeScanner;
  activeScanner = null;
  if (!scanner) return;
  try {
    await scanner.stop();
  } catch {
    // The scanner may already have stopped after a successful decode.
  }
  try {
    await scanner.clear();
  } catch {
    // Clearing an already released camera view is harmless.
  }
}

async function startScanner(
  containerId: string,
  statusId: string,
  onDecoded: (value: string) => void
): Promise<void> {
  await stopScanner();
  const container = element<HTMLDivElement>(containerId);
  container.hidden = false;
  const scanner = new Html5Qrcode(containerId);
  activeScanner = scanner;
  let handled = false;

  try {
    await scanner.start(
      { facingMode: "environment" },
      { fps: 10, qrbox: { width: 240, height: 240 }, aspectRatio: 1 },
      decoded => {
        if (handled) return;
        handled = true;
        container.hidden = true;
        void stopScanner();
        onDecoded(decoded);
      },
      () => undefined
    );
    status(statusId, "Kamera aktiv – QR-Code in den Rahmen halten.", "working");
  } catch (error) {
    activeScanner = null;
    container.hidden = true;
    try {
      await scanner.clear();
    } catch {
      // Ignore cleanup errors after camera permission failures.
    }
    status(statusId, `Kamera konnte nicht gestartet werden: ${error instanceof Error ? error.message : String(error)}. Nutze alternativ das Textfeld.`, "error");
  }
}

async function renderQr(canvasId: string, hintId: string, payload: string): Promise<void> {
  const canvas = element<HTMLCanvasElement>(canvasId);
  const hint = element<HTMLParagraphElement>(hintId);
  const bytes = new TextEncoder().encode(payload).byteLength;
  if (bytes > QR_SAFE_LIMIT) {
    canvas.hidden = true;
    hint.textContent = `Der Inhalt ist mit ${bytes} Bytes zu groß für einen zuverlässigen QR-Code. Verwende die Text-Alternative.`;
    return;
  }
  try {
    await QRCode.toCanvas(canvas, payload, {
      errorCorrectionLevel: "L",
      margin: 2,
      width: 320,
      color: { dark: "#111827", light: "#ffffff" }
    });
    canvas.hidden = false;
    hint.textContent = "QR-Code bereit. Bei Problemen den Text darunter kopieren.";
  } catch (error) {
    canvas.hidden = true;
    hint.textContent = `QR-Code konnte nicht erstellt werden: ${error instanceof Error ? error.message : String(error)}. Verwende die Text-Alternative.`;
  }
}

async function copyFrom(id: string, statusId: string): Promise<void> {
  const value = element<HTMLTextAreaElement>(id).value;
  if (!value) return;
  try {
    await navigator.clipboard.writeText(value);
    status(statusId, "In Zwischenablage kopiert.", "connected");
  } catch {
    const field = element<HTMLTextAreaElement>(id);
    field.focus();
    field.select();
    status(statusId, "Automatisches Kopieren nicht erlaubt. Text ist markiert und kann manuell kopiert werden.", "working");
  }
}

function listenToHost(peer: PeerConnection): void {
  peer.on("statechange", state => {
    const connected = state === "connected";
    status("host-status", `Verbindung: ${state}`, connected ? "connected" : state === "failed" ? "error" : "working");
    element<HTMLButtonElement>("host-send").disabled = !connected || !hostRoom;
  });
  peer.on("error", ({ error }) => status("host-status", error.message, "error"));
}

function listenToGuest(peer: PeerConnection): void {
  peer.on("statechange", state => {
    const connected = state === "connected";
    status("guest-status", `Verbindung: ${state}`, connected ? "connected" : state === "failed" ? "error" : "working");
    element<HTMLButtonElement>("guest-send").disabled = !connected;
  });
  peer.on("message", message => showMessage("guest-log", message, "Gerät A"));
  peer.on("error", ({ error }) => status("guest-status", error.message, "error"));
}

function showMessage(targetId: string, message: MessageEnvelope, senderLabel: string): void {
  const payload = message.payload as { text?: unknown };
  const text = typeof payload?.text === "string" ? payload.text : JSON.stringify(message.payload);
  log(targetId, `${senderLabel}: ${text}`);
}

async function createHostOffer(): Promise<void> {
  try {
    await stopScanner();
    hostRoom?.close();
    hostRoom = null;
    hostPeer?.close();
    hostPeer = null;
    element<HTMLButtonElement>("host-send").disabled = true;
    element<HTMLButtonElement>("scan-answer").disabled = true;
    element<HTMLButtonElement>("accept-answer").disabled = true;
    element<HTMLTextAreaElement>("answer-input").value = "";
    element<HTMLTextAreaElement>("offer-text").value = "";
    element<HTMLCanvasElement>("offer-qr").hidden = true;

    hostPlayerId = playerIdFrom("host-id");
    hostRoomId = makeId("room");
    hostPeer = new PeerConnection({
      gameId: GAME_ID,
      roomId: hostRoomId,
      playerId: hostPlayerId,
      iceServers: [{ urls: "stun:stun.l.google.com:19302" }]
    });
    listenToHost(hostPeer);
    status("host-status", "Erstelle WebRTC-Angebot und sammle ICE-Kandidaten …", "working");

    const signal = await hostPeer.createOffer();
    const pairing: PairingEnvelope = {
      kind: "gamelink-pairing",
      version: 1,
      role: "offer",
      fromPlayerId: hostPlayerId,
      signal
    };
    const encoded = JSON.stringify(pairing);
    element<HTMLTextAreaElement>("offer-text").value = encoded;
    await renderQr("offer-qr", "offer-qr-hint", encoded);
    element<HTMLButtonElement>("copy-offer").disabled = false;
    element<HTMLButtonElement>("scan-answer").disabled = false;
    element<HTMLButtonElement>("accept-answer").disabled = false;
    status("host-status", "Angebot erstellt. Gerät B kann den QR-Code scannen.", "working");
  } catch (error) {
    status("host-status", error instanceof Error ? error.message : String(error), "error");
  }
}

async function acceptHostAnswer(): Promise<void> {
  try {
    if (!hostPeer || !hostRoomId || !hostPlayerId) {
      throw new Error("Erstelle zuerst ein Angebot auf Gerät A.");
    }
    const pairing = parsePairing(element<HTMLTextAreaElement>("answer-input").value);
    if (pairing.role !== "answer") throw new TypeError("Erwartet wurde eine Antwort von Gerät B.");
    if (pairing.toPlayerId !== hostPlayerId) throw new Error("Diese Antwort gehört zu einem anderen Host.");
    if (pairing.fromPlayerId === hostPlayerId) throw new Error("Host und Gast müssen unterschiedliche Spieler-IDs verwenden.");

    const signal = parseSignal(pairing.signal);
    if (signal.type !== "answer" || signal.gameId !== GAME_ID || signal.roomId !== hostRoomId) {
      throw new Error("Die Antwort gehört nicht zu diesem Spiel oder Raum.");
    }

    status("host-status", "Übernehme Antwort …", "working");
    await hostPeer.acceptAnswer(pairing.signal);

    hostRoom = new Room({
      gameId: GAME_ID,
      roomId: hostRoomId,
      localPlayerId: hostPlayerId,
      maxPeers: 1
    });
    hostRoom.on("message", ({ playerId, message }) => showMessage("host-log", message, playerId));
    hostRoom.on("error", ({ error }) => status("host-status", error.message, "error"));
    hostRoom.attachPeer(pairing.fromPlayerId, hostPeer);
    element<HTMLButtonElement>("host-send").disabled = hostPeer.connectionState !== "connected";
    status("host-status", "Antwort übernommen. Warte auf WebRTC-Verbindung …", "working");
  } catch (error) {
    status("host-status", error instanceof Error ? error.message : String(error), "error");
  }
}

async function acceptGuestOffer(): Promise<void> {
  try {
    await stopScanner();
    guestPeer?.close();
    guestPeer = null;
    element<HTMLButtonElement>("guest-send").disabled = true;
    element<HTMLTextAreaElement>("answer-text").value = "";
    element<HTMLCanvasElement>("answer-qr").hidden = true;

    const pairing = parsePairing(element<HTMLTextAreaElement>("guest-offer-input").value);
    if (pairing.role !== "offer") throw new TypeError("Erwartet wurde ein Angebot von Gerät A.");
    const signal = parseSignal(pairing.signal);
    if (signal.type !== "offer" || signal.gameId !== GAME_ID) {
      throw new Error("Das Angebot gehört nicht zu dieser GameLink-Demo.");
    }

    guestPlayerId = playerIdFrom("guest-id");
    if (guestPlayerId === pairing.fromPlayerId) {
      throw new Error("Host und Gast müssen unterschiedliche Spieler-IDs verwenden.");
    }

    guestPeer = new PeerConnection({
      gameId: signal.gameId,
      roomId: signal.roomId,
      playerId: guestPlayerId,
      iceServers: [{ urls: "stun:stun.l.google.com:19302" }]
    });
    listenToGuest(guestPeer);
    status("guest-status", "Übernehme Angebot und erstelle Antwort …", "working");

    const answer = await guestPeer.acceptOffer(pairing.signal);
    const response: PairingEnvelope = {
      kind: "gamelink-pairing",
      version: 1,
      role: "answer",
      fromPlayerId: guestPlayerId,
      toPlayerId: pairing.fromPlayerId,
      signal: answer
    };
    const encoded = JSON.stringify(response);
    element<HTMLTextAreaElement>("answer-text").value = encoded;
    await renderQr("answer-qr", "answer-qr-hint", encoded);
    element<HTMLButtonElement>("copy-answer").disabled = false;
    status("guest-status", "Antwort erstellt. Gerät A muss den Antwort-QR-Code scannen.", "working");
  } catch (error) {
    status("guest-status", error instanceof Error ? error.message : String(error), "error");
  }
}

function sendHostMessage(): void {
  try {
    const text = element<HTMLInputElement>("host-message").value.trim();
    if (!text || !hostRoom) return;
    const remoteId = hostRoom.playerIds[0];
    if (!remoteId) throw new Error("Noch ist kein Gast im Raum.");
    hostRoom.sendTo(remoteId, "chat", { text });
    log("host-log", `Du: ${text}`);
    element<HTMLInputElement>("host-message").value = "";
  } catch (error) {
    status("host-status", error instanceof Error ? error.message : String(error), "error");
  }
}

function sendGuestMessage(): void {
  try {
    const text = element<HTMLInputElement>("guest-message").value.trim();
    if (!text || !guestPeer) return;
    guestPeer.send("chat", { text });
    log("guest-log", `Du: ${text}`);
    element<HTMLInputElement>("guest-message").value = "";
  } catch (error) {
    status("guest-status", error instanceof Error ? error.message : String(error), "error");
  }
}

element<HTMLButtonElement>("create-offer").addEventListener("click", () => void createHostOffer());
element<HTMLButtonElement>("copy-offer").addEventListener("click", () => void copyFrom("offer-text", "host-status"));
element<HTMLButtonElement>("copy-answer").addEventListener("click", () => void copyFrom("answer-text", "guest-status"));
element<HTMLButtonElement>("accept-answer").addEventListener("click", () => void acceptHostAnswer());
element<HTMLButtonElement>("accept-offer").addEventListener("click", () => void acceptGuestOffer());
element<HTMLButtonElement>("host-send").addEventListener("click", sendHostMessage);
element<HTMLButtonElement>("guest-send").addEventListener("click", sendGuestMessage);
element<HTMLButtonElement>("scan-answer").addEventListener("click", () => {
  void startScanner("host-scanner", "host-status", value => {
    element<HTMLTextAreaElement>("answer-input").value = value;
    void acceptHostAnswer();
  });
});
element<HTMLButtonElement>("scan-offer").addEventListener("click", () => {
  void startScanner("guest-scanner", "guest-status", value => {
    element<HTMLTextAreaElement>("guest-offer-input").value = value;
    void acceptGuestOffer();
  });
});
element<HTMLInputElement>("host-message").addEventListener("keydown", event => {
  if (event.key === "Enter") sendHostMessage();
});
element<HTMLInputElement>("guest-message").addEventListener("keydown", event => {
  if (event.key === "Enter") sendGuestMessage();
});

window.addEventListener("pagehide", () => {
  void stopScanner();
  hostRoom?.close();
  guestPeer?.close();
});
