# Multica-Connector für Claude

Mit diesem Connector steuert fl0w den Multica-Workspace `m2s` aus claude.ai im Browser und aus der Claude-App auf Android, auch im Sprachmodus. Es ist ein Remote-MCP-Server (Streamable HTTP, zustandslos) mit OAuth 2.1, PKCE und Dynamic Client Registration. Er läuft als LaunchAgent auf dem MacBook und ist über einen Cloudflare-Tunnel erreichbar. (MS-2400)

## Connector-URL

```
https://mcp.aetherapulse.io/mcp
```

## Einrichtung in claude.ai

1. claude.ai → Anpassungen → Konnektoren → „Konnektor hinzufügen“ → „Benutzerdefinierten Konnektor hinzufügen“.
2. Name `Multica`, MCP-Server-URL wie oben, dann „Weiter“. Die Vorgaben „Jetzt anmelden“ und „Automatisch registrieren“ bleiben stehen, dann „Hinzufügen“.
3. „Verbinden“ öffnet die Login-Seite des Connectors. Dort muss als Ziel `claude.ai` stehen. „Login-Code an i***@model2star.com senden“ antippen, den sechsstelligen Code aus der Multica-Mail eingeben und „Anmelden und verbinden“ antippen.
4. Unter Tool-Berechtigungen dürfen die fünf Lese-Werkzeuge immer laufen. Die neun schreibenden Werkzeuge fragen nach einer Genehmigung.

Die Android-App übernimmt den Connector automatisch aus dem Konto.

## Werkzeuge

| Werkzeug | Zweck |
| --- | --- |
| `list_issues` | Issues filtern nach Projekt, Status, Zuständigem, Oberkarte (`parent`), Zeitraum (`days`) oder Suchbegriff (`query`). Ohne Status kommen die offenen, unter einer Oberkarte alle. Bis 100 je Seite, weiter mit `page`. Die Zahl ist die Gesamtzahl aus Multica. Wo eine Seitengrenze greift (Zeitraum über 100 Treffer, Suche 50), heißt es „mindestens“. |
| `get_issue` | Ein Issue mit Beschreibung, Oberkarte, Unterkarten und den letzten drei Kommentaren |
| `create_issue` | Issue anlegen (Projekt, Titel, Beschreibung, Zuständiger, Status, Priorität), dazu Oberkarte (`parent`, `stage`), Abhängigkeiten (`blocked_by`, `blocks`) und vorhandene Labels. Standard ist `backlog`. |
| `update_issue` | Titel, Beschreibung, Status, Zuständigen, Priorität, Labels, Oberkarte, Stufe oder Projekt ändern; nicht genannte Felder bleiben. Beschreibung ganz (`description`) oder an einer Stelle (`old_text`, `new_text`). Labels setzen (`labels`) oder einzeln (`add_labels`, `remove_labels`). `niemand` entfernt den Zuständigen, `parent: keine` die Oberkarte, `stage: 0` die Stufe. `project` verschiebt die Karte in ein anderes Projekt, ihre Unterkarten bleiben, wo sie sind. |
| `bulk_update_issues` | Status, Zuständigen und/oder Projekt für bis zu 50 Kennungen oder für alle offenen Unterkarten einer Oberkarte setzen |
| `archive_issue` | Versehentliche Karte abbrechen, auf Wunsch als Duplikat einer anderen. Gelöscht wird nichts. |
| `add_comment` | Kommentar als fl0w |
| `edit_comment` | Kommentar korrigieren: ganz (`text`) oder an einer Stelle (`old_text`, `new_text`). Ohne Kennung der jüngste Kommentar mit der Stelle bzw. der jüngste eigene. |
| `create_project` | Neues Projekt mit Name, Beschreibung und Status (Standard aktiv) |
| `update_project` | Projekt umbenennen, Beschreibung ersetzen, Status ändern oder archivieren (Status `cancelled`, Karten bleiben) |
| `get_project` | Projekt mit Beschreibung, Karten je Status und letzter Änderung |
| `system_status` | Daemon und Laufzeiten, arbeitende Agenten, Issues in Arbeit |
| `list_projects` | Projektnamen, aktive zuerst |
| `trello_pull` | Neue Karten und Änderungen vom gespiegelten Trello-Board holen (Projekt, optional eine Karte per Kennung oder Trello-Link). Ohne `apply` nur Vorschau, mit `apply: true` übernehmen. Neue Trello-Karten landen im Backlog ohne Zuständigen. |

