# Workbench Core

Die Workbench ist eine selbst gehostete, erweiterbare Arbeitsoberfläche. Der Core lädt Plugins und stellt ihnen Infrastruktur bereit; jede fachliche Funktion kommt als Plugin.

## Betrieb und Abgrenzung

**Mandant**:
Eine organisatorische Einheit mit strikt getrennten Daten, z. B. „privat“ oder „Firma“. Jeder Mandant hat seinen eigenen Linux-User, seine eigene Postgres-Datenbank und seine eigene Subdomain.
_Avoid_: Tenant, Organisation, Account

**Instanz**:
Die laufende Installation der Workbench für genau einen Mandanten; Mandant und Instanz stehen immer 1:1.
_Avoid_: Server, Deployment, Umgebung

**Workspace**:
Ein fachlicher Container innerhalb einer Instanz, dem Objekte, Einstellungen und Layouts zugeordnet sind.
_Avoid_: Projekt, Bereich, Space

**Papierkorb**:
Wo ein Workspace, den der Instanz-Admin gelöscht hat, bis zum Ablauf der Papierkorb-Frist liegt: für jeden Akteur unsichtbar wie ein Workspace, den es nicht gibt, mit allem, was ihm zugeordnet ist, und bis dahin vom Instanz-Admin wiederherstellbar. Im Code heißt das Hineinlegen `deleteWorkspace`, das Herausholen `restoreWorkspace`.
_Avoid_: Archiv, Soft Delete, Dead-Letter (das ist die Ablage aufgegebener Jobs und Zustellungen)

**Papierkorb-Frist**:
Die Zeit ab dem Löschen eines Workspace, nach der er nicht mehr wiederherstellbar ist und der Core ihn bereinigt.
_Avoid_: Aufbewahrungsfrist, Karenzzeit, TTL

**Bereinigung**:
Das endgültige Entfernen eines Workspace nach seiner Papierkorb-Frist: Der Core entfernt ihn mit allem, was der Core ihm zugeordnet hat, außer seinen Audit-Einträgen, und publiziert `core.WorkspaceDeleted`, damit jedes Plugin seine Daten des Workspace entfernt. Im Code `purge`.
_Avoid_: Löschung (die eines Nutzers), Cleanup, Garbage Collection

## Erweiterung

**Plugin**:
Ein Paket, das der Workbench Funktion hinzufügt; auch Basis-Funktionen wie das Default-Layout sind Plugins.
_Avoid_: Modul, Extension, Add-on

**Plugin-Paket**:
Das Paket im Repository, das ein Plugin samt Manifest, Server- und Client-Teil, Migrationen und Contract enthält.
_Avoid_: Workspace-Paket

**Kernel**:
Der Teil des Core, der die Artefakte der als aktiv markierten Plugins lädt, Manifeste prüft, `requires` auflöst, die Schemas der Plugins mit der Capability `database` migriert und diese Plugins aktiviert und beim Shutdown deaktiviert.
_Avoid_: Plugin-Manager, Loader, Plugin-Host

**Plugin-ID**:
Der Name eines Plugins in der Form `herausgeber/name`, etwa `workbench/reference`; Herausgeber und Name aus Kleinbuchstaben, Ziffern und einzelnen Bindestrichen. Operationen, Rechte, Events, Settings, Commands, Jobs und das Schema `plugin_<herausgeber>__<name>` tragen sie (ADR-0043).
_Avoid_: Plugin-Name (ohne Herausgeber), Paketname (das ist der Name des Plugin-Pakets, etwa `@workbench/plugin-reference`), Slug

**Manifest**:
Die Selbstbeschreibung eines Plugins, die der Kernel vor der Aktivierung prüft: Plugin-ID, passende Versionen der Workbench (`workbench`), vorausgesetzte (`requires`) und optionale Plugins (`optional`) und Capabilities.
_Avoid_: Plugin-Config, Descriptor

**Instanz-Config**:
Die Konfiguration einer Instanz aus der Umgebung, etwa Datenbank, Port und Instanz-Admins. Welche Plugins installiert und aktiv sind, bestimmt sie nicht; das steht in der Datenbank (ADR-0060).
_Avoid_: Settings, Einstellungen (das sind die Werte eines Settings auf den Ebenen Instanz, Workspace, Nutzer)

**Ladefehler**:
Der dem Betreiber gemeldete Grund, aus dem ein als aktiv markiertes Plugin nicht geladen wurde.
_Avoid_: Plugin-Fehler, Startfehler

**Quelle**:
Die Adresse einer `workbench-source.json`, die der Instanz-Admin der Instanz hinzufügt und die Plugins eines Herausgebers mit Versionen, Artefakten und Digests anbietet. Eine Quelle macht Plugins nur sichtbar; vertraut wird jedem Plugin erst, wenn der Instanz-Admin es installiert. Eine private Quelle verlangt ein Secret der Instanz aus `core.secrets`; die eingebaute Quelle des Images liefert die eingebauten Plugins.
_Avoid_: Registry, Repository, Feed, Store

**Verfügbares Plugin**:
Ein Plugin in einer Version, das eine Quelle der Instanz anbietet, mit Herausgeber, Name, Beschreibung und Voraussetzungen. Die Instanz kennt es aus dem letzten Abruf der Quelle; installiert ist es damit nicht.
_Avoid_: angebotenes Paket, Katalog-Eintrag (der Katalog ist, was ein Client-Teil über sich sagt)

**Keine Updates mehr**:
Der Zustand eines installierten Plugins, dessen Quelle der Instanz-Admin entfernt hat. Es bleibt installiert und, wie es war, aktiv oder nicht; eine neuere Version kann die Instanz ihm nicht mehr anbieten.
_Avoid_: verwaist, veraltet

