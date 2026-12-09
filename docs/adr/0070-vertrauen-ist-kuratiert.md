# Vertrauen ist kuratiert

Mit #91 kommt Code anderer Herausgeber in eine Instanz: Der Instanz-Admin installiert Plugins aus [Quellen](0069-quellen-holt-ein-quellen-client-in-der-operation.md), ohne dass der Betreiber ein Image baut. Bisher liefen nur die eingebauten Plugins des Images, und Spec #1 setzte voraus, dass Plugins vertrauenswürdig sind (ADR-0030, ADR-0046, ADR-0047). Zu entscheiden war, ob diese Annahme für fremden Code bleibt oder ob die Instanz Plugins voneinander und von sich selbst trennt, und was die Instanz an einem Artefakt prüft.

## Entscheidung

**Plugins laufen ohne Isolation im Prozess.** Der Server-Teil eines installierten Plugins läuft im Prozess der Instanz, mit ihrer Verbindung zur Datenbank, ihrer Umgebung und ihrem Netz; sein Client-Teil läuft in der Seite der Shell, mit derselben React-Instanz und derselben Session. Capabilities wie `secrets` oder `exec` sind Sperren im Contract von `ctx`, keine Grenzen: Ein Plugin, das will, liest alle Daten der Instanz, auch `core.secrets` und den Secrets-Schlüssel. Das ist die Annahme von Spec #1, jetzt auch für Plugins aus Quellen.

**Vertrauen gilt je Plugin, und der Instanz-Admin erteilt es ausdrücklich.** Eine Quelle macht Plugins nur sichtbar. `core.installPlugin` verlangt Plugin, Version und Digest, wie `core.listSources` sie nennt, und `isFullAccessAcknowledged: true`. Die Shell fragt das in einem Dialog ab, der Herausgeber, Name, Version und Digest nennt und den Hinweis „Dieses Plugin sieht alle Daten der Instanz“. Die Instanz holt die Quelle erneut und lehnt ab, wenn sie inzwischen eine andere Version oder einen anderen Digest nennt (`plugin_offer_changed`), sodass genau das installiert wird, was der Instanz-Admin gesehen hat. Vorausgesetzte Plugins installiert sie nicht mit: Sie nennt die fehlenden, und der Instanz-Admin installiert jedes selbst; bietet keine Quelle eines an, ist das Plugin nicht installierbar.

**Die Prüfungen sichern Herkunft und Form, nicht Gutartigkeit.** Die Instanz prüft den SHA-256 gegen den bestätigten Digest, die Größe gegen `PLUGIN_ARTIFACT_MAX_BYTES`, jeden Pfad des Archivs gegen das Zielverzeichnis, den Katalog gegen sein Schema und Name und Version der `artifact.json` gegen die Quelle, jeweils mit eigenem Code. Das schützt vor einem vertauschten, beschädigten oder beim Entpacken übergriffigen Artefakt, nicht vor dem Code darin. Das Audit nennt zu jeder Installation Plugin, Version, Digest und Quelle, und `core.plugins` hält das Artefakt, sodass sich später nachvollziehen lässt, wer welchen Code wann zugelassen hat.

## Erwogen und verworfen

- **Plugins in eigenen Prozessen oder Workern mit einem Protokoll zur Instanz.** Isolation auf dem Server hieße, `ctx.sql`, Transaktionen der Pipeline, Events, Jobs und Hooks über eine Prozessgrenze zu reichen, mit eigenen Rechten auf Datenbank-Ebene je Plugin. Das ist eine eigene Architektur, kein Zusatz zu #91, und die Client-Teile teilten sich trotzdem die Seite der Shell.
- **Client-Teile in Iframes oder Shadow-Realms.** Trennt den Browser-Code, aber Views teilen dann weder React noch Design-System noch Docking; jeder Aufruf der Shell würde zu Nachrichten zwischen Fenstern. Der Server-Teil bliebe ungetrennt, der Gewinn also gering.
- **Vertrauen je Quelle statt je Plugin.** Eine Quelle hinzuzufügen hieße dann, jede künftige Version jedes ihrer Plugins zuzulassen. Wer ein Plugin eines Kollegen will, vertraute so allen seinen Plugins und jeder Änderung an seinem Konto.
- **Abhängigkeiten automatisch nachziehen.** Bequemer, aber jedes nachgezogene Plugin liefe mit vollem Zugriff, ohne dass der Instanz-Admin Herausgeber, Version und Digest gesehen hätte.
- **Signaturen der Quellen prüfen.** Das Feld `signature` der `workbench-source.json` ist heute immer `null`, und die Instanz kennt keine Schlüssel der Herausgeber. Bis dahin hängt die Echtheit an HTTPS und am Digest, den der Instanz-Admin bestätigt.

## Folgen

- Instanz-Admin ist nur, wem der Betreiber auch die Datenbank anvertraut. Das README beschreibt das Vertrauensmodell für Betreiber.
- Ein feindliches oder kompromittiertes Plugin kann alles, was die Instanz kann. Die Instanz begrenzt das nicht; sie macht sichtbar, wer es zugelassen hat.
- Eine Quelle, die nach der Bestätigung ein anderes Artefakt unter derselben URL ausliefert, scheitert am Digest (`artifact_digest_mismatch`); eine, die ein neues Angebot veröffentlicht, an `plugin_offer_changed`, bis der Instanz-Admin es bestätigt.
- Isolation bleibt möglich, als eigene Entscheidung, die diese ablöst.
