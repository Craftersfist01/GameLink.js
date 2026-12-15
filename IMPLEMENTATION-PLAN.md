# GameLink.js – Implementierungsplan

> **Ziel:** Eine web-first, plattformübergreifende GameLink-Bibliothek für Spiele, Webapps und einfache HTML-Seiten. Dieselbe öffentliche API und dasselbe versionierte Protokoll sollen auf möglichst vielen Plattformen funktionieren. Plattformabhängige Funktionen werden über Adapter bereitgestellt.
>
> **Grundprinzip:** Standardmäßig lokal und Peer-to-Peer. Ein dauerhaft laufender Server ist keine Voraussetzung. Ein Backend bleibt eine ausdrücklich optionale Erweiterung.

## 1. Zielbild und Unterstützungsstufen

| Plattform | Ziel | Integrationsweg |
| --- | --- | --- |
| Normales HTML + JavaScript | Primär, ohne Framework oder Bundler | Standalone-IIFE-Datei per `<script>` |
| JavaScript / TypeScript | Primär | ESM-/npm-Paket |
| React, Vue, Svelte und andere Webframeworks | Primär | Framework-unabhängige Core-API |
| Browserbasierte Spiele/Engines | Primär, soweit Browser-APIs vorhanden sind | Web-Adapter |
| Node.js | Ergänzend | Server-/Backend-Module; Browserfunktionen nur bei vorhandener Laufzeitunterstützung |
| Godot | Geplant | GDScript-/Native-Adapter oder klar definierte Bridge |
| Unity | Geplant | C#-Adapter |
| Unreal Engine | Geplant | C++-Adapter bzw. Plugin |
| Weitere native Apps | Langfristiges Ziel | Adapter für Speicher, Transport, Kryptografie und Lifecycle |

**Wichtig:** „Plattformübergreifend“ bedeutet nicht, dass Browser-Code unverändert in jeder Engine läuft. Die API-Verträge, Datenformate und Protokollregeln sollen übereinstimmen. Die jeweilige Plattform erhält eine passende Implementierung.

## 2. Architekturregeln

1. **Core vor Plattform:** Datenmodelle, IDs, Serialisierung, Validierung, CRDT-Regeln und Protokollverträge dürfen nicht von DOM, IndexedDB oder Node.js abhängen.
2. **Adapter statt Laufzeit-Tricks:** Browser-, Node- und Native-Funktionen werden über explizite Schnittstellen angebunden.
3. **Capability-Erkennung:** Adapter melden unterstützte Funktionen. Nicht unterstützte Funktionen liefern verständliche Fehler statt stiller Ersatzimplementierungen.
4. **Local-first:** Lokale Speicherung und direkte Peer-Verbindungen funktionieren ohne GameLink-Backend.
5. **Backend optional:** Signaling-Server, Autorität, Presence, TURN-Vermittlung und zentrale Dienste sind optionale Komponenten.
6. **Sicherheit bleibt explizit:** Ein Peer ist nicht automatisch vertrauenswürdig. Signaturen, Authentifizierung und Autorität müssen bewusst konfiguriert werden.
7. **Kompatibilität testen:** Gemeinsame Testvektoren prüfen Protokoll, Serialisierung, CRDT-Merges und Fehlerfälle auf allen Adaptern.

## 3. Umsetzungsphasen

Status-Legende: `[x]` umgesetzt bzw. dokumentiert, `[ ]` offen. Ein Haken bedeutet nicht automatisch, dass der neueste Stand bereits durch CI bestätigt wurde.

### Phase 0 – Bestehenden Stand absichern