**Herausgeber**:
Wer Plugins baut und über eine Quelle anbietet. Die Quelle erklärt ihn, er ist innerhalb einer Instanz eindeutig und bildet den ersten Teil der Plugin-ID `herausgeber/name`; `workbench` ist für die eingebauten Plugins reserviert.
_Avoid_: Publisher, Autor, Anbieter, Vendor

**Artefakt**:
Das vom Herausgeber gebaute, unveränderliche Paket einer Version eines Plugins mit Server-Teil, Client-Chunks, CSS, Migrationen und Katalog. Die Instanz prüft es gegen seinen Digest, speichert es in Postgres und baut nie selbst.
_Avoid_: Bundle, Build, Release (das ist der Ort, an dem der Herausgeber es veröffentlicht), Plugin-Paket (das ist das Paket im Repository)

**Installiertes Plugin**:
Ein Plugin mit seinem Artefakt in `core.plugins`; dort ist es als aktiv markiert oder nicht. Der Kernel lädt genau die als aktiv markierten. Eine leere Instanz installiert beim ersten Start die eingebauten Plugins und markiert die essentiellen als aktiv (ADR-0060).
_Avoid_: aktiviertes Plugin (das ist eines, das nach dem Start läuft), aktiviert in der Instanz-Config

**Deinstallieren**:
Ein installiertes Plugin aus `core.plugins` entfernen, wahlweise mit oder ohne seine Daten. Behaltene Daten findet eine erneute Installation derselben Plugin-ID wieder; zu löschende Daten (Schema, Objekte samt Links, Links seiner Link-Typen, Settings, Jobs) löscht der nächste Start, bevor der Kernel Plugins lädt (ADR-0071).
_Avoid_: Entfernen (das ist für Quellen), Deaktivieren (das lässt das Plugin installiert)

**Neustart**:
Das geordnete Beenden der Instanz, das der Instanz-Admin mit `core.restartInstance` auslöst; die Restart-Policy des Containers startet sie wieder. Erst danach wirkt, welche Plugins als aktiv markiert sind (ADR-0062).
_Avoid_: Reload, Hot-Reload, Plugin neu laden

**Essentielles Plugin**:
Ein eingebautes Plugin, dessen Manifest `essential: true` nennt; eine frische Instanz markiert beim ersten Start nur diese als aktiv. Danach bedeutet das Flag nichts mehr.
_Avoid_: Pflicht-Plugin, Kern-Plugin, Standard-Plugin

**Optionale Abhängigkeit**:
Ein Plugin, das ein anderes im Manifest unter `optional` mit einem SemVer-Bereich nennt und nutzt, wenn es aktiv ist, ohne es vorauszusetzen. Der Kernel aktiviert es vorher; passt seine Version nicht, lädt das abhängige Plugin trotzdem, mit der Warnung `optional_dependency_mismatch`. Die Pflichtabhängigkeit steht unter `requires`.
_Avoid_: Soft Dependency, Peer Dependency, Empfehlung

**Snapshot**:
Die Sicherung eines Plugins, die der Kernel vor der Migration auf eine neue Version anlegt: das Schema des Plugins und seine Zeilen in den Tabellen des Cores. Ein Downgrade spielt sie zurück; je Plugin bleiben die letzten drei (ADR-0072).
_Avoid_: Backup (das sichert die ganze Datenbank), Dump, Checkpoint

**Downgrade**:
Das Zurückrollen eines Plugins auf die Version eines seiner Snapshots. Der Instanz-Admin bestätigt, dass die Daten des Plugins seit dem Snapshot verloren gehen; der nächste Start spielt den Snapshot zurück, Daten anderer Plugins bleiben (ADR-0073).
_Avoid_: Rollback (das ist eine Transaktion), Restore, Zurücksetzen

**Capability**:
Ein technisches Vermögen, das ein Plugin im Manifest deklariert und nur dann erhält, z. B. Datenbankzugriff, ein Event-Abo oder ein ausführbares Binary.
_Avoid_: Permission, Berechtigung, Recht

**Binary**:
Ein ausführbares Programm im `PATH` der Instanz, etwa `git`, das ein Plugin mit der Capability `exec:<name>` im Manifest deklariert und in einer Operation über `ctx.exec` startet, mit Argumenten als Liste, ohne Shell und mit Frist.
_Avoid_: Kommando (das ist ein CLI-Kommando), Befehl, Tool (das ist ein MCP-Tool), Prozess

**Override**:
Die vom Instanz-Admin freigegebene Ersetzung einer View oder eines Commands eines Plugins durch ein anderes Plugin, das es in seiner Plugin-Definition deklariert; aktiv ist es, solange es freigegeben und sein Plugin aktiv ist. Im Code heißt die Freigabe `approve`, das Abschalten `revoke`.
_Avoid_: Patch, Replacement

**Registrierung**:
Was ein aktives Plugin der Instanz bekannt macht: View, Command, Operation, Extension Point samt angenommener Beiträge, Event, Event-Abo und Override. Im Code `registration`. Nicht das Anlegen eines Nutzers; das sind Einladung und Einlösung.
_Avoid_: Erweiterung, Hook

**Contract**:
Der öffentliche Teil eines Plugins (Service-Contracts, Operation-Contracts, Extension Points, Event-Definitionen, Schemas, Werte-Typen), den andere Plugins als einziges importieren dürfen.
_Avoid_: Interface-Paket, API-Typen

**Service-Contract**:
Der im Contract eines Plugins benannte Typ eines Services, benannt mit der Plugin-ID und einem Namen in PascalCase, etwa `workbench/reference.NoteTitles`; ihn können mehrere Plugins zugleich implementieren, etwa einen `IssueProvider` je Forge.
_Avoid_: Service-Interface, Schnittstelle, Port

