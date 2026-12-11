# GameLink.js — vollständiger Implementierungs- und Produktionsplan

Stand: 11. Dezember 2026. Basis: main nach Merge von PR #14 (294a5db).

Dieser Plan trennt implementierte Repository-Funktionen von offenen Entwicklungsaufgaben und Arbeiten, die nur in einer realen Zielumgebung abgeschlossen werden können. Ein grüner CI-Lauf ist kein Produktionsnachweis.

## Zielarchitektur

- Browser-SDK: lokale Daten, Peer-Transport, Reconnect, optionale CRDTs und typisierte Clients.
- Signaling-Backend: Authentifizierung, Raumaufnahme, Presence und WebRTC-Signalisierung.
- Autoritative API: vertrauenswürdige Regeln, serialisierte Aktionen, Idempotenz, Versionskontrolle und PostgreSQL-Persistenz.
- Live-Transport: authentifizierte Abonnements; Redis verteilt Benachrichtigungen zwischen Backend-Instanzen.
- Betrieb: TLS/WSS, TURN, Backups, Monitoring, Last- und Wiederherstellungstests.

PostgreSQL bleibt die dauerhafte Wahrheit für autoritative Spielzustände. Redis Pub/Sub ist ein flüchtiger Benachrichtigungskanal, kein Nachrichtenjournal. Nach jedem Reconnect muss der Client einen aktuellen Snapshot abrufen. Eine Push-Nachricht allein beweist keine dauerhafte Zustandsvollständigkeit.

## Statusübersicht

| Bereich | Status | Nächster Abschlussnachweis |
|---|---|---|
| Core, lokale Datenbank und WebRTC | Weitgehend implementiert | Browser-/Geräteintegration und Migrationstests |
| Autoritatives Backend | Implementiert | Security- und Betriebsvalidierung |
| TURN | Credential-Erzeugung implementiert | Coturn real betreiben und NAT testen |
| Redis Multi-Instance Signaling | Implementiert | Cluster-Ausfall- und Lasttests |
| Autoritative Live-Snapshots | Implementierung in diesem Branch | PostgreSQL-Integration und Redis-Cluster-CI |
| CRDT Replica Stability | Offen | Membership-Leases, ACK-Watermarks, sichere Tombstones |
| Produktionsdeployment | Offen | TLS, Docker, Reverse Proxy, Backup/Restore |
| Security/Observability | Teilweise/offen | Threat Model, Audit, Metriken, Alerts |
| Release 1.0 | Offen | Browsermatrix, API-Stabilität, Paketveröffentlichung |

## Phase 1 — Core und Architektur

Bereits vorhanden: typisierte Events, Memory- und IndexedDB-Adapter, Collections, Transaktionen, Migrationen, WebRTC PeerConnection, Reliable/Unreliable DataChannels, ACKs, begrenzte Retries, Room, StateSync, ReconnectManager, ReliableOutbox und CRDT Mesh.

Noch erforderlich:
1. IndexedDB-Integrationstests in echten Browsern.
2. Upgrade-/Migration-Fixtures einschließlich Abbruch und konkurrierender Tabs.
3. Browsermatrix Chromium, Firefox, Safari und iPadOS Safari.
4. Bundle-Größe und API-Kompatibilität als CI-Bericht.

Abnahme: kein Datenverlust bei getesteten Migrationen; Lifecycle/close bleibt idempotent; alle Queues und Payloads sind begrenzt.

## Phase 2 — Autoritatives Backend

Bereits vorhanden: AuthoritativeRoom mit serialisierten Reducer-Aufrufen, Autorisierung, Versionsprüfung und Idempotenz; PostgreSQL-Snapshots und Advisory Locks; authentifizierte Snapshot- und Operations-Endpunkte; AuthoritativeClient; Redis Multi-Instance Signaling.

Noch erforderlich:
1. API-Fehlercodes als stabile öffentliche Typen dokumentieren.
2. Token-Rotation, Widerruf und Audience-/Game-/Room-Bindung spezifizieren.
3. Autorisierungsprüfungen für Snapshot-Lesezugriffe und Raumrollen vervollständigen.
4. Idempotenz-Retention und Verhalten nach Ablauf dokumentieren und testen.
5. PostgreSQL Migrationen, Connection-Pool-Grenzen und Restore-Verfahren testen.

Abnahme: parallele Aktionen über mehrere Instanzen bleiben serialisiert; Replay ändert den Zustand nicht erneut; nicht berechtigte Spieler erhalten keinen Zustand.

