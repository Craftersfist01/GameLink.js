# GameLink.js – Implementierungsplan

> **Ziel:** GameLink.js wird ein universelles, frameworkunabhängiges Multiplayer- und Game-Backend-SDK für Browsergames, Webapps und einfache HTML-Seiten. Es stellt wiederverwendbare Infrastruktur bereit; Rendering, Game-Loop, Physik und konkrete Spielregeln bleiben vollständig beim jeweiligen Spiel.
>
> **Grundprinzip:** Local-first und P2P-first. Lokale Funktionen benötigen keinen Server. Direkte P2P-Funktionen benötigen keinen dauerhaft laufenden GameLink-Server, aber WebRTC braucht einen Signaling-Austausch; manuelles QR-/Copy-Paste-Signaling ist dafür bereits möglich. Backend-Dienste bleiben optional und werden nur für zentrale Verfügbarkeit, vertrauenswürdige Autorität, dauerhafte gemeinsame Daten oder skalierbares Matchmaking benötigt.

**Repository:** https://github.com/Craftersfist01/GameLink.js  
**Begleitdokumente:** `SPECIFICATION.md`, `PROJECT_CONTEXT.md`, `docs/API.md`, `docs/IMPLEMENTATION-STATUS.md`, `docs/PLATFORM-STRATEGY.md`

---

## 0. Statusregeln und aktuelle Einordnung

Status-Legende:

- [x] Im Repository implementiert und dokumentiert. Das bedeutet nicht automatisch, dass es in jeder Zielumgebung produktiv validiert wurde.
- [~] Teilweise vorhanden, nur als Primitive/Beispiel umgesetzt oder benötigt noch Integration.
- [ ] Noch nicht umgesetzt.
- [!] Externe Infrastruktur, reale Geräte oder Betreiberkonfiguration erforderlich.

Ein Status darf nur nach Codeprüfung und passenden Tests geändert werden. Dokumentation allein ist keine Implementierung. Ein grüner CI-Lauf ist kein Beweis für Produktionsreife.

### Aktueller Stand (Repository-Inventar)

| Bereich | Status | Tatsächliche Einordnung |
|---|---|---|
| TypeScript-Core, Lifecycle, Events | [x] | Frameworkunabhängige SDK-Grundlage |
| Memory- und IndexedDB-Datenbank | [x] | Collections, Indizes, Migrationen und lokale Transaktionen |
| WebRTC PeerConnection | [x] | Ein Peer pro Verbindung, Offer/Answer, getrennte Reliable-/Unreliable-Kanäle |
| Nachrichtenprotokoll | [x] | Versionierung, Scope-Prüfung, Größenlimits, Backpressure, ACK und begrenzte Retries |
| ReliableOutbox und ReconnectManager | [x] | Persistente At-least-once-Outbox; Reconnect benötigt einen App-Signaling-Callback |
| Host-seitiger Room | [~] | Verwaltet bereits ausgehandelte Peers; erstellt noch keine Einladungen oder entdeckt Spieler |
| QR-Pairing-Demo | [x] | Manueller Offer-/Answer-Austausch; keine Identitätsauthentifizierung |
| StateSync | [x] | Ein-Peer-Key/Value-Synchronisierung mit Operationen/Snapshots |
| Multi-Peer-CRDT | [x] | G-Counter, OR-Set, Mesh-Gossip, optionale Signaturen und Persistenz |
| Replica-Stabilität | [x] | Leases, Session-Fencing, Ack-Vektoren und stabile Watermarks; App muss Snapshot-/Ack-Lifecycle korrekt integrieren |
| Chat | [~] | Room-basierter Plain-Text-Chat mit begrenztem Sitzungsspeicher |
| Teams, Turns, Timer, Scoreboard | [~] | Lokale Hilfsdienste; keine automatische autoritative Netzwerkreplikation |
| SignalingHub und Referenzbackend | [x] | Authentifizierung, Limits, Redis-/PostgreSQL-Integration und HTTP/SSE-Funktionen |
| AuthoritativeRoom / AuthoritativeClient | [x] | Serialisierte Operationen, Autorisierungshook, Versionierung, Idempotenz und Persistenzadapter |
| Deployment-Beispiele | [x] | Docker/Compose, Caddy-/TURN-Profil, Monitoring- und Backup-Skripte |
| Produktive TLS-/TURN-Infrastruktur | [!] | Muss mit echten Domains, Zertifikaten, Secrets, Firewalls und Netzwerken betrieben und geprüft werden |
| Room Discovery / Lobby / Presence | [~] | Authentifizierte Discovery und Signaling-Presence vorhanden; vollständiger Lobby-/Player-Lifecycle und High-Level-Client bleiben offen |
| Core Module Registry / Runtime Capabilities | [x] | Per-Instance-Registry, explizite Aktivierung, Dependency-Resolver, Capability-Gates, Rollback und Reverse-Cleanup implementiert; Packaging/Tree-Shaking und plattformübergreifende Adapter bleiben offen |
| Native Engine-Adapter | [ ] | Godot, Unity und Unreal benötigen eigene Implementierungen |
| Replay, Spectator, Turniere | [ ] | Geplante optionale Module |
| Stabile 1.0 / npm Release | [ ] | API-, Browser-, Sicherheits- und Release-Gates offen |

---

## 1. Produktziele und Plattformen

| Plattform | Priorität | Integrationsweg | Status |
|---|---|---|---|
| Einfaches HTML + JavaScript | Primär | Standalone-IIFE per `<script>` | [x] Build/Consumer-Pfad vorhanden; Paketprüfung und Release offen |
| JavaScript / TypeScript | Primär | ESM-/npm-Paket | [x] |
| React, Vue, Svelte usw. | Primär | Frameworkunabhängige API | [x] API kann direkt verwendet werden; Framework-Wrapper optional |
| Browsergames / Web-Engines | Primär | Web-Adapter | [~] Browserintegration weiter testen |
| Node.js | Ergänzend | Server-/Backend-Module | [x] Referenzhost vorhanden |
| Godot | Später | GDScript-Bridge oder natives Plugin | [ ] |
| Unity | Später | C#-Adapter | [ ] |
| Unreal Engine | Später | C++-Plugin/Bridge | [ ] |
| Weitere native Apps | Langfristig | Adapter für Storage, Transport, Crypto und Lifecycle | [ ] |

**Plattformübergreifend** bedeutet gemeinsame API-Verträge, Datenformate, Protokollregeln und Conformance-Tests – nicht, dass Browsercode unverändert in jeder Engine läuft.

### Nicht verhandelbare Produktregeln

1. Das Spiel besitzt Rendering, UI, Physik, Game-Loop und Spiellogik.
2. GameLink besitzt wiederverwendbare Infrastruktur und optionale generische Spielwerkzeuge.
3. Nicht benötigte Module werden nicht initialisiert oder in den Browser-Build geladen, soweit das Packaging dies ermöglicht.
4. Lokale Funktionen funktionieren ohne Netzwerk.
5. P2P-Funktionen benötigen keinen obligatorischen GameLink-Backenddienst.
6. Backend-Funktionen sind explizit opt-in und dürfen lokale/P2P-Nutzung nicht blockieren.
7. Nicht unterstützte Fähigkeiten melden einen klaren Fehler oder Capability-Status; keine stillen Fake-Fallbacks.
8. Jede Ressource hat einen idempotenten Cleanup-Pfad.
9. Bestehende öffentliche APIs werden nicht ohne Deprecation und Migrationspfad entfernt.
10. Sicherheit und Vertrauensniveau jeder Datenquelle sind sichtbar und dokumentiert.

---

## 2. Zielarchitektur und Modulgrenzen

### 2.1 Schichten