**Operation-Contract**:
Name und Ein- und Ausgabe-Schema einer Operation, mit denen ein Job oder Event-Handler sie über `ctx.invoke` aufruft und Eingabe und Ausgabe typisiert erhält; ein Plugin stellt ihn in seinen Contract, wenn andere Plugins die Operation aufrufen sollen. Im Code `OperationContract`.
_Avoid_: Operation-Referenz, Operation-Token, Operation-Interface

**Service**:
Die Implementierung eines Service-Contracts, die ein Plugin in seiner Plugin-Definition anbietet; eine Operation eines Plugins ruft über den Service-Contract alle Services der aktiven Plugins zu ihm ab, jeden mit der Plugin-ID seines Plugins.
_Avoid_: Dienst, Provider, Service-Account (das ist ein Akteur)

**Extension Point**:
Eine Stelle, die ein Plugin in seiner Plugin-Definition mit Namen und Schema deklariert, damit andere Plugins ihm Beiträge leisten, benannt mit der Plugin-ID und einem Schlüssel in camelCase, etwa `workbench/reference.noteTemplates`; nur das deklarierende Plugin liest die angenommenen Beiträge.
_Avoid_: Erweiterungspunkt, Hook, Slot, Region (die ist eine Stelle des Layouts)

**Beitrag**:
Ein Wert, den ein Plugin in seiner Plugin-Definition einem Extension Point leistet; der Kernel nimmt ihn beim Start nur an, wenn das deklarierende Plugin aktiv ist und das Schema des Extension Point in dessen Definition ihn annimmt, sonst entfällt er, ohne dass das beitragende Plugin deshalb nicht lädt. Im Code `contribution`.
_Avoid_: Region-Beitrag (das ist, was ein Client-Teil in einer Region zeigt), Extension, Plugin-Erweiterung

**Setting**:
Ein Wert, den ein Plugin in seiner Plugin-Definition mit Schlüssel, Schema, erlaubten Ebenen und Default deklariert und den der Core als `<plugin>.<key>` führt, oder den der Core ebenso selbst als `core.<key>` deklariert, etwa `core.theme`; das Schema beschreibt sich als JSON Schema, aus dem die UI das Formular rendert.
_Avoid_: Option, Präferenz, Konfiguration (das ist die Instanz-Config)

**Ebene**:
Instanz, Workspace oder Nutzer, auf der ein Setting einen Wert haben kann, wenn es die Ebene erlaubt; der Wert des Nutzers gilt für ihn in jedem Workspace. Im Code heißt sie `level`, die Werte `instance`, `workspace` und `user`.
_Avoid_: Scope (das ist der Token-Scope), Stufe, Hierarchie

**Effektiver Wert**:
Der Wert eines Settings, der für einen Akteur in einem Workspace gilt: der des Nutzers vor dem des Workspace vor dem der Instanz vor dem Default, bei einer Sperre nur der der Instanz oder der Default. Ein Wert zählt nur auf einer erlaubten Ebene und nur, wenn das Schema ihn annimmt.
_Avoid_: Aufgelöster Wert, aktueller Wert

**Sperre**:
Die Festlegung eines Settings durch den Instanz-Admin auf den Wert der Instanz; Werte des Workspace und der Nutzer zählen nicht, und neue lehnt der Core ab, bis der Instanz-Admin die Sperre aufhebt. Im Code heißt sie `lock`.
_Avoid_: Policy, Fixierung, Deaktivierung (die legt einen Akteur still)

**Event**:
Ein Fakt in Vergangenheitsform, den ein Plugin oder der Core aus einer Mutation publiziert, z. B. `board.LabelRenamed` oder `core.UserDeactivated`; unveränderlich, mit ID, Zeitpunkt, Version, Workspace und IDs statt Objekten.
_Avoid_: Nachricht, Message, Signal

**Event-Abo**:
Die im Manifest als Capability deklarierte und in der Plugin-Definition registrierte Absicht eines Plugins, ein bestimmtes Event zu erhalten.
_Avoid_: Subscription (außer als Bezeichner im Code), Listener, Hook

**Event-Handler**:
Die Funktion eines Plugins, die der Core für ein Event-Abo mit jedem Event aufruft.
_Avoid_: Listener, Callback, Consumer

**Outbox**:
Die Tabellen des Cores, in die eine Mutation ihre Events in ihrer eigenen Transaktion schreibt und aus denen der Core sie nach dem Festschreiben zustellt.
_Avoid_: Queue (die Job-Queue ist die der Jobs), Event-Bus, Event-Store

**Zustellung**:
Der Aufruf des Event-Handlers genau eines abonnierenden Plugins mit genau einem Event; sie gelingt mindestens einmal oder landet nach ihrem letzten Versuch oder ihrer Zustellfrist im Dead-Letter.
_Avoid_: Dispatch, Auslieferung, Benachrichtigung

**Zustellfrist**:
Die Zeit ab dem Event, nach der der Core eine noch offene Zustellung nicht mehr versucht und in den Dead-Letter legt, auch an ein Plugin, das nicht aktiv ist.
_Avoid_: TTL, Ablaufzeit, Wiederzustellungsfrist (das ist die eines begonnenen Versuchs eines Jobs)

**Job**:
Hintergrundarbeit eines Plugins, die eine Mutation oder ein Zeitplan einreiht und die der Core nach dem Festschreiben außerhalb der Anfrage ausführt, mindestens einmal.
_Avoid_: Task, Hintergrundaufgabe, Worker

**Cron-Job**:
Ein Job, den keine Mutation einreiht, sondern ein Zeitplan, den ein Plugin oder der Core deklariert; er läuft für eine Fälligkeit höchstens einmal und für jede, solange nicht mehr als zehn verstreichen, ohne dass der Core sie einreiht.
_Avoid_: Scheduled Task, Timer, Geplanter Job