## Phase 3 — TURN und WebRTC

Bereits vorhanden: Coturn REST HMAC-SHA1 Credentials, Ablaufzeit und Konfigurationsvorlage.

Noch erforderlich:
1. Coturn auf einer echten VM/Cloud-Instanz installieren.
2. UDP/TCP Listener- und Relay-Portbereiche konfigurieren.
3. Firewall, NAT, öffentliche IP und DNS korrekt einrichten.
4. TLS-Zertifikate für turns:-Endpunkte bereitstellen.
5. Externe Erreichbarkeit mit getrennten Mobilfunk-/WLAN-Netzen testen.
6. Restriktive NATs, IPv4/IPv6 und TURN-Fallback dokumentieren.

Abnahme: erfolgreiche Verbindung mit TURN-Relay aus mindestens zwei externen Netzen; Credentials laufen erwartungsgemäß ab; Shared Secret bleibt serverseitig.

## Phase 4 — Multi-Instance Backend

Bereits vorhanden: Redis Raum-Mitgliedschaften, Server-Leases, Presence, Signaling Relay und verteilte IP Rate Limits.

Noch erforderlich:
1. Redis TLS/Auth und Netzwerkisolation konfigurieren.
2. Redis-Neustart, Netzpartition und verlorene Pub/Sub-Nachrichten testen.
3. Server-Lease Ablauf und stale-membership Cleanup unter Last prüfen.
4. Backpressure und maximale Fan-out-Größe definieren.
5. Lasttests mit mehreren Instanzen und mehreren Räumen.

Abnahme: Signaling wird zwischen gesunden Instanzen korrekt geroutet; Redis-Ausfall ist kontrolliert und führt nicht zu falschen Erfolgszusagen.

## Phase 5 — Autoritative Live-Synchronisierung

Zielprotokoll:
- Initialer vollständiger Snapshot mit monotoner Version.
- Push eines neuen Snapshots nach jeder erfolgreich persistierten Aktion.
- Aktionen bleiben HTTP POST mit operationId und optionalem expectedVersion.
- Client ignoriert doppelte und ältere Versionen.
- Reconnect liefert einen frischen Snapshot; Redis Pub/Sub wird nicht als Historie behandelt.

Implementierung in diesem Branch:
1. Authentifizierter SSE-Endpunkt GET /api/games/:gameId/rooms/:roomId/events.
2. Initialer Snapshot beim Abonnieren.
3. Lokaler Fan-out nach erfolgreicher PostgreSQL-Commit-Operation.
4. Redis-Veröffentlichung für Subscriber auf anderen Backend-Instanzen.
5. AuthoritativeClient.subscribe() mit Bearer-Token, Abort/Dispose, Versionsfilter und begrenztem Reconnect-Backoff.
6. README und Projektkontext aktualisieren.

Noch offen nach diesem Slice:
1. SSE Heartbeats und explizite Limits für Subscriber pro Spieler/Raum/Instanz.
2. Authentifizierungs- und Berechtigungsprüfung während langer Streams; Token-Ablauf und Reauth-Verhalten.
3. Redis Pub/Sub Fehler-/Ausfallstrategie mit garantierter Recovery über Snapshot.
4. Browser- und Proxy-Tests für Streaming, Tab-Suspendierung und iOS Safari.
5. Optional Delta-Protokoll erst nach Messung; vollständige Snapshots sind zunächst einfacher und sicherer.

Abnahme: zwei Clients auf unterschiedlichen Instanzen erhalten nach persistierter Aktion dieselbe Version; Disconnect/Reconnect stellt Zustand aus PostgreSQL wieder her; Push-Ausfall verursacht keinen inkonsistenten Endzustand.

## Phase 6 — CRDT Replikationsverwaltung

Bereits vorhanden: G-Counter, OR-Set, Mesh Gossip, persistente CRDT-Snapshots und manuelle Tombstone-Komprimierung.

Noch erforderlich:
1. Serverseitige Replica Registry mit stabiler Replica-ID und authentifizierter Zuordnung.
2. Replica Heartbeats/Leases und explizite Regeln für Offline-/Wiederkehrfenster.
3. Pro Replica bestätigte Actor-Sequenzen und monotone ACK-Watermarks.
4. Stable Vector nur aus allen Replicas berechnen, die gemäß Retention-Regel wieder beitreten dürfen.
5. Tombstones erst nach kausaler Stabilität komprimieren.
6. Veraltete Replicas nach definierter Frist aus Membership entfernen; bei späterer Rückkehr Full Snapshot erzwingen.
7. Property-/Fuzz-Tests für verspätete Adds, doppelte Deltas, Reordering und Replica-Restore.