Multica hat kein eigenes Feld für Abhängigkeiten. `blocked_by` und `blocks` tragen deshalb in die wartende Karte die Zeile „Wartet auf: MS-…“ ein und legen, wenn ein Agent zuständig ist, einen Wecker an, der ihn startet, sobald die Vorgängerkarte erledigt ist. Ohne Agenten bleibt es bei der Zeile. Eine wartende Karte mit Agent wird nicht auf `todo` angelegt, sonst liefe der Agent sofort los.

Alle Antworten sind kurze deutsche Sätze ohne IDs und ohne Markdown, damit sie sich gut vorlesen lassen. Projekte und Zuständige werden über ihren Namen gefunden, Issues über ihre Kennung (auch „ms 2400“). Ein `todo` mit einem Agenten als Zuständigem startet sofort einen Lauf, die Antwort sagt das dazu.

## Trello-Spiegelung (MS-3182)

Projekte aus `trello-sync.json` werden auf ein Trello-Board gespiegelt. Erstes Paar: Drifter 999 auf das Board „Drifter“ (`zTDfk3TC`). Weitere Paare kommen als Eintrag in diese Datei, danach `install.sh` erneut ausführen.

- **Multica nach Trello, automatisch:** Der LaunchAgent `com.fl0w.multica-trello-sync` hört auf die WebSocket-Ereignisse von Multica und bringt die betroffene Karte etwa drei Sekunden später auf Stand. Beim Start und alle 10 Minuten läuft zusätzlich ein voller Abgleich, der verpasste Ereignisse nachholt.
  - Titel als `MS-1234: Titel`, Beschreibung mit Fußzeile (Link zur Multica-Karte, Zuständiger), Priorität als Label `Priorität: …`, Fälligkeit (12:00 Berliner Zeit), Liste nach Status. Fehlende Listen und Labels legt der Sync an.
  - Status zu Liste: Backlog → Backlog, Zu erledigen → To-Do, In Arbeit → In Arbeit, Im Review → Review / Marketing, Erledigt → Erledigt, Blockiert → Blockiert. Die Liste „Ideen“ gehört zu keinem Status.
  - Kommentare, die nach dem Verknüpfen in Multica entstehen, erscheinen als Trello-Kommentar mit Autor und Berliner Zeit.
  - Abgebrochene, gelöschte oder aus dem Projekt verschobene Karten werden auf Trello archiviert.
  - Der Sync schreibt nur, was sich in Multica geändert hat. Eine Änderung auf Trello bleibt deshalb stehen, bis sie mit `trello_pull` geholt wird oder Multica dasselbe Feld ändert.
- **Trello nach Multica, nur auf Abruf:** `trello_pull` im Connector, nie automatisch. Erst Vorschau, dann übernehmen.
- Zuordnung Kennung zu Trello-Karte und die gespiegelten Kommentare: `~/.local/state/multica-trello-sync/sync.db`. Log: `sync.log` daneben.
- Zugang: Trello aus `~/.secrets/trello-crm.env` (Konto msx100), Multica mit dem Token des CLI-Profils `desktop-localhost-8080`. Beides wird bei jedem Zugriff gelesen, nichts liegt im Repo oder in der Plist.
- Neustart: `launchctl kickstart -k gui/$UID/com.fl0w.multica-trello-sync`

## Autopiloten nachholen (MS-3771)

Der Server startet einen geplanten Autopilot-Lauf nur bis fünf Minuten nach der Uhrzeit. War das Backend zu der Zeit nicht erreichbar (09.11.2026, 01:45 bis 07:05 UTC), fällt der Lauf aus, bei Wochen-Autopiloten also eine ganze Woche. Der LaunchAgent `com.fl0w.multica-autopilot-catchup` prüft alle 10 Minuten jeden aktiven Autopiloten: Liegt der nächste geplante Lauf 15 Minuten bis 24 Stunden zurück und gibt es seitdem keinen Lauf, startet er den Autopiloten einmal (Idempotency-Key je Trigger und Slot). Log: `~/.local/state/multica-autopilot-catchup/catchup.log`. Trockenlauf: `AUTOPILOT_CATCHUP_DRY_RUN=1 MULTICA_WORKSPACE_ID=… node src/autopilot-catchup-main.ts`.

## Beispielsätze