**Fälligkeit**:
Ein Zeitpunkt, den der Zeitplan eines Cron-Jobs trifft.
_Avoid_: Tick, Trigger, Ausführungszeitpunkt

**Job-Queue**:
Die Tabelle des Cores, in die eine Mutation ihre Jobs in ihrer eigenen Transaktion schreibt, in die der Core die Fälligkeiten der Cron-Jobs einreiht und aus der er Jobs ausführt, wiederholt und in den Dead-Letter legt.
_Avoid_: Outbox (das ist die der Events), Warteschlange, Scheduler

**Versuch**:
Eine Ausführung eines Jobs oder ein Aufruf des Event-Handlers für eine Zustellung; sie gelingt, scheitert oder überschreitet ihre Frist, und ein Job wie eine Zustellung hat nur eine begrenzte Zahl davon.
_Avoid_: Retry (das ist die Wiederholung, also jeder Versuch nach dem ersten), Run, Durchlauf

**Dead-Letter**:
Die Ablage der Jobs und Zustellungen, die der Core aufgegeben hat, nach ihrem letzten gescheiterten Versuch oder, bei einer Zustellung, nach ihrer Zustellfrist; der Core versucht sie nicht mehr, es sei denn, ein Betreiber reiht sie wieder ein, und löscht einen Job 30 Tage, eine Zustellung samt ihrem Event frühestens 7 Tage, nachdem sie dort gelandet sind.
_Avoid_: Fehlerliste, Papierkorb (der ist der gelöschter Workspaces), Failed Jobs

**Wiederzustellungsfrist**:
Die Zeit, nach der der Core einen begonnenen Versuch, der weder gelang noch scheiterte, verloren gibt und den Job erneut ausführt; sie ist länger als die Frist eines Versuchs.
_Avoid_: Lease, Lock-Timeout, Visibility-Timeout

**Worker-Prozess**:
Ein Prozess aus demselben Image wie der Hauptprozess (`PROCESS_ROLE=worker`), der nur Jobs bestimmter Job-Klassen oder Plugins aus der Job-Queue ausführt, nur Jobs der Plugin-Version nimmt, die er geladen hat, nie migriert, keine Snapshots nimmt und sich geordnet beendet, sobald sich die aktiven Plugins ändern. Er verteilt Last, isoliert aber nicht.
_Avoid_: Worker (allein), Hintergrunddienst, Sidecar

**Job-Klasse**:
Ein Name, den ein Plugin im Manifest (`jobClass`) für alle seine Jobs und Cron-Jobs angibt, etwa `heavy`; der Betreiber weist eine Job-Klasse mit `WORKER_JOB_CLASSES` den Worker-Prozessen zu, ohne die Plugins einzeln zu nennen, und hält einzelne Plugins mit `MAIN_PLUGINS` im Hauptprozess.
_Avoid_: Queue, Kanal, Priorität

**Job-Anteil**:
Die Jobs, die ein Prozess aus der Job-Queue nimmt: seine Rolle (`main` oder `worker`), die Job-Klassen und Plugins der Worker-Prozesse und die Plugins, die `MAIN_PLUGINS` trotz ihrer Job-Klasse im Hauptprozess hält; im Code `JobShare`, im Log von `worker started` das Feld `jobShare`. Der Hauptprozess nimmt alle Jobs außer denen der Worker-Prozesse, ein Worker-Prozess nur diese.
_Avoid_: Filter, Zuständigkeit

## Inhalte

**Objekt**:
Ein fachliches Ding eines Plugins, das im Objekt-Register angemeldet ist und genau einem Plugin und genau einem Workspace gehört.
_Avoid_: Entity, Item, Ressource

**Objekt-Register**:
Das Verzeichnis des Cores, in dem ein Plugin seine Objekte mit Typ, ID, Workspace und Titel anmeldet und wieder abmeldet, damit Suche, Backlinks und Graph sie finden, ohne das Plugin zu kennen; es führt keinen Inhalt, und ein Akteur findet darin nur Objekte der Workspaces, in denen er Mitglied ist.
_Avoid_: Index, Katalog, Objekt-Tabelle

**Link**:
Eine gerichtete, typisierte Beziehung zwischen zwei Objekten desselben Workspaces.
_Avoid_: Relation, Verknüpfung, Referenz

**Link-Typ**:
Die von einem Plugin in seiner Definition deklarierte Bedeutung eines Links, benannt mit der Plugin-ID und einem Schlüssel in kebab-case, z. B. `acme/board.blocks` oder `workbench/tasks.derived-from`.
_Avoid_: Relationstyp, Kante

**Backlink**:
Ein Link aus der Sicht seines Zielobjekts; die Backlinks eines Objekts sind die Links anderer Objekte, die auf es zeigen.
_Avoid_: Rückverweis, eingehende Relation

**Verwaister Verweis**:
Ein Verweis, den ein Client oder ein Plugin auf ein Objekt hält, das nicht mehr im Objekt-Register angemeldet ist; die Shell zeigt ihn als „Objekt nicht verfügbar“ statt eines Fehlers.
_Avoid_: toter Link, kaputter Link

**Shell**:
Der Client der Workbench im Browser, den die Instanz ausliefert; er meldet den Nutzer an, liest die Kataloge der aktiven Plugins, lädt ihre Client-Teile bei Bedarf und zeigt das Layout eines Layout-Plugins.
_Avoid_: Frontend, App, UI (das ist das Designsystem `@workbench/ui`)

**Release**:
Ein Stand der Shell, wie ihn ein `bun run build` erzeugt: Seiten, Web-App-Manifest, Assets der Shell und die Chunks der Client-Teile; ihr Service Worker cacht je Release in einem eigenen Cache die Shell beim Installieren und einen Chunk bei seinem ersten Abruf.
_Avoid_: Version, Deployment