```text
Game / Browsergame
        |
        v
GameLink Public API (eine konsistente Entwickleroberfläche)
        |
        +-- Core: Lifecycle, Events, IDs, Validation, Protocol, Errors
        |
        +-- Module Registry / Capabilities / Dependency Resolver
        |
        +-- Optional SDK Modules
        |     Multiplayer, Rooms, Player, Lobby, Sync, Chat,
        |     GameTools, Storage, Statistics, Tournament,
        |     Replay, Spectator, Debug, Security
        |
        +-- Platform Adapters
        |     Browser: WebRTC, IndexedDB, WebCrypto, Clock
        |     Node: Server transport, PostgreSQL, Redis
        |     Native: platform-specific storage/transport/crypto
        |
        +-- Optional GameLink Backend
              Signaling, Presence, TURN credentials,
              Authoritative state, global services
```

### 2.2 Zielmodule

| Modul | Verantwortung | Abhängigkeiten | Priorität |
|---|---|---|---|
| Core | Lifecycle, Events, IDs, Fehler, Validierung, Capabilities | Keine Plattform-API | P0 |
| Multiplayer / Network | Peer-Verbindungen, Transport, Nachrichten, Reconnect | Core + Transportadapter | P0 |
| Rooms | Raum-Lifecycle, Codes, Beitritt, Verlassen, Mitglieder | Core + Network/Signaling | P0 |
| Player | Spieler-ID, Profil, Status, Rollen, Metadaten | Core + Rooms | P0 |
| Lobby | Ready, Teams, Regeln/Map-Auswahl, Countdown, Start/Pause | Rooms + Player | P1 |
| Sync | Snapshot, Operationen, Delta, Variablen, Prioritäten | Network + Authority policy | P0 |
| Chat | Global, privat, Team, System, Filter und Moderation | Rooms + Player | P1 |
| GameTools | Timer, Score, Runden, Teams, Inventar, Ressourcen, Votes, Turns, Quests | Core; optional Sync | P1/P2 |
| Storage | IndexedDB, Memory, Savegames, Import/Export, Migration | Storageadapter | P0 |
| Statistics | lokale und serverseitige Statistiken | Storage; optional Backend | P2 |
| Tournament | Turnierbaum, Gruppen, K.-o., Paarungen | Rooms + Statistics + Backend optional | P3 |
| Replay | Eventaufzeichnung, Snapshots, Wiedergabe | Sync + Storage | P3 |
| Spectator | Zuschauerbeitritt und Snapshot-/Eventstream | Rooms + Sync | P3 |
| Debug | Logs, Netzwerkmonitor, Diagnose, Fault Injection | Core + Network | P1 |
| Security | Authentifizierungshooks, Signaturen, Trust Policies, Limits | Core + optional Backend | P0 |
| Backend Client | Signaling, Authoritative API, Presence, globale Services | Core + Network | P1/P2 |

Die Tabelle ist das Zielbild. Ein Modul gilt erst als fertig, wenn API, Tests, Dokumentation, Cleanup und Beispiel vorhanden sind.

### 2.3 Modul-Lifecycle

Zielverhalten:

- Module werden explizit über Konfiguration oder `game.use(...)` aktiviert.
- Abhängigkeiten werden automatisch aufgelöst oder mit einem klaren Konfigurationsfehler abgelehnt.
- Jedes Modul erhält nur die benötigten Core-Services und Adapter.
- `init()` und `destroy()` sind deterministisch; mehrfache Initialisierung darf keine doppelten Listener erzeugen.
- Nicht aktivierte Module sind nicht als scheinbar funktionsfähige APIs verfügbar.
- Capability-Abfragen zeigen Laufzeitunterstützung, z. B. WebRTC, IndexedDB, WebCrypto, TURN-Konfiguration und serverseitige Autorität.
- Optionale Module dürfen den Basiskern nicht unnötig vergrößern.

**Status:** [~] Einzelne Klassen und Exports sind modular; ein einheitlicher Modul-Registry-/Dependency-/Capability-Lifecycle ist noch zu spezifizieren und zu implementieren.

---

## 3. API-Vertrag und Integration

### 3.1 Gewünschte Einbindung

Ziel für einfaches HTML:

```html
<script src="https://cdn.jsdelivr.net/gh/Craftersfist01/GameLink.js@VERSION/dist/gamelink.min.js"></script>
<script>
  const game = new GameLink({
    gameId: "my-game",
    player: { name: "Player 1" },
    modules: ["multiplayer", "rooms", "player", "lobby", "chat", "sync", "storage"],
    network: { mode: "p2p" },
    debug: false
  });

  await game.init();
</script>
```

TypeScript/ESM:

```ts
import { GameLink } from "@gamelink-js/core";

const game = new GameLink({
  gameId: "my-game",
  player: { name: "Player 1" },
  modules: ["rooms", "player", "lobby", "chat", "sync", "storage"]
});

await game.init();
```

Das ist ein Zielvertrag, kein Versprechen, dass alle genannten Optionen heute bereits implementiert sind. Vor einer API-Freigabe muss der Vertrag mit den existierenden Konstruktoren und Typen abgeglichen werden.

### 3.2 Ziel-API-Beispiele

```ts
// Rooms
const room = await game.rooms.create({ visibility: "private", maxPlayers: 8 });
await game.rooms.join(room.code);
await game.rooms.leave();

// Players
game.players.on("joined", player => console.log(player.name));
game.players.setLocalData({ score: 100, team: "red" });

// Lobby
game.lobby.setReady(true);
game.lobby.on("all-ready", () => startGame());

// Chat
game.chat.send("Hallo zusammen");
game.chat.sendPrivate("player-2", "Bereit?");

// Sync: zuverlässige Zustandsänderung
await game.sync.set("round.phase", "playing", { delivery: "reliable" });

// Sync: häufige, ersetzbare Positionsdaten
game.sync.publish("player.position", { x: 120, y: 80 }, {
  delivery: "unreliable",
  priority: "realtime"
});

// Storage
await game.storage.set("settings", { sound: true, volume: 0.8 });
const settings = await game.storage.get("settings");

// Lifecycle
await game.destroy();
```

### 3.3 API-Regeln

- Öffentliche Methoden und Events haben exportierte TypeScript-Typen und JSDoc.
- Async-Methoden liefern Promises und dokumentierte Fehler.
- Event-Abonnements liefern Unsubscribe-Funktionen.
- `destroy()` ist idempotent.
- Netzwerkpayloads sind am Eingang `unknown`, werden validiert und erst danach typisiert.
- Keine impliziten globalen Singletons oder Änderungen an `window`, `document`, CSS oder Game-DOM.
- Neue Ziel-APIs zunächst additiv einführen; alte APIs über Adapter/Fassaden weiterführen.
- Breaking Changes nur mit Major-Version, Migrationshinweisen und Tests.

---

## 4. Phase 0 – Bestehenden Stand absichern und Dokumente synchronisieren

**Ziel:** Einen belastbaren Ist-Stand schaffen, bevor neue öffentliche Funktionen darauf aufbauen.

- [x] Local-first-/P2P-Grundprinzip dokumentieren.
- [x] Backend-Komponenten und Vertrauensgrenzen dokumentieren.
- [x] Persistente Mesh-CRDT-Synchronisierung und `flush()` implementieren.
- [x] Tests für persistente Synchronisierung ergänzen.
- [x] ESM-/CommonJS-/IIFE-Build und HTML-Consumer-Pfad vorhanden.
- [x] Referenzbackend, Deployment- und Monitoring-Grundlagen vorhanden.
- [x] CI deckt Typecheck, Tests, Consumer, Backend, Demo und Deployment-Artefakte ab.
- [ ] Browser-Integrationstests mindestens für Chromium und Firefox/WebKit ergänzen.
- [ ] IndexedDB-Upgrade-, Abbruch-, Neustart- und Quota-Fehler gezielt testen.
- [ ] Sicherheitsgrenzen, API- und Statusdokumentation auf Widersprüche prüfen.
- [ ] README, SPECIFICATION, PROJECT_CONTEXT, API- und Statusdokumente nach jeder relevanten Implementierung synchron halten.
- [ ] Paketinhalt, Typdefinitionen, Exports und Bundlegrößen mit `npm pack` prüfen.
- [ ] CI-Ergebnisse anhand eines konkreten aktuellen Commits dokumentieren; alte CI-Nummern nicht als aktuellen Nachweis übernehmen.