- [x] Local-first-/P2P-Grundprinzip dokumentieren.
- [x] Optionale Backend-Komponenten und ihre Grenzen dokumentieren.
- [x] Persistente CRDT-Synchronisierung mit dauerhaftem Abschluss (`flush`) ergänzen.
- [x] Tests für das Verhalten der persistenten Synchronisierung ergänzen.
- [x] Den aktuellen PR-Stand vollständig durch CI laufen lassen (CI #268 erfolgreich: Typecheck, Unit-Tests, Paket-/HTML-Consumer inklusive SDK-Exports, Backend-Integration, Demo, beide Docker-Images und Deployment-Validierung).
- [ ] Browser-Tests auf mindestens Chromium und Firefox ergänzen.
- [ ] Tests für IndexedDB-Upgrades, Browser-Neustart und abgebrochene Schreibvorgänge ergänzen.
- [ ] Sicherheitsgrenzen und öffentliche API auf widersprüchliche Dokumentation prüfen.

**Abnahmekriterien:** Bestehende Funktionen sind reproduzierbar getestet; Persistenz meldet Erfolg erst nach bestätigtem Schreiben; Browser- und Backend-Code lassen sich getrennt prüfen.

### Phase 1 – Web-Paket und einfaches HTML stabilisieren

- [x] ESM-, CommonJS- und IIFE-Build in der Build-Konfiguration vorsehen.
- [x] Globales Browser-Bundle unter `window.GameLink` vorsehen.
- [x] Paket-Metadaten für Browser-Bundles und den Global-Build ergänzen.
- [x] `prepare`-Skript für Installation aus Git-Quellen ergänzen.
- [x] Backend-Laufzeitpakete aus den normalen Produktionsabhängigkeiten des Browser-Pakets herausnehmen.
- [x] Player-authentifizierten Replica-Lease-Client mit Heartbeat und explizitem Unregister ergänzen.
- [x] Backend-only Helper für vertrauenswürdige Synchronisierungs- und Watermark-Endpunkte ergänzen.
- [x] Verifier-State um aktive Manifest-Public-Keys ergänzen und Restore nach Neustart testen.
- [x] Authentifizierten HTTP-/SSE-Client für Abruf, Veröffentlichung und Widerruf von Key-Manifests ergänzen.
- [x] Installations- und HTML-Beispiel dokumentieren.
- [x] Den HTML-Beispielpfad nach einem echten lokalen Paketinstallations- und Build-Test verifizieren.
- [x] Automatisierten Consumer-Test ergänzen: ESM-/CommonJS-Importe, IIFE-Global und npm-Pack-Inhalt prüfen.
- [ ] Paket mit `npm pack` prüfen: enthaltene Dateien, Typdefinitionen, Exports und Dateigrößen.
- [ ] npm-Veröffentlichung vorbereiten, sobald API und Paketname freigegeben sind.
- [ ] Versionierung, Changelog und Release-Tags festlegen.

**Abnahmekriterien:** Ein einfaches HTML-Projekt kann GameLink ohne Framework und ohne eigenen Build-Schritt verwenden. Ein TypeScript-Projekt kann das Paket regulär importieren. Ein sauberer Consumer-Test läuft in CI.

### Phase 2 – Plattformunabhängige Verträge extrahieren

- [ ] Tatsächliche Browser-/Node-Abhängigkeiten im Quellcode inventarisieren.
- [ ] Interfaces für `StorageAdapter`, `PeerTransport`, `CryptoProvider`, `Clock` und Lifecycle definieren.
- [ ] Direkte Zugriffe auf `indexedDB`, `RTCPeerConnection`, `WebCrypto`, `window` und `document` aus plattformneutralen Modulen entfernen.
- [ ] Browserimplementierungen als eigene Adapter strukturieren.
- [ ] Memory-Storage als einfache, überall nutzbare Referenzimplementierung behalten.
- [ ] Capability-Modell definieren, z. B. persistenter Speicher, Peer-Transport, Signaturen und Hintergrundbetrieb.
- [ ] Einheitliche Fehlercodes und Ressourcenfreigabe definieren.
- [ ] API-Kompatibilität sicherstellen und bestehende Nutzer nicht ohne Migrationspfad brechen.

**Abnahmekriterien:** Der plattformneutrale Core kann in einer Laufzeit ohne DOM und ohne IndexedDB importiert und getestet werden. Fehlende Plattformfähigkeiten werden klar gemeldet.

### Phase 3 – Transport- und Speicheradapter für Web und Node

- [ ] Browser-IndexedDB-Adapter an das neue Storage-Interface anbinden.
- [ ] Memory-Adapter als Referenz für Adapter-Conformance-Tests verwenden.
- [ ] WebRTC-Transport aus dem plattformneutralen Code herauslösen.
- [ ] Signaling als austauschbare Strategie gestalten: QR/manueller Austausch, eigener WebSocket-Server oder anderer Signaling-Dienst.
- [ ] Optionalen Node-Transport nur dort anbieten, wo er technisch sinnvoll und getestet ist.
- [ ] Reconnect, Reliable-Outbox und Backpressure gegen das Transport-Interface testen.
- [ ] Tests für Verbindungsabbruch, verspätete Nachrichten, Duplikate und Wiederverbindung ergänzen.

**Abnahmekriterien:** Der Core ist nicht an WebRTC gebunden. Die WebRTC-Implementierung erfüllt die gleichen Transportverträge wie künftige Adapter.

### Phase 4 – Gemeinsame Protokoll- und Kompatibilitätstests

- [ ] Versionierte JSON-Testvektoren für Nachrichten, Signale und Snapshots anlegen.
- [ ] Testvektoren für G-Counter und OR-Set erstellen.
- [ ] Reihenfolgeunabhängigkeit, Duplikate und wiederholte Merges testen.
- [ ] Grenzwerte für Nachrichtengrößen, ungültige Daten und unbekannte Versionen festlegen.
- [ ] Signaturformate und Schlüsselcodierung plattformübergreifend spezifizieren.
- [ ] Adapter-Conformance-Suite veröffentlichen.
- [ ] Kompatibilität zwischen mindestens zwei unterschiedlichen Implementierungen automatisiert testen.

**Abnahmekriterien:** Unterschiedliche Plattformadapter erzeugen und lesen dieselben Protokolldaten und kommen bei denselben CRDT-Eingaben zum gleichen Ergebnis.

### Phase 5 – Native Plattformadapter

Die nativen Adapter beginnen erst, wenn die Verträge aus Phase 2 bis 4 stabil sind.

#### Godot
- [ ] Entscheiden, ob zuerst eine GDScript-Bridge oder ein natives Plugin sinnvoll ist.
- [ ] Speicher- und Transportadapter implementieren.
- [ ] Beispielprojekt mit zwei lokalen Test-Peers bereitstellen.
- [ ] Protokoll- und CRDT-Testvektoren ausführen.

#### Unity
- [ ] C#-API für dieselben Core-Verträge entwerfen.
- [ ] Speicheradapter und Transportadapter implementieren.
- [ ] Unity-Beispielprojekt mit zwei verbundenen Clients erstellen.
- [ ] Lifecycle, App-Pause und Netzwerkwechsel testen.

#### Unreal Engine
- [ ] C++-Modul-/Plugin-Grenzen festlegen.
- [ ] Speicher- und Transportadapter implementieren.
- [ ] Beispielprojekt mit zwei Clients erstellen.
- [ ] Plattform-Builds und Protokolltests ergänzen.

**Abnahmekriterien je Engine:** Ein echtes Beispielprojekt kann Daten lokal speichern, zwei Instanzen verbinden und dieselben Protokoll- und CRDT-Tests bestehen. Erst dann wird die Engine als unterstützt beworben.

### Phase 6 – Backend als optionale Erweiterung härten

- [x] SignalingHub und optionale Backend-Grundbausteine vorhanden.
- [x] PostgreSQL-/Redis-Integrationen im Referenzbackend vorhanden.
- [x] Backend-Deployment-Dokumentation vorhanden.
- [ ] Core-Import und Browser-Bundle dürfen keine Serverlaufzeit voraussetzen.
- [ ] Backend-Features als klar getrennte Exports oder separates Paket strukturieren.
- [ ] Authentifizierung, Autorisierung, Rate Limits und Secrets weiter prüfen.
- [ ] Deployment-, Backup- und Restore-Prozesse real testen.
- [ ] Single-Server- und Multi-Server-Betrieb getrennt dokumentieren.
- [ ] TURN-Fallback und restriktive NAT-Szenarien auf echten Netzen testen.

**Abnahmekriterien:** Ein Spiel kann vollständig ohne Backend laufen. Wer zentrale Autorität oder serverbasiertes Signaling benötigt, kann diese Funktionen gezielt hinzufügen.

### Phase 7 – Release und langfristige Wartung

- [ ] API-Stabilitätsregeln und Deprecation-Prozess definieren.
- [ ] Semantische Versionierung einführen.
- [ ] Dokumentation pro Plattform mit klarer Support-Matrix veröffentlichen.
- [ ] Minimalbeispiele für HTML, TypeScript, Godot, Unity und Unreal pflegen.
- [ ] CI-Matrix für unterstützte Laufzeiten und Plattformadapter aufbauen.
- [ ] Security-Policy, Fehlerberichte und Release-Prozess veröffentlichen.
- [ ] Erst nach erfüllten Abnahmekriterien eine stabile 1.0 veröffentlichen.

## 4. Priorisierung

Die Reihenfolge ist bewusst gewählt:

1. **Zuerst Web und pures HTML zuverlässig machen.** Das ist das Hauptziel und liefert eine nutzbare Bibliothek.
2. **Dann Core und Adapter trennen.** Ohne diese Trennung würde jede native Plattform eine zweite, schwer wartbare Implementierung erzwingen.
3. **Danach Protokolltests stabilisieren.** Sie verhindern, dass Plattformen inkompatibel werden.
4. **Erst dann native Engines anbinden.** So wird nicht dieselbe Logik mehrfach neu entwickelt.
5. **Backend unabhängig halten.** Serverfunktionen erweitern das System, sind aber keine Pflichtkomponente.

## 5. Nicht-Ziele

- Kein obligatorischer dauerhaft laufender GameLink-Server.
- Kein serverseitiger Zwang für lokale Speicherung oder direkte Peer-Verbindungen.
- Keine Behauptung, dass jede Plattform alle Browserfunktionen unterstützt.
- Keine native Engine als „unterstützt“ deklarieren, bevor ein lauffähiges Beispiel und automatisierte Tests existieren.
- Keine eigene Implementierung der Spielregeln für jede Plattform, wenn sie als plattformneutrale Logik formuliert werden können.

## 6. Definition von „fertig“

GameLink.js gilt erst dann als plattformübergreifend belastbar, wenn:

- die Web-/HTML-Integration ohne Framework funktioniert;
- der Core ohne Browserglobals importierbar ist;
- Speicher und Transport austauschbar sind;
- alle Adapter dieselben Protokoll- und CRDT-Testvektoren bestehen;
- native Plattformen eigene lauffähige Beispiele und CI-Prüfungen haben;
- Serverdienste vollständig optional bleiben;
- Supportumfang und bekannte Einschränkungen offen dokumentiert sind.