**Web-App-Manifest**:
Die Datei, mit der der Browser die Shell als Progressive Web App installiert: Name, Start-URL, Darstellung und Icons.
_Avoid_: Manifest (das ist die Selbstbeschreibung eines Plugins), PWA-Manifest

**Client-Teil**:
Der Teil eines Plugin-Pakets, der in der Shell läuft, mit seinen Texten, Views und gegebenenfalls einem Layout; die `package.json` nennt ihn unter `workbench.plugin.client`, seinen Katalog unter `workbench.plugin.catalog`. Die Shell lädt seinen Code als eigenen Chunk erst, wenn sie ihn braucht.
_Avoid_: Frontend-Plugin, Client-Plugin (außer als Bezeichner im Code), Bundle

**Katalog**:
Was ein Client-Teil als Daten über sich sagt, ohne Code: Übersetzungen, Views, Commands, Region-Beiträge, Beschriftungen seiner Settings und ob er ein Layout stellt; sein Code bedient jede ID daraus. Er liegt als `catalog.json` im Artefakt seines Plugins; die Instanz prüft ihn beim Lesen ihrer Quellen und liefert ihn mit `GET /api/plugins` aus (ADR-0056, ADR-0059). Im Code heißt nur dies `catalog`: im SDK `ClientCatalog`, nach der Prüfung durch den Core `ValidClientCatalog`, mit dem Build, Instanz und Shell arbeiten. Die deklarierten Settings, Overrides und Registrierungen der aktiven Plugins sind keine Kataloge.
_Avoid_: Manifest (das ist die Selbstbeschreibung eines Plugins auf dem Server), Registry, Metadaten

**Übersetzungen**:
Die Texte eines Client-Teils oder der Shell je Sprache, für jede Sprache mit denselben Schlüsseln. Im Code `Translations<M>`; der Katalog eines Client-Teils enthält sie unter `messages`.
_Avoid_: Katalog, Messages (das sind die Texte einer Sprache)

**Theme**:
Ein Satz von Werten der Design-Tokens von `@workbench/ui`, der die Farben der Shell und aller Views bestimmt, etwa `light` oder `dark`; gewählt wird es über das Setting `core.theme`.
_Avoid_: Skin, Farbschema, Design (das ist das Designsystem `@workbench/ui`)

**View**:
Eine Oberfläche, die ein Plugin über seinen Client-Teil beiträgt und die das Layout in einer Region zeigt.
_Avoid_: Seite, Panel, Widget

**Region**:
Ein fester Bereich des Layouts: Topbar, Navigation, Hauptbereich, rechte Sidebar oder Statusleiste.
_Avoid_: Bereich, Zone, Slot

**Region-Beitrag**:
Was ein Plugin über seinen Client-Teil im Header, in der Toolbar oder im Footer einer Region zeigt, auch ohne eigene View; die Shell zeigt die Beiträge einer Stelle nach ihrer Ordnungszahl, bei Gleichstand nach ihrem Namen `<plugin>.<id>`. Im Code `contribution`, die Stelle `place`.
_Avoid_: Widget, Extension, Slot-Inhalt, Erweiterungspunkt

**Erlaubte Region**:
Eine Region, die eine View für sich zulässt; die erste ihrer erlaubten Regionen ist die, in der sie öffnet. Eine andere Region nimmt die View weder per Ziehen noch per Tastatur an.
_Avoid_: Ziel-Region, Heimat

**Kompakte Darstellung**:
Die Form einer View, wenn sie zu klein für ihre volle ist; die Shell entscheidet nach der gemessenen Größe, die View erfährt es über `useLayout()`.
_Avoid_: Mini-Ansicht, Mobilansicht

**Layout-Aktion**:
Was ein Nutzer mit einer View im Layout tut: in eine erlaubte Region verschieben, teilen, schweben lassen, andocken, in einem eigenen Fenster öffnen (Popout) oder schließen; jede ist auch per Tastatur erreichbar.
_Avoid_: Fensteraktion, Panel-Befehl

**Layout**:
Die Anordnung von Views in Regionen, die ein Nutzer pro Workspace für sich hat.
_Avoid_: Ansicht, Perspektive

**Default-Layout**:
Das Layout, mit dem jeder Nutzer startet; es kommt vom Plugin `workbench/default-layout`, nicht vom Core.
_Avoid_: Standard-Layout, Basis-Layout

**Ersetzendes Layout**:
Das Layout eines anderen Plugins als `workbench/default-layout`, das die Shell an Stelle des Default-Layouts zeigt; die Shell nennt dem Nutzer dessen Plugin. Im Code heißt dessen Plugin `replacingPlugin`.
_Avoid_: Custom-Layout, eigenes Layout

**Zurücksetzen**:
Das Command, das im gewählten Workspace das Default-Layout in seiner Default-Anordnung zeigt und als Layout des Nutzers speichert.
_Avoid_: Reset-Knopf, Wiederherstellen (das ist das Laden des gespeicherten Layouts)

**Fehlende View**:
Eine View, die ein gespeichertes Layout nennt, deren Plugin aber nicht aktiv ist; die Shell zeigt an ihrer Stelle ihren gespeicherten Titel und „Plugin nicht installiert“.
_Avoid_: Platzhalter (das Wort vermeidet schon Pseudonym), Geister-View

**Workspace-Layout**:
Ein in einem Workspace veröffentlichtes Layout, das die Mitglieder des Workspace sehen, öffnen und als Kopie übernehmen; es nennt nicht, wer es veröffentlicht hat, und keine Operation ändert es.
_Avoid_: Geteiltes Layout, Layout-Vorlage