**Abnahmekriterien:**
- Der Ist-Stand ist anhand des Codes nachvollziehbar.
- Browser- und Backend-Tests laufen getrennt.
- Persistenz meldet Erfolg erst nach bestätigtem Schreiben.
- Alle öffentlichen Behauptungen stimmen mit Implementierung und Tests überein.

---

## 5. Phase 1 – Core, Module Registry und Capability-Modell

**Ziel:** Einen kleinen, stabilen Kern schaffen, an den optionale Module und Plattformadapter angebunden werden.

- [x] TypeScript-Core und EventEmitter vorhanden.
- [x] GameLink Lifecycle mit Schutz gegen parallele Initialisierung vorhanden.
- [ ] Core-Verantwortlichkeiten final abgrenzen: IDs, Events, Fehler, Validierung, Protokoll und Ressourcenverwaltung.
- [ ] Einheitliche Fehlerklassen und stabile Fehlercodes definieren.
- [x] Module-Interface mit ID, Dependencies, init, Cleanup und Capability-Anforderungen implementieren.
- [x] Module Registry mit expliziter Aktivierung implementieren.
- [x] Dependency-Auflösung und verständliche Fehler bei fehlenden Modulen ergänzen.
- [x] Runtime Capability Detection für WebRTC, IndexedDB, WebCrypto, BroadcastChannel und optionale Browserfunktionen kapseln.
- [x] Lifecycle-Tests für paralleles init, fehlgeschlagenes init, wiederholtes destroy und teilweise initialisierte Module ergänzen.
- [ ] Einheitliche Fehlerklassen und stabile Fehlercodes über alle Core-Module hinweg vervollständigen.
- [ ] Tests auf Import ohne DOM und ohne IndexedDB ergänzen.

**Abnahmekriterien:**
- Core kann ohne Browserglobals importiert und getestet werden.
- Ein Modul wird nur einmal initialisiert und vollständig beendet.
- Fehlende Fähigkeiten werden eindeutig gemeldet.
- Nicht aktivierte Module werden nicht stillschweigend simuliert.

---

## 6. Phase 2 – Plattformunabhängige Verträge und Adapter

**Ziel:** Gemeinsame Regeln von Browser-/Node-spezifischer Implementierung trennen.

- [~] Erste Runtime-Abhängigkeiten inventarisiert; vollständige Dependency-Inventur bleibt offen.
- [x] Plattformneutrale Verträge für Clock, sichere Zufallsbytes, Key-Value-Storage, Peer-Transport und Crypto-Operationen definieren.
- [ ] Signaling-Transport, Scheduler, Cancellation und Lifecycle als eigenständige Verträge ergänzen.
- [ ] Direkte Zugriffe auf `indexedDB`, `RTCPeerConnection`, `WebCrypto`, `window` und `document` aus plattformneutralen Modulen entfernen.
- [x] Erste Browser-/Workeradapter-Implementierung für Clock, sichere Zufallsbytes, WebCrypto und optionales namespaced IndexedDB-Key-Value-Storage bereitstellen.
- [x] Memory-Storage als Referenzadapter behalten.
- [x] Browser-IndexedDB über den vorhandenen IndexedDBAdapter an die GameLink-Collection-Datenbank anbinden; Transaktionen, Indizes und Migrationen bleiben erhalten.
- [~] Namespaced Browser-Key-Value-Storage und Collection-Storage durch gemeinsame Conformance-Tests absichern.
- [~] Basisvalidierung und Vertragstests für PlatformAdapter ergänzen; vollständige Storage-/Transport-/Crypto-Conformance-Suites bleiben offen.
- [ ] Einheitliches Verhalten für Timeout, Cancellation, Fehler und Cleanup definieren.
- [ ] Keine neue Runtime-Abhängigkeit ohne Bundlegrößen- und Wartungsbegründung hinzufügen.
- [ ] Bestehende öffentliche APIs über Kompatibilitätsfassaden erhalten.

**Abnahmekriterien:**
- Core importiert ohne DOM und IndexedDB.
- Adapter können ausgetauscht werden, ohne Protokoll- oder Spiellogik zu ändern.
- Jeder Adapter besteht dieselben relevanten Conformance-Tests.

---

## 7. Phase 3 – Multiplayer, Transport und Rooms

### 7.1 Transport / Multiplayer

Bereits vorhanden:
- [x] One-to-one WebRTC PeerConnection mit Offer/Answer.
- [x] Getrennte Reliable-/Ordered- und Unreliable-/Unordered-DataChannels.
- [x] Versionierte Envelope, Game-/Room-Scope-Prüfung und Größenlimits.
- [x] Backpressure-Schutz über `bufferedAmount`.
- [x] ACK, begrenzte Retries, Duplicate-Filter und Delivery-Failure-Events.
- [x] Persistente ReliableOutbox mit At-least-once-Replay.
- [x] ReconnectManager mit begrenztem Backoff und App-Signaling-Callback.
- [x] SignalingHub im Referenzbackend; Redis-Clusteradapter vorhanden.

Noch offen:
- [ ] Einheitliches `PeerTransport`-Interface und WebRTC-Adapter.
- [x] Manuelles QR/Copy-Paste und optionaler WebSocket-Signalingclient sind vorhanden; `createSignalingWebRTCTransportAdapter()` verbindet den authentifizierten Client mit dem WebRTC-Transportvertrag. Beliebige externe Signalinganbieter benötigen weiterhin eigene Adapter.
- [ ] Trickle-ICE-/Signaling-Strategie für große SDP-/ICE-Daten festlegen.
- [ ] Mehrere gleichzeitige Peers über eine stabile Network-Fassade verwalten.
- [ ] Peer-Verbindungsqualität, RTT/Ping, Jitter, Paket-/Nachrichtenraten und Datenvolumen messen.
- [ ] Verbindungszustände und Ursache von Fehlern einheitlich modellieren.
- [ ] Reconnect mit Snapshot-/Cursor-Recovery integrieren.
- [ ] Host-Wechsel mit explizitem Authority-Handoff entwerfen; niemals nur lokale Host-Markierung ändern.
- [ ] Network-Fault-Injection für Delay, Jitter, Paketverlust, Duplikate und Disconnect implementieren.
- [ ] Limits für Peerzahl, Nachrichtenrate, Queue-Größe und Speicherverbrauch unter Last testen.

### 7.2 Rooms und Einladungen

Aktuell: [~] `Room` verwaltet bereits ausgehandelte PeerConnections lokal auf dem Host. Discovery, Join-Flow und Einladungssystem sind nicht vollständig implementiert.

- [x] Authentifizierte öffentliche Room Discovery im Referenzbackend inkl. typisiertem SDK-Client; vollständiger Lifecycle inkl. Lock/Unlock und Lobby-Fassade bleibt offen.
- [x] Öffentliche und nicht gelistete Räume unterscheiden; Invite-only-Räume erzwingen ein 256-Bit-Secret und Ablaufzeit. Nicht-gelistete Räume ohne Invite-Only bleiben ungeschützt.
- [ ] Zufällige, nicht erratbare Room-IDs und kurze Join-Codes mit Ablaufzeit definieren.
- [x] Room-Invite-Links mit Game-/Room-Scope, 256-Bit-Secret und serverseitig geprüfter Ablaufzeit unterstützen.
- [~] QR-Code als UI-/Transportadapter im Pairing-Demo vorhanden; vollständiger Join-Page-Workflow bleibt App-Integration.
- [ ] QR-Payload-Größen berücksichtigen; bei großen SDP-Daten auf Signalingdienst oder Copy/Paste ausweichen.
- [~] Maximale Spielerzahl und Beitrittsregeln im SignalingHub/Redis-Join sind vorhanden; Discovery zeigt aktuelle Belegung. Room-spezifische Mindest-/Maximalwerte und vollständige Admission-Policies bleiben offen.
- [ ] Mehrere parallele Räume pro GameLink-Instanz unterstützen und isolieren.
- [ ] Host-Lifecycle, Host-Verlust und optionalen Host-Wechsel definieren.
- [x] Invite-only-Räume prüfen ein 256-Bit-Room-Secret und die serverseitig gespeicherte Ablaufzeit; nicht gelistete Räume ohne Invite-Only bleiben ungeschützt.
- [~] Signaling-Presence und Join/Leave sind implementiert; Discovery-HTTP-API ist getestet. Ein einheitliches SDK-Room-Lifecycle-Eventmodell bleibt offen.