- „Was ist im Projekt CRM gerade offen?“
- „Welche Issues hat der Builder in den letzten drei Tagen bearbeitet?“
- „Such mir das Issue zum Promo-Postfach.“
- „Lies mir MS-2400 vor.“
- „Leg im Projekt Multica ein Issue an: Daemon-Log aufräumen, für den Builder, Status Backlog.“
- „Setz MS-2401 auf erledigt und schreib dazu: geprüft.“
- „Läuft der Daemon? Wer arbeitet gerade?“
- „Leg ein Projekt Website-Relaunch an und darin eine Karte Konzept mit den Unterkarten Texte und Design. Design wartet auf Texte.“
- „Setz alle offenen Unterkarten von MS-2700 auf abgebrochen.“
- „Wie steht das Projekt CRM?“
- „Was gibt es Neues auf Trello für Drifter 999?“

## Anmeldung und Sicherheit

- Ohne Token antwortet `/mcp` mit `401` und `WWW-Authenticate: Bearer resource_metadata=…`. Daran erkennt claude.ai, dass OAuth nötig ist.
- Der Login läuft über den Mail-Code von Multica. Die Seite schickt den Code nur an die fest eingestellte Adresse und nimmt keine andere an, kann also keine Multica-Konten anlegen. Nach dem Code muss die Multica-User-ID die von fl0w sein (`CONNECTOR_ALLOWED_USER_ID`).
- Die Multica-Sitzung aus diesem Login (30 Tage gültig) ist die Berechtigung, mit der die Werkzeuge arbeiten. Kommentare und Änderungen erscheinen deshalb in Multica als fl0w. Lehnt Multica die Sitzung ab, widerruft der Connector die Anmeldung, und Claude verlangt einen neuen Login.
- Eigene Tokens sind zufällig erzeugt und werden nur als SHA-256-Hash gespeichert: Access-Token 1 Stunde, Refresh-Token 30 Tage und rotierend, Code 10 Minuten und einmalig. „Trennen“ in claude.ai widerruft den Refresh-Token und damit sofort die ganze Anmeldung.
- Jede schreibende Aktion, jeder Login-Versuch und jeder Fehler landet in der Tabelle `audit` in `~/.local/state/multica-claude-connector/connector.db`.

## Erreichbarkeit

claude.ai ruft Connectoren aus dem Internet auf. Ein Cloud-Server kommt nicht in Frage, deshalb läuft ein Cloudflare-Tunnel (`multica-connector`, Zone `aetherapulse.io`) auf dem MacBook. Er leitet nur `https://mcp.aetherapulse.io` auf `127.0.0.1:8791` und verrät keine anderen Dienste des Macs. In claude.ai lautet die Connector-Adresse `https://mcp.aetherapulse.io/mcp`.

Bis 24.10.2026 lief der Connector über Tailscale Funnel. Am 22.10.2026 abends hat Tailscale den öffentlichen DNS-Eintrag von `macbook-air-von-fl0w.taildc41c0.ts.net` entfernt, obwohl die Konsole Funnel weiter als aktiv zeigte. Neu anmelden, Funnel umschalten und `tailscale funnel reset` mit Wiederherstellung holten ihn nicht zurück, und claude.ai meldete „Multica konnte nicht erreicht werden“.

Ein Wächter (`com.fl0w.multica-claude-connector-watchdog`, alle 5 Minuten) ruft `/mcp` über die öffentliche Adresse auf und meldet jeden Wechsel zwischen erreichbar und nicht erreichbar an den Alarm-Eingang (`multica-connector:nicht-erreichbar:mcp`); nur wenn der Eingang fehlt, direkt per Telegram (Secret `multiversemedia-alert-telegram`). Liegt beim Ausfall die 1-Minuten-Last über 3 × Kernzahl oder scheitert die eigene Internetprobe (`https://1.1.1.1/cdn-cgi/trace`), ist der Mac die Ursache: dann geht nur `mac-last:befund:multica-connector` in den Tagesdigest, und der nächste Lauf alarmiert, falls der Connector danach weiter fehlt (MS-4117).

## Betrieb

```bash
bash tools/claude-connector/launchd/install.sh   # installieren oder aktualisieren, idempotent
```

Das Skript kopiert den Code nach `~/.local/share/multica-claude-connector/app` (unabhängig vom Branch, der in `~/multica` ausgecheckt ist), schreibt den LaunchAgent `com.fl0w.multica-claude-connector` mit `KeepAlive`, startet ihn neu, legt den Tunnel samt DNS-Eintrag an (`com.cloudflared.multica-connector`), installiert den Wächter, entfernt die alten Funnel-Pfade und prüft lokal `/healthz` und öffentlich `401` auf `/mcp`.