**Veröffentlichen**:
Das Anlegen eines Workspace-Layouts aus der Anordnung, die ein Mitglied gerade sieht, unter einem Namen; es verlangt das Recht `core.layout.publish`, und spätere Änderungen am eigenen Layout ändern das Workspace-Layout nicht. Im Code heißt es `publishLayout`.
_Avoid_: Teilen, Freigeben (das Wort meidet schon Mitgliedschaft), Exportieren

**Übernehmen**:
Das Kopieren eines Workspace-Layouts in das Layout eines Mitglieds im selben Workspace; Änderungen an der Kopie ändern das Workspace-Layout nicht. Im Code heißt es `adopt`.
_Avoid_: Abonnieren, Importieren, Anwenden, Wiederherstellen (das ist das Laden des gespeicherten Layouts)

**URL eines Workspace-Layouts**:
Die Adresse der Shell, die Workspace und Workspace-Layout nennt und es für ein Mitglied öffnet, ohne es zu übernehmen; für jeden anderen verhält sie sich wie die eines Workspace-Layouts, das es nicht gibt.
_Avoid_: Share-Link, Einladungslink (das ist ein Link aus einer Einladung), Permalink

## Interaktion

**Operation**:
Eine fachliche Aktion auf dem Server mit Eingabe-Schema, Autorisierung und Ergebnis; jede Operation ist über UI, HTTP-API, MCP und CLI erreichbar. Sie läuft auf einem Workspace oder, nur beim Core, auf der Instanz, etwa das Anlegen eines Workspace.
_Avoid_: Action, Endpoint, Use Case (in der Plugin-Sprache)

**MCP-Tool**:
Die Form, in der eine Operation einem MCP-Client erscheint: ein Tool je Operation, benannt nach ihr mit `__` statt `/` und `_` statt `.` (`workbench__reference_createNote`), mit dem Workspace, ihrer Eingabe und, bei einer Mutation, einem Idempotency-Key als Argumenten.
_Avoid_: Function, Werkzeug, Skill

**CLI-Kommando**:
Die Form, in der eine Operation auf der Kommandozeile erscheint: die Plugin-ID (beim Core `core`) und der Name der Operation in kebab-case als zwei Wörter, etwa `workbench/reference create-note`, mit dem Workspace, ihrer Eingabe und, bei einer Mutation, einem Idempotency-Key als Optionen.
_Avoid_: Command ohne Zusatz (das ist der Eintrag im Client; im Code heißt das CLI-Kommando `cliCommand`), Befehl, Subcommand

**Idempotency-Key**:
Ein vom Akteur gewählter Schlüssel, unter dem der Core die Antwort einer gelungenen Mutation mindestens 24 Stunden lang festhält, damit ein wiederholter Aufruf mit demselben Schlüssel und derselben Eingabe sie nicht noch einmal ausführt, sondern dieselbe Antwort erhält.
_Avoid_: Request-ID, Dedup-Key, Korrelations-ID (die ordnet nur Log-Einträge einer Anfrage zu)

**Command**:
Ein Eintrag in Command-Palette, Menü oder Tastenkürzel im Client, der eine Operation aufruft oder eine reine Client-Aktion ausführt. Ein Plugin deklariert ihn in seinem Client-Teil, die Shell führt ihn als `<plugin>.<id>`, ihre eigenen als `core.<id>`.
_Avoid_: Befehl, Action

**Client-Aktion**:
Was ein Command tut, der keine Operation aufruft: Code im Client-Teil, der nur in der Shell wirkt, etwa eine View zeigen. Im Code `kind: "client"`.
_Avoid_: lokale Aktion, Frontend-Action

**Command-Palette**:
Der Dialog der Shell, der jeden Command zeigt, den der Nutzer im gezeigten Workspace ausführen darf, nach dem Getippten filtert und den gewählten ausführt; `Ctrl+K` öffnet ihn.
_Avoid_: Befehlsleiste, Launcher, Quick Open

**Dev-Panel**:
Der Dialog der Shell, der die Registrierungen der aktiven Plugins nach Plugin gruppiert zeigt, damit Plugin-Autoren prüfen, wie ihr Plugin sich einfügt; er nennt jede Registrierung beim Namen, nie Werte, Schemas oder Secrets.
_Avoid_: Debug-Panel, Inspector, Entwicklerwerkzeuge

**Tastenkürzel**:
Die Tastenkombination, die einen Command auslöst, als Text in kanonischer Form wie `Alt+Shift+N`. Ein Command kann ein Default-Tastenkürzel deklarieren; jeder Akteur überschreibt es für sich mit einem persönlichen Tastenkürzel oder mit keinem. Im Code `shortcut`.
_Avoid_: Hotkey, Keybinding, Shortcut (außer als Bezeichner im Code)

## Zugriff

**Akteur**:
Wer eine Operation auslöst: ein Nutzer oder ein Service-Account.
_Avoid_: Principal, Subjekt, Caller

**Nutzer**:
Ein Mensch mit Login in einer Instanz; eine Instanz hat mehrere Nutzer.
_Avoid_: Account, Member

**Anmeldung**:
Der Vorgang, mit dem ein Nutzer sich mit Namen und lokalem Passwort oder über den OIDC-Provider ausweist und eine Session erhält; eine gescheiterte Anmeldung öffnet keine. Im Code heißt sie `logIn`.
_Avoid_: Sign-in, Authentifizierung (das ist jede Prüfung eines Aufrufs, auch per API-Token)

**OIDC-Provider**:
Der in der Instanz-Config genannte Identity Provider, bei dem ein Nutzer sich per OpenID Connect ausweist, statt ein lokales Passwort zu nennen.
_Avoid_: IdP, SSO-Server