### 7.3 Spieler und Presence

- [ ] Stabile Player-ID und kurzlebige Session-ID unterscheiden.
- [ ] Player-Profil mit Name, Avatar, Farbe, Team und optionalen Metadaten definieren.
- [ ] Rollen und Berechtigungen (Host, Spieler, Moderator, Zuschauer) modellieren.
- [ ] Beitrittszeit, Ready-, Online-, Offline- und Busy-Status bereitstellen.
- [ ] Spieler hinzufügen/entfernen und Abwesenheit erkennen.
- [ ] Eigene Spieler- und temporäre Sitzungsdaten verwalten.
- [ ] Presence lokal/hostseitig für P2P und optional serverseitig für zentrale Räume unterstützen.
- [ ] Heartbeats, Timeout und Reconnect-Übergänge definieren.
- [ ] Identitätsbindung von Transport-Sender-ID trennen und authentifizierbar machen.

**Abnahmekriterien Phase 3:**
- Zwei oder mehr Browser können einen Raum mit dokumentiertem Join-Flow betreten.
- Room-/Player-Events sind konsistent und werden bei Disconnect/Cleanup korrekt ausgelöst.
- P2P-Modus läuft ohne GameLink-Backend, sofern Geräte über den gewählten Signalingweg ICE verbinden können.
- Keine Zusage universeller P2P-Erreichbarkeit; TURN-/NAT-Grenzen werden angezeigt.

---

## 8. Phase 4 – Synchronisierung, Konsistenz und Authority

**Ziel:** Häufige Echtzeitdaten effizient übertragen und dauerhafte Spielzustände korrekt wiederherstellen.

Bereits vorhanden:
- [x] Ein-Peer StateSync mit Operations, Snapshots, Tombstones und Konfliktregel.
- [x] G-Counter und OR-Set CRDTs.
- [x] Multi-Peer Mesh-Gossip mit Deltas und Full-Snapshot-Reparatur.
- [x] PersistentMeshCrdtSync mit IndexedDB-Snapshotpersistenz und `flush()`.
- [x] ReplicaStabilityTracker, Leases, Session-Fencing und stabile Watermarks.
- [x] Optionale Ed25519-Framesignaturen und signierte Key-Manifests mit Rotation/Widerruf.
- [x] Backend-Hilfen für Replica-Registrierung, Synchronisierungsbestätigung und Acknowledgements.

Noch offen:
- [ ] Einheitliche Sync-Fassade mit `set`, `publish`, `share`, `subscribe`, `snapshot` und `restore` definieren.
- [ ] Zustandsarten unterscheiden: dauerhafte Operation, ersetzbarer Echtzeitwert, Snapshot und Event.
- [ ] Reliable-, Unreliable- und Prioritätsklassen festlegen.
- [ ] Delta-Encoding für generische Sync-Records evaluieren; CRDT-Deltas nicht mit beliebigen Objekt-Diffs verwechseln.
- [ ] Frequenzbegrenzung, Coalescing und Drop-Policy für Positions-/Bewegungsdaten implementieren.
- [ ] Sequenznummern, Operation-IDs, Cursor und Snapshot-Versionen vereinheitlichen.
- [ ] Reconnect-Recovery: Delta ab Cursor oder Full Snapshot, wenn Historie abgelaufen ist.
- [ ] Konfliktregeln je Datendomäne definieren; LWW nicht pauschal für Score, Inventar, Währung oder Turnorder verwenden.
- [ ] Authority-Modell pro Room/State definieren: local, peer-asserted, host-authoritative, server-authoritative.
- [ ] Host-Wechsel mit Authority-Token/Version und Replay-Schutz absichern.
- [ ] Serverautoritative Operationen mit Client-Snapshot-/Eventstream integrieren.
- [ ] Synchronisierung von Teams, Turns, Timer, Score, Ressourcen und Inventar als optionale Domänenadapter entwickeln.
- [ ] CRDT-Stabilitätsintegration in echten Spielabläufen testen; Watermarks nur nach dauerhaftem Merge bestätigen.
- [ ] Load-/Soak-Tests für hohe Updatefrequenz und viele Peers ergänzen.

**Wichtige Regel:** Nicht jede Positionsänderung muss bestätigt oder gespeichert werden. Bewegungsdaten dürfen als ersetzbare, verlusttolerante Samples laufen. Käufe, Punktevergabe, Zugwechsel und Match-Ende brauchen dagegen zuverlässige Operationen und passende Autorität.

**Abnahmekriterien:**
- Reconnect stellt einen definierten Snapshot-/Delta-Stand wieder her.
- Unreliable-Daten wachsen bei langsamen Peers nicht unbegrenzt in Queues.
- Autoritative Operationen sind versioniert, idempotent und serverseitig validiert.
- CRDT-Kompaktion löscht keine Tombstones, solange eine aktive Replica den stabilen Stand nicht bestätigt hat.

---

## 9. Phase 5 – Lobby und Spielorganisation

Aktuell: [ ] Eine vollständige Lobby ist noch nicht vorhanden; Teams/Turns sind derzeit lokale Hilfsdienste.

- [ ] Lobby als optionales Modul mit eigenem Lifecycle erstellen.
- [ ] Spielerübersicht und Presence anzeigen (UI bleibt beim Spiel).
- [ ] Ready/Not-Ready und `all-ready`-Event unterstützen.
- [ ] Spielmodus, Map und Levelauswahl als generische Metadaten/Events anbieten.
- [ ] Teams erstellen, Spieler zuweisen und Teamwechsel unterstützen.
- [ ] Teamgrößen, Mindest-/Maximalspielerzahl und Balancing-Hooks bereitstellen.
- [ ] Countdown mit synchronisiertem Zielzeitpunkt statt ungenauer lokaler Intervalle modellieren.
- [ ] Start nur durch autorisierte Rolle erlauben.
- [ ] Pause, Fortsetzen, Abbruch und neue Runde als versionierte Room-Aktionen abbilden.
- [ ] Zuschauerrolle und Beitritt während laufender Runde definieren.
- [ ] Spieler kicken, Room sperren/entsperren und Moderationsereignisse bereitstellen.
- [ ] Host-Verlust während Lobby und Match mit definierter Recovery behandeln.

**Abnahmekriterien:** Ein Beispielspiel kann ohne eigene Netzwerk-Infrastruktur eine Lobby mit Ready-Status, Teams, Countdown und Matchstart betreiben; Spielregeln und UI bleiben im Spiel.

---

## 10. Phase 6 – Chat und Kommunikation

Aktuell: [~] `ChatService` bietet Room-basierten Plain-Text-Chat mit begrenztem Verlauf; private Nachrichten, Teamkanäle und Moderationsfunktionen fehlen.