- Log: `~/.local/state/multica-claude-connector/connector.log`, eine Zeile je Anfrage mit JSON-RPC-Methode, ohne Query-Strings.
- Neustart: `launchctl kickstart -k gui/$UID/com.fl0w.multica-claude-connector`
- Tunnel-Log: `~/.local/state/multica-claude-connector/tunnel.log`, Wächter-Log: `watchdog.log` daneben.
- Abschalten: `launchctl bootout` für `com.fl0w.multica-claude-connector`, `com.cloudflared.multica-connector` und `com.fl0w.multica-claude-connector-watchdog`.

claude.ai fragt zuerst `server/discover` mit einer neueren Protokollversion im Header `mcp-protocol-version` ab. SDK 1.32.1 (die neueste Version am 19.10.2026) kennt diese Version nicht und antwortet `400 Unsupported protocol version`. Danach verhandelt claude.ai über `initialize` eine unterstützte Version. Diese 400er im Log sind deshalb erwartet.

## Entwicklung

```bash
cd tools/claude-connector
npm ci
npm test          # 116 Tests: OAuth Ende zu Ende, alle Werkzeuge, Seitengrenzen und die Trello-Spiegelung gegen nachgebautes Multica und Trello; hängt ein Test, bricht er nach 60 s ab statt Prozesse zurückzulassen
npm run typecheck
```

Node 24 oder neuer führt die `.ts`-Dateien direkt aus, ohne Build-Schritt. Gespeichert wird mit dem eingebauten `node:sqlite`.

## Entscheidungs-Bot @multicafl0wbot (MS-4379)

Alle offenen Entscheidungen aus allen aktiven Projekten kommen an einer Stelle an, im Telegram-Bot @multicafl0wbot: eine Nachricht je Karte, Antwort per Knopf oder Text, die Antwort steht danach als Kommentar von fl0w an der Karte. LaunchAgent `com.fl0w.multica-decision-bot` (`src/decision-bot-main.ts`, Code in `src/decision-bot/`), long polling, nichts ist von außen erreichbar.