**OIDC-Identität**:
Das Paar aus Aussteller und Subject, unter dem der OIDC-Provider einen Menschen kennt; es gehört genau einem Nutzer, den die erste Anmeldung mit ihr anlegt oder dem der Betreiber sie zuordnet.
Subject (`sub`, im Code `subject`) ist die Kennung des Menschen beim Aussteller im Sinn von OpenID Connect, nicht das unter Akteur vermiedene Subjekt.
_Avoid_: Account-Link, externes Konto, E-Mail (die ist nur ein Claim)

**Session**:
Die befristete Anmeldung eines Nutzers, die der Browser als Session-Cookie mitschickt; ihr Akteur ist der Nutzer, und sie endet mit ihrem Ablauf oder der Abmeldung.
_Avoid_: Sitzung, Login, Cookie (das trägt die Session nur)

**Service-Account**:
Ein Akteur ohne Login, z. B. ein Agent, der nur über API-Tokens handelt.
_Avoid_: Bot, Technischer Nutzer, Agent-User

**Deaktivierung**:
Das endgültige Stilllegen eines Service-Accounts oder Nutzers durch den Instanz-Admin. Die API-Tokens eines Service-Accounts sind widerrufen und gelten nicht mehr, und er erhält weder ein neues API-Token noch eine neue Mitgliedschaft; die Sessions eines Nutzers gelten nicht mehr, er meldet sich nicht mehr an und erhält keine neue Mitgliedschaft. Der Akteur selbst, seine Mitgliedschaften und seine Audit-Einträge bleiben stehen.
_Avoid_: Löschen, Sperren (das ist die Sperre eines Settings), Widerruf (das ist der eines einzelnen API-Tokens)

**Löschung**:
Das endgültige Entfernen eines deaktivierten Nutzers durch den Instanz-Admin: Seine Zeile, Sessions, Mitgliedschaften, OIDC-Identitäten und Secrets sind fort, das Audit nennt statt seiner ein Pseudonym, und seine Inhalte in den Plugins bleiben. Einen Service-Account löscht niemand; ein gelöschter Workspace kommt dagegen erst in den Papierkorb.
_Avoid_: Deaktivierung (die geht ihr voraus), Entfernen, Anonymisierung, Bereinigung (die eines Workspace)

**Pseudonym**:
Die zufällige ID, die nach der Löschung eines Nutzers in allen seinen Audit-Einträgen an Stelle seiner ID steht; sie verbindet diese Einträge untereinander, aber mit keinem Menschen.
_Avoid_: Anonym, Platzhalter, Alias

**Plugin-Service-Account**:
Der Service-Account, den jedes Plugin automatisch erhält und unter dem seine Cron-Jobs und Event-Handler laufen, ebenso ein Job ohne auslösenden Akteur; er handelt nur über Operationen, die sie aufrufen, nie über ein API-Token, und in einem Workspace nur mit einer Mitgliedschaft, die ihm der Instanz-Admin gibt. Er wird nicht deaktiviert.
_Avoid_: System, System-User

**Auslösender Akteur**:
Der Akteur, der die Operation aufrief, die einen Job eingereiht hat; der Job läuft in seinem Namen, und der Core prüft vor jedem Versuch, ob er das Recht dieser Operation noch hat. Ein Cron-Job und ein Event-Handler haben keinen.
_Avoid_: Auftraggeber, Initiator, Owner

**API-Token**:
Ein Zugangsschlüssel, der genau einem Akteur gehört und dessen Rechte auf bestimmte Operationen und Workspaces einschränkt, nie erweitert, mit Ablaufdatum; sein Akteur kann es widerrufen.
_Avoid_: API-Key, Personal Access Token

**Token-Scope**:
Die Operationen und Workspaces, auf die ein API-Token die Rechte seines Akteurs einschränkt; ohne Angabe schränkt er nicht ein. Im Code heißt er `scope`.
_Avoid_: Berechtigung, Recht (das gewährt eine Rolle), Permission

**Secret**:
Ein vertraulicher Wert mit Namen in genau einem Secret-Scope, etwa ein Forge-Token, den der Core mit dem Secrets-Schlüssel verschlüsselt speichert und nie an einen Client gibt; ein Plugin mit der Capability `secrets` liest ihn in einer Operation. Ein persönliches Secret ist eines im Scope des Akteurs, der es hinterlegt.
_Avoid_: Credential, Passwort, Geheimnis, Secret (für eine Docker-Secret-Datei der Konfiguration)

**Secret-Scope**:
Welche Art von Besitzer ein Secret hat: die Instanz, einen Workspace, einen Nutzer oder einen Service-Account. Ein Plugin fragt ein Secret in genau einem Secret-Scope ab, ohne Vererbung zwischen ihnen. Im Code heißt er `scope`, die Werte `instance`, `workspace`, `user` und `service_account`.
_Avoid_: Ebene (das ist die eines Settings), Token-Scope, Namespace

**Secrets-Schlüssel**:
Die 32 Zufallsbytes aus `SECRETS_KEY`, mit denen die Instanz Secrets verschlüsselt; ohne ihn startet sie nicht. Im Code `SecretsKey`.
_Avoid_: Master-Key, Passphrase

**Widerruf**:
Das endgültige Ungültigmachen eines API-Tokens durch seinen Akteur vor dem Ablaufdatum, samt aller Tokens, die mit ihm angelegt wurden; der nächste Aufruf mit einem von ihnen wird abgelehnt.
_Avoid_: Löschen, Sperren (das ist die Sperre eines Settings), Deaktivieren

**Mitgliedschaft**:
Die Zugehörigkeit eines Akteurs zu einem Workspace mit einer Rolle; ohne Mitgliedschaft ist ein Workspace für den Akteur unsichtbar.
_Avoid_: Zugriff, Freigabe

**Rolle**:
Eine frei definierbare, benannte Zusammenstellung von Rechten, die über eine Mitgliedschaft vergeben wird; eine eigene Rolle definiert der Instanz-Admin, die Startrollen bringt jede Instanz mit.
_Avoid_: Gruppe, Berechtigungsstufe