- [ ] Einheitliche Message-API und Message-Schema definieren.
- [ ] Raum-/Globalchat bereitstellen.
- [ ] Private Nachrichten an einzelne Spieler unterstützen.
- [ ] Teamchat und Gruppenchat ergänzen.
- [ ] Systemnachrichten und strukturierte Events anbieten.
- [ ] Emotes, Schnellnachrichten und Mentions als Datenmodell unterstützen.
- [ ] Sitzungschat optional lokal persistieren; Retention konfigurierbar machen.
- [ ] Nachrichtenlänge, Rate Limits und erlaubte Inhaltstypen begrenzen.
- [ ] Filter-/Moderationshooks bereitstellen; keine ungefragte Inhaltsveränderung.
- [ ] Stummschalten, Blockieren und Chat aktivieren/deaktivieren unterstützen.
- [ ] Chat-Transport als Plain Text behandeln; niemals ungeprüft HTML injizieren.
- [ ] Senderidentität aus vertrauenswürdiger Room-/Backend-Zuordnung ableiten, nicht aus Payload übernehmen.

**Abnahmekriterien:** Room-, Privat- und Teamchat funktionieren mit expliziten Berechtigungen, Limits und Tests für Spoofing, Spam und ungültige Payloads.

---

## 11. Phase 7 – Optionale GameTools

Diese Dienste sind Hilfsfunktionen, keine vorgefertigten Spielregeln. Jedes Modul muss unabhängig aktivierbar sein.

| Modul | Zielumfang | Status |
|---|---|---|
| Timer | Countdown, Stoppuhr, Pause/Fortsetzen, Reset, synchronisierter Zielzeitpunkt | [~] lokaler One-shot-Timer vorhanden |
| Score | Punkte, Ranking, Tie-Breaker, Rundenwertung | [~] lokales Scoreboard vorhanden |
| Rounds | Rundenstart/-ende/-wechsel, Matchzustand | [~] TurnManager deckt Teile ab |
| Teams | Teamverwaltung, Zuweisung, Teamwertung | [~] lokale Teamverwaltung vorhanden |
| Inventory | Items, Mengen, add/remove/transfer, Kapazitätsregeln | [ ] |
| Resources | Leben, Energie, Mana, Münzen und Ressourcenänderungen | [ ] |
| Events | typisierte Spielereignisse und Trigger | [ ] |
| Random | reproduzierbare Seeds, gemeinsamer Zufallsstrom und Shuffle | [ ] |
| Voting | Abstimmungen, Quorum, Frist, Mehrheits-/Tie-Regel | [ ] |
| Turn System | Zugreihenfolge, Zugzeit, Skip, Timeout, Autorisierung | [~] lokaler TurnManager vorhanden |
| Quests | Ziele, Fortschritt, Status und Belohnungs-Hooks | [ ] |
| Achievements | Bedingungen, Freischaltung, lokale oder serverseitige Speicherung | [ ] |

Umsetzung:
- [ ] Gemeinsame Service-Interfaces und Eventkonventionen festlegen.
- [ ] Timer auf monotone Zeitmessung bzw. serverseitige Zeitreferenz auslegen; Hintergrundtab-Suspension dokumentieren.
- [ ] Synchronisierte Timer speichern Zielzeit/Deadline statt sekündlich alle Clients hochzuzählen.
- [ ] Score-Werte und Inventaroperationen als sichere Integer-/Domainoperationen validieren.
- [ ] Zufall für reproduzierbare Matches mit Seed und Algorithmusversion spezifizieren; keine kryptografische Sicherheit vortäuschen.
- [ ] Votes mit Frist, Berechtigung, Duplikatvermeidung und Ergebnisregel versehen.
- [ ] Jede Funktion als local-only, peer-asserted oder server-authoritative deklarieren.
- [ ] Persistenz und Synchronisierung nur bei expliziter Konfiguration aktivieren.
- [ ] Unit- und Property-Tests für Grenzwerte, Reihenfolge, Wiederholung und Parallelität schreiben.

**Abnahmekriterien:** Jedes GameTools-Modul kann allein aktiviert werden, besitzt einen dokumentierten Datenvertrag und zwingt kein Spiel zu einem bestimmten Regelwerk.

---

## 12. Phase 8 – Storage, Savegames und Datenverwaltung

Bereits vorhanden:
- [x] Memory- und IndexedDB-Adapter.
- [x] Typed Collections, Index-Lookups, Versionierung und Migrationen.
- [x] Lokale atomare Transaktionen.
- [x] Persistente CRDT-Snapshots.

Noch offen:
- [ ] Einheitliche `game.storage`-Fassade definieren, ohne bestehende `game.db`-API unkompatibel zu machen.
- [ ] Namespaces für Game-ID, Player-ID, Room-ID und lokale Installation erzwingen.
- [ ] Savegame-Schema mit Version und Metadaten spezifizieren.
- [ ] JSON-Import/Export mit Größenlimits, Schema-Validierung und optionaler Signatur ergänzen.
- [ ] Automatisches Speichern mit konfigurierbarer Frequenz und explizitem Flush implementieren.
- [ ] Wiederherstellung nach Reload/Crash und unvollständigen Schreibvorgängen testen.
- [ ] Einstellungen und Spielerpräferenzen getrennt von Matchzustand speichern.
- [ ] QuotaExceededError, private Browsing und fehlende IndexedDB-Fähigkeit sauber behandeln.
- [ ] Datenlöschung und Export für Datenschutz/Benutzerkontrolle anbieten.
- [ ] Speicheradapter-Conformance-Tests für Memory und IndexedDB bereitstellen.
- [ ] Remote-/Cloud-Storage ausschließlich als optionalen Adapter mit anwendungsseitiger Authentifizierung planen.

**Regel:** GameLink verwendet seinen eigenen IndexedDB-Namespace und überschreibt niemals Speicher des Spiels oder dessen globale Datenstrukturen.

**Abnahmekriterien:** Savegames sind versioniert, validiert, exportierbar und nach Reload wiederherstellbar. Lokale Nutzung funktioniert ohne Backend.

---

## 13. Phase 9 – Statistiken, Ranglisten und Turniere

### 13.1 Statistics

- [ ] Lokale Spielerstatistiken und persönliche Rekorde bereitstellen.
- [ ] Match-Historie, Siege/Niederlagen, Spielzeit und Rundenergebnisse modellieren.
- [ ] Ergebnisexport (JSON/CSV) ergänzen.
- [ ] Globale Ranglisten nur über vertrauenswürdigen Backend-Endpunkt anbieten.
- [ ] Ranking-Schema, Saison, Filter, Pagination und Tie-Breaker spezifizieren.
- [ ] Servervalidierung und Idempotenz für Ergebnisübermittlung verlangen.
- [ ] Keine globale Rangliste aus ungeprüften P2P-Clientmeldungen aufbauen.

### 13.2 Tournament

- [ ] Turnier erstellen und konfigurieren.
- [ ] Teilnehmer anmelden und zulässige Rollen prüfen.
- [ ] Gruppenphase und Tabellenberechnung implementieren.
- [ ] K.-o.-System und Turnierbaum bereitstellen.
- [ ] Paarungen, Spielplan und Ergebnisannahme verwalten.
- [ ] Automatische nächste Runde nur nach validierten Ergebnissen starten.
- [ ] Teamturniere und Setzlisten optional unterstützen.
- [ ] Lokalen Turniermodus von dauerhaftem Backend-Turnierdienst trennen.
- [ ] Export/Import und Wiederherstellung des Turnierstands testen.

**Abnahmekriterien:** Lokale Statistiken funktionieren offline. Öffentliche Ranglisten und persistente Turniere benötigen serverseitige Autorität und sind gegen manipulierte Resultate geschützt.

---

## 14. Phase 10 – Replay und Spectator

### Replay
- [ ] Versioniertes Eventformat definieren.
- [ ] Nur freigegebene, deterministisch reproduzierbare Spielereignisse aufzeichnen.
- [ ] Snapshots und Event-Log mit begrenzter Größe speichern.
- [ ] Replay aus Snapshot plus Events rekonstruieren.
- [ ] Zeitsteuerung: Play, Pause, Seek, Speed und Step unterstützen.
- [ ] Game-Version, Schema-Version und erforderliche Replay-Kompatibilität speichern.
- [ ] Datenschutz, Aufbewahrung und Export berücksichtigen.
- [ ] Replays nicht als manipulationssicheren Beweis darstellen.