Wichtig: Ein Timeout allein beweist nicht, dass eine Replica nie wiederkehrt. Tombstone-Bereinigung benötigt eine klare Rejoin-Policy. Scores, Währung, Turn-Reihenfolge und Gewinner bleiben autoritative Domänendaten und sind keine automatisch geeigneten CRDTs.

Abnahme: kein gelöschter OR-Set-Eintrag taucht nach verspäteter Replikation wieder auf; Recovery nach Replica-Verlust funktioniert reproduzierbar.

## Phase 7 — Sicherheit

Noch erforderlich:
1. Threat Model für Browser, Peer, Signaling, HTTP API, Redis, PostgreSQL und TURN.
2. Token mit Audience, Issuer, Ablaufzeit, Room/Game Scope und Widerrufsstrategie.
3. Raumrollen: Owner/Host/Player/Spectator und explizite Rechte.
4. Replay-/Idempotenzfenster und Rate Limits für HTTP- und Live-Verbindungen.
5. Limits für Streams, Fan-out, Verbindungslaufzeit und Datenrate.
6. Redis TLS/Auth, least privilege und Secret Rotation.
7. Dependency Audit/SBOM und automatisierte Updates.
8. Externe Penetrationsprüfung vor öffentlichem Betrieb.

Abnahme: dokumentierte Security-Tests für Spoofing, Replay, Room-ID Enumeration, Ressourcenerschöpfung und unautorisierte Snapshot-Abfragen.

## Phase 8 — Deployment und Betrieb

Noch erforderlich:
1. Dockerfile und Compose für Backend, PostgreSQL, Redis und optional Coturn.
2. Reverse Proxy mit HTTPS/WSS und SSE ohne Buffering.
3. Secrets ausschließlich über Secret Store/Umgebungsvariablen.
4. PostgreSQL automatisierte Backups, Aufbewahrung und Restore-Probe.
5. Redis Betriebs-/Recovery-Konzept.
6. Strukturierte Logs mit Request-/Room-/Operation-ID, ohne Tokens oder vertrauliche Payloads.
7. Metriken: aktive Streams, Spieler, Räume, Action-Latenz, Version-Konflikte, Redis/Postgres Fehler und Reconnects.
8. Alerts und Kapazitätsgrenzen.
9. Runbooks für Ausfall, Rollback, Datenbankrestore und Secret-Rotation.

Abnahme: Restore-Test aus Backup; dokumentierter Rollback; definierte SLOs und Alarme.

## Phase 9 — Tests und Release

Noch erforderlich:
1. Unit-, Backend-, PostgreSQL-, Redis- und Browserintegrationstests.
2. Multi-Instance Live-Sync und Redis-Failure-Tests.
3. Fault Injection: Latenz, Jitter, Paketverlust, Disconnect, Duplicate und Reorder.
4. Echte Android- und iOS-Geräte sowie verschiedene WLAN-/Mobilfunknetze.
5. Langzeit- und Lasttests mit Ziel-Spielerzahlen.
6. Vollständige API-/Security-Dokumentation und Beispiele.
7. SemVer, Changelog, Lizenz-/Paketprüfung und npm Release.
8. Erst nach bestandener Matrix stabile 1.0 API zusagen.

## Empfohlene Arbeitsreihenfolge

1. Live-Sync Branch: Code, Tests, Typecheck, Backend-Integration, CI.
2. CRDT Replica Registry und sichere Stability Watermarks.
3. Docker/Reverse Proxy/Deployment einschließlich SSE Streaming.
4. Coturn produktiv bereitstellen und externe NAT-Tests.
5. Security Review und Restore-/Failure-Tests.
6. Monitoring, Backups und Kapazitätsplanung.
7. Geräte-/Browsermatrix, Lasttests und Langzeittests.
8. Release Candidate, Dokumentation und 1.0.

## Produktionsfreigabe

GameLink.js darf erst als produktionsbereit bezeichnet werden, wenn die realen Infrastruktur-, Security-, Recovery-, Geräte- und Lasttests erfolgreich abgeschlossen sind. Repository-Code und CI können diese Prüfungen vorbereiten, aber nicht stellvertretend durchführen.