**Startrolle**:
Eine der Rollen Owner, Editor und Viewer, die jede Instanz kennt und denen ein Plugin seine Rechte per Default zuordnet; ein Recht ohne Zuordnung steht niemandem zu. Ihre Rechte kommen nur aus dieser Zuordnung, der Instanz-Admin definiert sie nicht neu.
_Avoid_: Standardrolle, Basisrolle, Default-Rolle

**Recht**:
Eine von einem Plugin deklarierte, benannte Erlaubnis (z. B. `kanban.board.edit`), auf die jede Operation genau einmal verweist.
_Avoid_: Permission, Scope, Privileg

**Besitzer**:
Der Akteur, dem ein Objekt gehört, etwa weil er es angelegt hat; die Pipeline lässt über `ctx.auth` nur ihn auf das Objekt zu, wenn das Plugin den Besitzer nennt. Der Besitzer eines Secrets ist, was sein Secret-Scope nennt: die Instanz, ein Workspace, ein Nutzer oder ein Service-Account. Im Code heißt er `holder`.
_Avoid_: Owner (das ist die Startrolle), Ersteller, Autor

**Instanz-Admin**:
Ein Akteur, der Workspaces, Mitgliedschaften, eigene Rollen, Plugins, Nutzer, Service-Accounts sowie die Werte der Settings auf der Ebene Instanz und ihre Sperren verwaltet, unabhängig von Mitgliedschaften; die Inhalte eines Workspace sieht auch er nur mit Mitgliedschaft. Er ist ein Nutzer oder ein Service-Account, den die Instanz-Config nennt.
_Avoid_: Superuser, Root

**Einladung**:
Ein einmaliges, befristetes Token mit einer festgelegten Mitgliedschaft, über das ein neuer Nutzer in die Instanz kommt. Der Instanz-Admin legt sie an, erhält das Token genau einmal und übergibt es selbst, als Token oder als Link, den ein Client daraus baut; er kann sie widerrufen. Der Core verschickt keine Mail.
_Avoid_: Invite-Code, Registrierung, Einladungslink

**Einlösung**:
Das einmalige Verwenden einer Einladung, das den Nutzer mit Namen und lokalem Passwort anlegt, ihm die Mitgliedschaft der Einladung gibt und seine Session öffnet; eine eingelöste, widerrufene oder abgelaufene Einladung lässt sich nicht einlösen.
_Avoid_: Annahme, Aktivierung, Registrierung

**Audit**:
Der Nachweis der Instanz, welcher Akteur mit welchem API-Token welche Operation auf welchem Workspace ausgeführt hat.
_Avoid_: Audit-Log, Protokoll, History

**Audit-Eintrag**:
Der Nachweis genau eines Vorgangs im Audit, z. B. einer gelungenen Mutation: Akteur, API-Token, Operation, Ziel, Zeitpunkt und Ergebnis.
_Avoid_: Log-Eintrag (das ist eine Zeile im Log für den Betreiber), Audit-Event, Audit-Record

**Betroffener Akteur**:
Der Akteur, den eine gelungene Mutation des Cores betrifft oder den eine abgelehnte treffen sollte, und den ihr Audit-Eintrag neben dem handelnden Akteur nennt: das Mitglied einer vergebenen oder entzogenen Mitgliedschaft, dann mit Rolle, oder der Service-Account, den der Instanz-Admin verwaltet, dann ohne. Im Code und in der Ausgabe heißt er `member`.
_Avoid_: Subjekt, Ziel (das ist der Workspace eines Eintrags), Mitglied (das ist er nur bei einer Mitgliedschaft)

## Zusammenarbeit

**Presence**:
Die flüchtige Anzeige, welcher Akteur gerade wo ist, z. B. Cursor oder Auswahl in einer View. Clients betreten ein Objekt und setzen sie, eine Operation liest sie über `ctx.realtime` im Workspace des Aufrufs; der Core speichert sie nicht.
_Avoid_: Awareness, Online-Status

**Kollaborations-Dokument**:
Der gemeinsam und gleichzeitig bearbeitbare Zustand eines Objekts, z. B. der Inhalt eines Whiteboards. Eine Mutation des Plugins bindet es mit `ctx.collab` an ein Objekt, mit einem Recht zum Lesen und einem zum Bearbeiten; ein Mitglied, dessen Rolle sie gewährt, öffnet und bearbeitet es über den WebSocket, und der Core speichert seine Yjs-Updates.
_Avoid_: Shared Doc, Live-Dokument

**Projektion**:
Die fachlichen Daten, die ein Plugin aus dem Stand eines Kollaborations-Dokuments in sein eigenes Schema schreibt, etwa den Text einer Notiz, sobald es das Event `core.CollabDocumentChanged` erhält.
_Avoid_: Read Model (das pflegt ein Plugin aus Events über fremde Daten), Kopie, Export

**Kanal**:
Ein benannter Weg, auf dem ein Plugin Clients in einem Workspace Nachrichten ohne Neuladen schickt, benannt mit der Plugin-ID und einem Namen, etwa `workbench/reference.notes`. Nur eine Mutation des Plugins publiziert darauf, über `ctx.realtime`, und erst nach ihrem Festschreiben; der Core speichert keine Nachricht.
_Avoid_: Topic, Room, Stream, Event (das ist ein Fakt in der Outbox, zugestellt an Plugins)

**Kanal-Abo**:
Dass ein Client über seinen WebSocket die Nachrichten eines Kanals erhält. Der Core lässt es nur zu, solange der Akteur aktives Mitglied des Workspace ist, und beendet es, sobald ihm dieser Zugang entzogen wird.
_Avoid_: Event-Abo (das hat ein Plugin), Subscription (außer als Bezeichner im Code), Listener