### Spectator
- [ ] Zuschauerrolle und Berechtigungen definieren.
- [ ] Initialen Snapshot und anschließende Events übertragen.
- [ ] Spectator-Streams von Spielerkanälen isolieren.
- [ ] Optionalen Delay gegen Informationsvorteile ermöglichen.
- [ ] Zuschauerzahl und Bandbreite begrenzen.
- [ ] Reconnect über Snapshot-/Cursor-Protokoll ermöglichen.
- [ ] Zuschauer können standardmäßig keine Spieloperationen ausführen.

**Abnahmekriterien:** Zuschauer können einen laufenden Matchzustand kontrolliert lesen; Replay kann mit dokumentierter Spielversion reproduziert werden, soweit das Spiel deterministische Events liefert.

---

## 15. Phase 11 – Debugging, Diagnose und Entwicklerwerkzeuge

Aktuell: [~] Events und Backend-Monitoring existieren; ein integrierter SDK-Netzwerkmonitor und Fault-Injection-Modus fehlen.

- [ ] Einheitlichen Debug-Modus mit opt-in aktivieren.
- [ ] Event-Logger mit konfigurierbarem Level und Größenlimits erstellen.
- [ ] Netzwerkmonitor für Peerstatus, RTT, DataChannel-Status und Buffered Amount bereitstellen.
- [ ] Nachrichtenmonitor mit Typ, Größe, Richtung und Deliverystatus erstellen; sensible Payloads standardmäßig redigieren.
- [ ] Verbindungsdiagnose mit ICE-State, Candidate-Typ (ohne Geheimnisse) und Fehlerursache anbieten.
- [ ] Stabile Fehlercodes und Troubleshooting-Dokumentation pflegen.
- [ ] Paket-/Nachrichtenstatistiken und Bandbreitenmessung bereitstellen.
- [ ] Simulierte Spieler/Test-Peers für lokale Entwicklung ermöglichen.
- [ ] Latenz, Jitter, Paketverlust, Duplikate und Disconnect gezielt simulieren.
- [ ] Diagnoseexport ohne Tokens, private Schlüssel oder persönliche Inhalte implementieren.
- [ ] Debug-Features aus Production-Builds herauslassen oder explizit deaktiviert halten.

**Abnahmekriterien:** Entwickler können typische Verbindungs- und Synchronisierungsfehler reproduzieren, diagnostizieren und einen redigierten Report exportieren.

---

## 16. Phase 12 – Security und Trust Boundaries

Bereits vorhanden:
- [x] Validierung und Größenlimits für Netzwerkframes.
- [x] Authentifizierter SignalingHub mit Room-Scope und Limits.
- [x] HMAC-Player-Token-Verifikation im Referenzbackend.
- [x] Optionale Ed25519-Framesignaturen und signierte Key-Manifests.
- [x] AuthoritativeRoom mit Authorization-Hook, Versionierung und Idempotenz.
- [x] PostgreSQL-Persistenz und Redis-Clusterunterstützung im Referenzbackend.

Weiter erforderlich:
- [ ] Threat Model für Browserclient, P2P-Host, Backend, Storage und Signaling dokumentieren.
- [ ] Player-Identität sicher an authentifizierte Sessions binden.
- [ ] Client-IDs und Rollen niemals allein aus untrusted Payloads übernehmen.
- [ ] Replay-Schutz, Nonces, Sequenzen und Ablaufzeiten für sicherheitskritische Operationen prüfen.
- [ ] Rate Limits pro IP, Spieler, Room und Operation definieren.
- [ ] Room-Join-Codes und Einladungen gegen Brute Force/Replay absichern.
- [ ] Chat als Text behandeln; XSS-Tests für konsumierende Beispiele ergänzen.
- [ ] TURN-Secrets und Backend-Schlüssel ausschließlich serverseitig speichern.
- [ ] Tokenrotation, Widerruf, Ablauf und Session-Fencing testen.
- [ ] Datenschutz: Datensparsamkeit, Löschung, Export und Retention dokumentieren.
- [ ] Dependency-Audit und Security-Regressionstests in CI behalten.
- [ ] Externe Security-Review vor 1.0 durchführen.

**Vertrauensstufen müssen überall explizit sein:**

1. Local: nur auf diesem Gerät bekannt.
2. Peer-asserted: von einem anderen Client behauptet.
3. Host-authoritative: vom Room-Host entschieden, aber nicht gegen einen böswilligen Host vertrauenswürdig.
4. Server-authoritative: von einem vertrauenswürdigen Backend nach Spielregeln validiert.

Ein Transport-ACK beweist nur Annahme durch den GameLink-Transport, nicht die Verarbeitung oder Rechtmäßigkeit einer Spielaktion. P2P ist kein Anti-Cheat. Globale Ranglisten, Käufe, Belohnungen und kompetitive Ergebnisse brauchen Servervalidierung oder ein separat geprüftes verifizierbares Verfahren.

---

## 17. Phase 13 – Optionales Backend und Betrieb

### Bereits im Repository
- [x] Transportneutraler SignalingHub.
- [x] Node.js-Referenzhost mit WebSocket-Adapter.
- [x] HMAC-Tokenprüfung, Origin-Allowlist, Heartbeats und Limits.
- [x] Coturn-REST-Credential-Generator und Konfigurationsbeispiel.
- [x] PostgreSQL-Snapshot-/Operation-Persistenz und serialisierte Room-Operationen.
- [x] Authentifizierte HTTP-API und AuthoritativeClient.
- [x] Redis Multi-Instance Signaling, Presence und Rate-Limit-Grundlage.
- [x] SSE-Snapshot-Subscriptions und Key-Manifest-Endpunkte.
- [x] Docker-/Compose-Referenzdeployment, Caddy-Profil, Monitoring und Backup-/Restore-Skripte.

### Noch offen / Betreiberaufgaben
- [ ] Core-/Browser-Exports strikt von Node-only Modulen trennen und Consumer-Build prüfen.
- [ ] TLS/WSS mit realen Domains und Zertifikaten betreiben.
- [ ] Coturn auf öffentlicher Infrastruktur installieren, Ports/Firewall und UDP/TCP/TLS-Fallback testen.
- [ ] TURN-Credentials kurzlebig ausstellen und Secrets rotieren.
- [ ] PostgreSQL-/Redis-HA, Backups, Restore-Drills und Retention konfigurieren.
- [ ] Metrics, Logs, Alerts und Capacity Limits in Zielumgebung prüfen.
- [ ] Multi-Instance-Failover, reconnect storms und Lasttests durchführen.
- [ ] Datenschutz- und Löschkonzept für zentrale Daten festlegen.
- [ ] Betreiberhandbuch mit Upgrade-/Rollback-Prozess pflegen.
- [ ] Produktionsstatus erst nach realer Betriebsvalidierung als produktionsbereit bezeichnen.

**Abnahmekriterien:** Ein Spiel kann lokale Funktionen und P2P ohne GameLink-Backend nutzen. Backend-Features sind optional, dokumentiert und nur dann aktiv, wenn eine Anwendung sie konfiguriert.

---

## 18. Phase 14 – Native Plattformadapter

Erst beginnen, wenn Core-/Adapter-Verträge und Testvektoren stabil sind.

### Godot
- [ ] Integrationsweg entscheiden: GDScript-Bridge zuerst oder natives Plugin.
- [ ] Gemeinsame Protokoll- und Storage-Verträge abbilden.
- [ ] Zwei-Instanzen-Beispielprojekt bereitstellen.
- [ ] Lifecycle bei Pause/Resume und Netzwerkwechsel testen.

### Unity
- [ ] C#-API für dieselben Verträge entwerfen.
- [ ] Storage- und Transportadapter implementieren.
- [ ] Beispielprojekt mit zwei verbundenen Clients erstellen.
- [ ] Lifecycle, Suspend/Resume und Plattformbuilds testen.

