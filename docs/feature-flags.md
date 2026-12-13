# Feature-Flags

Eine Funktion, die noch nicht fertig ist, landet hinter einem Laufzeit-Flag auf `main`, statt auf einem langlebigen Branch zu warten (siehe [docs/release.md](release.md)). Das Flag entscheidet zur Laufzeit der Instanz, ob die Funktion wirkt; die Version des Images bleibt dieselbe. Wie ein Flag im Code gelesen wird, legt dieses Dokument nicht fest; das entscheidet die erste Funktion, die eines braucht.

## Stufen

| Stufe          | Default | bedeutet                                                                    |
| -------------- | ------- | --------------------------------------------------------------------------- |
| `experimental` | aus     | unvollständig oder unsicher; nur zum Ausprobieren einschalten               |
| `beta`         | aus     | vollständig und getestet; Rückmeldung erwünscht, Verhalten kann sich ändern |
| `stable`       | an      | fertig; das Flag schaltet die Funktion nur noch ab                          |
| entfernt       | –       | das Flag ist aus Code und Konfiguration verschwunden, die Funktion bleibt   |

Eine Stufe wird nicht übersprungen, außer beim Rückzug: Eine Funktion, die nicht kommt, verschwindet samt Flag aus jeder Stufe.

## Regeln

- Jeder Wechsel der Stufe ist ein eigener Commit `feat(<modul>): …`, damit er im Changelog unter „Features“ steht und eine Minor-Version auslöst.
- Derselbe Commit trägt die Zeile im Register unten nach: Stufe und, je nach Wechsel, die Version in „eingeführt in“, „Default an seit“ oder „entfernt in“. Die Version ist die, die der nächste Release-PR vorschlagen wird; stimmt sie nach dem Merge des Release-PRs nicht, korrigiert sie ein eigener PR.
- Ein Flag ist ein fachlicher Schalter mit Namen aus der Fachsprache ([GLOSSARY.md](../GLOSSARY.md)) und gehört genau einem Modul.
- Tests prüfen beide Zustände des Flags, solange es nicht entfernt ist.

## Register

Eine Zeile je Flag, auch nach dem Entfernen. Die Tabelle darf leer sein.

| Flag | Stufe | Modul | eingeführt in | Default an seit | entfernt in | Beschreibung |
| ---- | ----- | ----- | ------------- | --------------- | ----------- | ------------ |