- **Welche Karten:** Status backlog, todo oder blocked in einem Projekt, das nicht pausiert ist, und Titel beginnt mit „Entscheidung“ (kurzes Präfix wie „6 “ oder „E5 “ erlaubt), oder Beschreibung hat eine Zeile `Frage:` oder einen Block `## Entscheidung`, oder die Karte ist blocked und ihr letzter Kommentar ist ein `## Entscheidung`-Block eines Agenten. Ist der letzte Kommentar von fl0w, wird nicht gefragt. Abgleich alle 2 Minuten (`DECISION_BOT_SCAN_SEC`).
- **Nachricht:** „Entscheidung für MS-XXXX (Projekt)“, „Karte: <Titel>“, „Worum es geht: …“ (Feld `**Worum es geht:**` des Blocks, sonst der erste Absatz vor dem Block, gekürzt; MS-4745), Frage, Empfehlung, Optionen, danach jede Blockzeile, die keinem Feld zugeordnet ist (etwa „Für dich zu tun“). Optionen als `**Option A:**` oder, wenn es die nicht gibt, als Aufzählung mit fettem Anfang (`- **Jetzt melden:** …`, werden A, B, …). Der Schlüssel einer Frage (`questionHash`) bleibt Frage plus `**Option X:**`-Optionen, schon gestellte Fragen kommen deshalb nicht neu. Knöpfe Ja, Nein, Bemerkung, je Option (a), (b), (c) bzw. A, B einer, Später (kommt am nächsten Tag um 9 Uhr Berlin wieder) und Karte öffnen (Tailnet-Adresse `:8446`).
- **Antwort:** Knopf oder Text (ja, ok, nein, a, Option B oder ein Satz); ein Text gilt für die Frage, auf die fl0w antwortet, sonst für die zuletzt gestellte. Danach Knöpfe weg und „Verstanden für MS-XXXX: …“. Der Kommentar geht nach 2 Minuten an die Karte (`DECISION_BOT_GRACE_SEC`), damit eine nachgeschobene Bemerkung im selben Kommentar steht; spätere Bemerkungen gehen als Nachtrag. Format wie MS-4373: „Antwort von fl0w per Telegram (Bot @multicafl0wbot, Datum, Uhrzeit Berlin, per Knopf/Text): **Antwort** / Frage: … / Bemerkung: …“.
- **Nächster Schritt:** Agent oder Squad zuständig: der Kommentar weckt ihn, blocked geht auf todo. Sonst, wenn die Karte es vorsieht („Antwort als Kommentar, danach die Karte auf done“): Karte auf done. Der Bot legt keine Karten an, verschiebt und löscht keine.
- **Themen-Gruppe (MS-4383):** Die Fragen laufen in fl0ws private Gruppe „multica“ mit Themen (`DECISION_BOT_GROUP_ID`, Standard `-1005661574626`; `0` = keine Gruppe, dann gilt die Einstellung `ziel`). Der Bot ist dort Admin mit „Themen verwalten“ und „Nachrichten löschen“ und legt die Themen selbst an (Nummern im `kv` als `topic:<name>`, ein gelöschtes Thema entsteht beim nächsten Senden neu): **Offen** (Fragen mit Knöpfen), **Dringend** (Karten mit Priorität urgent oder high), **Später** (zurückgestellt, Knopf „Jetzt fragen“, am nächsten Tag um 9 Uhr wieder in Offen), **Beantwortet** (je Antwort ein Eintrag mit Karte, Frage, Antwort, Bemerkung und Uhrzeit, nach der Weitergabe mit „Steht an der Karte“), **Bot-Status** (Begrüßung und Fehler des Bots, keine Projekt-Alarme). Beantwortete, zurückgestellte und erledigte Fragen werden aus Offen und Dringend gelöscht, ebenso fl0ws Antworttexte dort. Ändert sich die Priorität, zieht die Frage zwischen Offen und Dringend um; nach 40 Stunden wird sie neu gestellt, weil Telegram ältere Nachrichten nicht mehr löscht. Ist die Gruppe nicht erreichbar, kommt die Frage im privaten Chat (Rückfall) und zieht um, sobald die Gruppe wieder geht.
- **Nur fl0w:** Knöpfe und Nachrichten anderer Telegram-Konten werden ignoriert, auch die anderer Gruppenmitglieder und anonymer Admins (Chat-ID aus `~/.secrets/telegram_chat_id`).
- **Token:** `~/.secrets/multicafl0wbot-token`. Fehlt er, wartet der Dienst und prüft jede Minute; nach dem Hochladen geht er von selbst live, schickt eine Begrüßung und meldet das Go-live einmal als Kommentar an die Karte aus `DECISION_BOT_GOLIVE_CARD` (MS-4379). Lehnt Telegram das Senden 30 Minuten lang ab (fl0w hat im Bot nie Start getippt), geht ein Alarm an den Alarm-Eingang.
- **Fragen von außen:** `node src/decision-bot-main.ts frage <Karte> "<Frage>" [--option "<Text>"]... [--empfehlung "<Text>"] [--quelle "<Wer>"]`. Exit 0 = übernommen, 4 = Bot nicht live. So schicken `m2s-recruiting-bot/scripts/report.sh` (Tagesschleife „model2star Jobs“) und `~/.claude/scripts/fl0w-entscheiden.py frage` ihre Fragen hierher, sobald der Bot live ist, statt selbst zu fragen. Eine Frage von außen ersetzt die erkannte Frage derselben Karte.
- **Ziel und nach der Antwort:** `node src/decision-bot-main.ts ziel` zeigt die Einstellung, mit Flags wird sie geändert und gilt ab der nächsten Nachricht, ohne Neustart (gespeichert in `bot.db`). `--chat <id> --thema <id>`: neue Fragen gehen in diesen Chat und dieses Forum-Thema (Supergruppen-IDs beginnen mit `-100`, das Thema ist die `message_thread_id`). `--nach-antwort behalten|loeschen|verschieben`: behalten = Nachricht bleibt, Knöpfe weg (Standard); loeschen = Frage und Bestätigung werden gelöscht, sobald die Antwort an der Karte steht, eine auf „Später“ gestellte Frage ebenso (sie kommt neu); verschieben = zusätzlich vorher eine Zusammenfassung nach `--beantwortet-thema <id>` (Chat der Fragen, sonst `--beantwortet-chat <id>`), eine Antwort darauf geht als Nachtrag an die Karte. Klappt das Verschieben nicht, bleiben die Originale stehen. `--privat` setzt alles auf fl0ws privaten Chat zurück. Schon gestellte Fragen bleiben, wo sie sind. Antworten nimmt der Bot nur von fl0ws Konto an, im privaten Chat oder in einem eingestellten Chat. Für eine Gruppe (MS-4383): Bot als Admin mit Recht „Nachrichten löschen“, sonst sieht er nur Antworten auf seine Nachrichten und darf nach 48 Stunden nicht mehr löschen; fl0w darf dort nicht anonym schreiben, sonst kommt die Nachricht von „GroupAnonymousBot“ und wird ignoriert.
- **Stand:** `node src/decision-bot-main.ts status`. State und Log: `~/.local/state/multica-decision-bot/` (`bot.db`, `bot.log`, Marke `live`). Neustart: `launchctl kickstart -k gui/$UID/com.fl0w.multica-decision-bot`.