### Unreal Engine
- [ ] C++-Modul-/Plugin-Grenzen festlegen.
- [ ] Storage- und Transportadapter implementieren.
- [ ] Zwei-Client-Beispielprojekt bereitstellen.
- [ ] Plattformbuilds und Protokolltests ergänzen.

### Native Conformance
- [ ] Gemeinsame JSON-Testvektoren für Nachrichten, Signale, Snapshots und Fehler anlegen.
- [ ] CRDT-Testvektoren für G-Counter/OR-Set bereitstellen.
- [ ] Signaturalgorithmen, Key-Formate und Canonical JSON plattformübergreifend fixieren.
- [ ] Adapter-Conformance-Suite für alle Implementierungen ausführen.
- [ ] Plattform erst dann als unterstützt deklarieren, wenn Beispiel und CI bestehen.

---

## 19. Phase 15 – Release, Kompatibilität und Wartung

- [ ] Öffentliche API-Stabilitätsregeln und Deprecation-Prozess festlegen.
- [ ] Semantische Versionierung für SDK und separates Protokollversioning anwenden.
- [ ] Changelog und Migrationshinweise verpflichtend pflegen.
- [ ] `npm pack` Inhalt, ESM/CJS/IIFE, Typen und Bundlegrößen prüfen.
- [ ] Release-Provenance und veröffentlichte Artefakte verifizieren.
- [ ] Dokumentation pro Plattform und Supportmatrix veröffentlichen.
- [ ] Security Policy, Issue Templates und Fehlerreporting pflegen.
- [ ] Beispielprojekte für Plain HTML und TypeScript pflegen; native Beispiele erst nach Adapterfertigstellung.
- [ ] CI-Matrix für unterstützte Browser/Laufzeiten aufbauen.
- [ ] Erst nach Erfüllung aller 1.0-Gates stabile 1.0 veröffentlichen.

### 1.0 Release-Gates

- [ ] Core ohne DOM/IndexedDB importierbar.
- [ ] Plain-HTML-Integration auf sauberem Consumer-Projekt getestet.
- [ ] Room-Join-/Leave-Workflow mit mehreren echten Browsern getestet.
- [ ] Browserintegration mindestens Chromium, Firefox und WebKit/Safari abgedeckt.
- [ ] iPadOS Safari auf realen Geräten getestet.
- [ ] WLAN-zu-WLAN, Hotspot und restriktive NATs getestet; TURN-Fallback dokumentiert.
- [ ] Reconnect, Outbox, Snapshot-Recovery und Duplicate-Handling unter Fault Injection geprüft.
- [ ] Sicherheitsreview und Trust-Boundaries abgeschlossen.
- [ ] Öffentliche API, Fehlercodes und Protokollversion stabil dokumentiert.
- [ ] Keine kritischen oder hohen offenen Sicherheits-/Datenverlustfehler.
- [ ] Release- und Rollback-Prozess reproduzierbar.

---

## 20. Priorisierte nächste Arbeitspakete

Diese Reihenfolge minimiert Architektur-Rückbau und baut auf dem echten Ist-Stand auf.

| Reihenfolge | Arbeitspaket | Umfang | Abhängigkeit | Ergebnis |
|---:|---|---|---|---|
| 1 | Dokumentationsabgleich | README, SPECIFICATION, PROJECT_CONTEXT, API, Status | Keine | Widerspruchsfreie Grundlage |
| 2 | Browser-/Storage-Härtung | IndexedDB Integration, Migration, Reload, Fehlerfälle | Bestehende DB | Verlässliche lokale Persistenz |
| 3 | Core Module Registry | Module Lifecycle, Dependency Resolver, Runtime Capabilities | Core | [x] Implementiert; Adapter Contracts und Bundle-Splitting bleiben separate Aufgaben |
| 4 | Adapter Contracts | Storage, Transport, Crypto, Clock, Lifecycle | Module Registry teilweise parallel | [~] Contracts + Browser adapter + WebRTC bridge vorhanden; Node/native adapters, vollständige Transportintegration und Conformance-Suites offen |
| 5 | Room Lifecycle | Create/Join/Leave, Codes, Invite, QR, Discovery | Network/Signaling | [~] Transport-backed connect/leave, peer state, scoped messages and cleanup; room discovery/invites/QR join flow still open |
| 6 | Player/Presence | Profile, Status, Roles, session binding | Rooms | Vollständige Spielerverwaltung |
| 7 | Lobby | Ready, Teams, Auswahl, Countdown, Start/Pause | Player/Rooms | Lobby-Workflow |
| 8 | Sync API v2 | Realtime unreliable + reliable operations + recovery | Transport/Rooms | Einheitliche Zustands-Synchronisierung |
| 9 | Chat v2 | Private/Team/System Chat und Moderation | Player/Rooms | Vollständige Kommunikation |
| 10 | GameTools v1 | Timer/Score/Rounds/Teams plus Inventory/Resources/Votes/Turns | Sync optional | Wiederverwendbare Spielmechaniken |
| 11 | Debug Toolkit | Metrics, Monitor, Fault Injection | Network/Sync | Diagnostizierbares SDK |
| 12 | Statistics/Leaderboard | Local zuerst, Backend-authoritative global | Storage/Backend | Verlässliche Statistiken |
| 13 | Replay/Spectator | Eventlog, Snapshot, Zuschauerstream | Sync/Storage | Replay und Zuschauer |
| 14 | Tournament | Brackets, Gruppen, Spielplan | Rooms/Statistics | Wettbewerbe |
| 15 | Backend Production Validation | TLS, TURN, HA, Restore, Load, Monitoring | Backend vorhanden | Betrieblich validierte optionale Dienste |
| 16 | Native Adapter | Godot, Unity, Unreal einzeln | Adapter/Conformance | Plattformübergreifende Engine-Unterstützung |
| 17 | 1.0 Release | API freeze, Security, Browser matrix, Release | Alle P0/P1 Gates | Stabiler Release |

Jedes Arbeitspaket wird in kleine, thematisch getrennte Pull Requests aufgeteilt. Keine riesigen PRs, die mehrere unabhängige Module gleichzeitig verändern.

---

## 21. Pull-Request- und Implementierungsregeln

Jeder PR muss:

1. Ein klar begrenztes Ziel und eine Liste geänderter öffentliche APIs nennen.
2. Bestehenden Code vor Neuentwicklung prüfen und vorhandene Klassen wiederverwenden.
3. Tests für Erfolg, Fehler, Grenzwerte, Parallelität und Cleanup enthalten.
4. Dokumentation und Beispiele im selben PR aktualisieren.
5. `README.md` aktualisieren, wenn Verhalten, Features, Anforderungen oder Projektstatus geändert werden.
6. `SPECIFICATION.md`, `PROJECT_CONTEXT.md`, `IMPLEMENTATION-PLAN.md` und `docs/IMPLEMENTATION-STATUS.md` bei relevanten Architektur-/Statusänderungen synchronisieren.
7. Folgende Checks ausführen, sofern vom PR betroffen:
   - `npm run typecheck`
   - `npm test`
   - `npm run build`
   - `npm run test:backend`
   - Demo typecheck/build
   - Consumer-/Package-Tests
   - Deployment-/Docker-Checks
8. Keine Secrets, privaten TURN-Schlüssel oder Zugangstokens committen.
9. Keine ungetestete Funktion als fertig markieren.
10. Bei API-Änderungen Migrationshinweise und Kompatibilitätstests ergänzen.

### Definition of Done je Feature

Ein Feature ist erst fertig, wenn:
- öffentlicher Vertrag und Typen dokumentiert sind;
- Modul optional aktivierbar ist, sofern es kein Core-Bestandteil ist;
- Tests Erfolg, Fehler, Grenzwerte, Parallelität und Cleanup abdecken;
- Ressourcen deterministisch freigegeben werden;
- Browser-/Plattformgrenzen dokumentiert sind;
- Beispielverwendung tatsächlich funktioniert;
- README und Statusdokumente stimmen;
- erforderliche CI-Prüfungen erfolgreich sind.

---

## 22. Nicht-Ziele und technische Grenzen

- Kein obligatorischer dauerhaft laufender GameLink-Server.
- Kein serverseitiger Zwang für lokale Speicherung, lokale GameTools oder direkte P2P-Verbindungen.
- Keine Garantie, dass WebRTC in jedem Netzwerk direkt verbinden kann.
- QR ist ein manueller Signalingtransport, kein NAT-/Firewall-Bypass und keine Identitätsauthentifizierung.
- STUN garantiert keine Verbindung; TURN kann erforderlich sein.
- Ein P2P-Host ist keine vertrauenswürdige Instanz gegen einen böswilligen Host.
- Clientseitige Validierung ist kein Anti-Cheat.
- Globale Ranglisten, dauerhafte Konten, zentrale Matchsuche und vertrauenswürdige Turnierergebnisse benötigen einen vertrauenswürdigen Dienst.
- Browser können Hintergrundtabs drosseln oder einfrieren; GameLink garantiert keinen permanenten Hintergrundprozess.
- Native Engines gelten erst nach eigenem Adapter, Beispiel und Conformance-Tests als unterstützt.
- GameLink implementiert nicht die individuellen Regeln, Physik, Darstellung oder Ökonomie eines Spiels.

---

## 23. Langfristige Definition des Projekterfolgs

GameLink.js erfüllt das Ziel eines universellen Multiplayer- und Game-Backend-SDKs, wenn:

- ein Entwickler es in einer einfachen HTML-Datei ohne Framework einbinden kann;
- lokale Speicherung und lokale GameTools ohne Server funktionieren;
- zwei oder mehr Geräte über P2P-Räume verbinden können, sofern der Netzwerkpfad dies erlaubt;
- Räume, Spieler, Lobby, Chat und Synchronisierung eine konsistente API besitzen;
- häufige Echtzeitdaten verlusttolerant und zuverlässige Spielaktionen nachvollziehbar übertragen werden;
- optionale Module unabhängig aktiviert und getestet werden;
- Backend-Funktionen nur bei Bedarf verwendet werden;
- globale/kompetitive Daten serverseitig autorisiert sind;
- Browser und spätere native Adapter dieselben Protokoll- und Conformance-Regeln erfüllen;
- Entwickler Fehler diagnostizieren, Daten exportieren und Sessions zuverlässig beenden können;
- eine stabile, dokumentierte und getestete 1.0 veröffentlicht ist.


### Aktueller Adapter-Fortschritt (15.12.2026)

- [x] Browser-/Worker-Adapter mit Clock, sicherer Zufallsquelle, WebCrypto und IndexedDB-Integration.
- [x] WebRTC-Bridge: Eine von der Anwendung ausgehandelte `PeerConnection` kann als `PlatformTransportConnection` verwendet werden.
- [x] Die Bridge bildet Reliable/Unreliable, Sender-ID, Byte-Payloads, Verbindungsstatus und Cleanup ab.
- [x] Peer-Erstellung und Offer/Answer-Signaling über `createSignalingWebRTCTransportAdapter()` in den weiterhin optionalen Transport-Lifecycle integrieren; vollständige Player-/Lobby-Orchestrierung bleibt offen.
- [ ] Node-Transportadapter und gemeinsame Adapter-Conformance-Suite ergänzen.
- [ ] Plattformübergreifende Fehler-, Abbruch- und Backpressure-Verträge testen.


### Transport-backed Room-Lifecycle (15.12.2026)

- [x] `TransportRoom` connects peers through an injected `PlatformTransportAdapter`.
- [x] Membership limits, duplicate prevention, join/ready/state/leave events and graceful cleanup.
- [x] Room-scoped message framing, sender/delivery validation, direct send and partial-failure broadcast.
- [x] Versionierte QR-/Text-Pairing-Payloads, Room-Invite-Links, authentifizierte Room Discovery, Invite-only Admission und optionaler WebSocket-Signalingtransport sind vorhanden; High-Level-Lobby, Invite-Widerruf/Rotation, Einmalverbrauch und Host-Migration bleiben offen.
- [x] Opt-in reconnect policy integrated with room membership and peer replacement; application-level state resynchronization remains required.


### Validated QR Pairing Payloads (15.12.2026)

- [x] Shared versioned offer/answer invite schema.
- [x] Player-ID and signal-role validation.
- [x] Payload size limits and five-minute default expiry.
- [x] QR demo uses the shared parser/serializer instead of a private envelope.
- [ ] Optional one-time invitation authentication/consumption must be backed by an explicit trusted service or a separately designed peer challenge; QR alone is not identity proof.
- [x] Authentifizierte Room Discovery, Invite-only Admission und automatischer optionaler WebSocket-Signalingtransport sind vorhanden; eine fertige Join-Seite und High-Level-Lobby bleiben offen.


### TransportRoom reconnect (15.12.2026)

- [x] Opt-in reconnect policy on `TransportRoom`, disabled by default.
- [x] Bounded exponential backoff and maximum-attempt handling.
- [x] Retain room membership during retries; emit reconnecting/reconnected/failed events.
- [x] Cancel pending retries when a peer is removed or the room closes.
- [ ] Application-level state/snapshot resynchronization after transport replacement.


### Player presence lifecycle (16.12.2026)

- [x] Add an optional RoomSession layer over an existing TransportRoom; it starts no server and owns no signaling.
- [x] Track remote join/leave and connection/reconnection status independently of WebRTC.
- [x] Exchange bounded display-name and ready-state presence using reliable room messages.
- [x] Expose player snapshots and local presence update events.
- [x] Keep player identity, authentication, admission and authority application-owned.
- [ ] Add host/guest roles, team assignment, lobby configuration and start/pause transitions in a separate Lobby layer.


### Host-coordinated Lobby (16.12.2026)

- [x] Add an optional Lobby layer over RoomSession/TransportRoom; no server is required.
- [x] Host-coordinated snapshots for lobby configuration, team rosters and waiting/running/paused phases.
- [x] Host-only configuration/team/start/pause/resume/reset operations.
- [x] Require minimum player count and connected/ready presence before start.
- [x] Bound JSON configuration size and team count; validate incoming snapshots and monotonic revisions.
- [ ] Add robust host migration/host-loss recovery and optional authenticated control-plane policies.
- [ ] Add a browser join-page example and end-to-end multi-device lobby tests.


### Phase 2 — Transport CRDT recovery

- MeshCrdtSync supports TransportRoom and publishes a full snapshot on peer readiness, including replacement connections. Offline peers are excluded from delta publication. Regression coverage added; CI verification pending.
- Remaining: bidirectional recovery integration tests, persistent synchronization and high-level sync API.


### Phase 2 execution checklist

- [x] Transport snapshot recovery (PR #57, main CI passed).
- [x] Durable transport synchronization (PR #58, PR CI passed; main CI pending).
- [ ] Verify combined-state validation and repeated bidirectional recovery (regression tests added).
- [ ] Persistence failure and shutdown tests; replica isolation.
- [ ] High-level typed sync API integrated with ManagedRoom.
- [ ] Bounded publication queues, delta efficiency and backpressure.
- [ ] Additional CRDT conflict semantics and convergence tests.
- [ ] Bounded self-healing coordination and security validation.
- [ ] Multi-peer integration, documentation and final main CI.

- [ ] ManagedRoom.createSync and leaveAsync: implementation and durable reopen regression test added; CI pending. Counter/set API only; additional types remain open.

### Verification update

- Phase 1 post-merge CI run 52507606344 completed successfully. Supersedes PR #56.
- Phase 2: coalesced queued delta publications; burst regression test passed in PR #61 CI run 52551990597 before conflict resolution.

- [ ] Logical-clock LWW register primitive and convergence tests added; mesh snapshot/delta integration and maps remain open.
