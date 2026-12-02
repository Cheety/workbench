# Region-Beiträge stehen im Client-Teil; die Shell ordnet sie und rendert sie um die Docking-Fläche jeder Region

Story 65 verlangt (#31), dass Plugins Header, Toolbar und Footer einer Region beitragen, auch ohne eigene View, dass die Beiträge mehrerer Plugins in definierter Reihenfolge erscheinen und dass der Beitrag eines deaktivierten Plugins ohne Fehler verschwindet. ADR-0033 macht jede Region zu einer eigenen Docking-Fläche, die `layout.Region` rendert.

## Deklaration im Client-Teil

Ein Plugin nennt seine Beiträge in `defineClientPlugin({ contributions })`, jeden mit `id` in camelCase, `region` aus `REGIONS`, `place` aus `REGION_PLACES` (`header`, `toolbar`, `footer`), optional einer ganzen Zahl `order` und einer Komponente ohne Props. Die Shell führt ihn als `<plugin>.<id>` und lehnt einen Client-Teil mit ungültigem Beitrag ab (`InvalidClientPluginError`). Ein Beitrag hängt an keiner View; ein Plugin ohne `views` trägt genauso bei.

Erwogen wurden:

- Beiträge als Views mit einer Region nur für sie. Eine View ist ein Reiter in der Docking-Fläche, den der Nutzer zieht und schließt; ein Toolbar-Eintrag soll stehen bleiben.
- Beiträge, die `openView` oder den Workspace als Props erhalten. Kein Beitrag des Referenz-Plugins braucht das; Props lassen sich später ergänzen, ohne einen bestehenden Beitrag zu brechen.

## Reihenfolge

`loadClientPlugins` sortiert alle Beiträge nach `order` aufsteigend (ohne Angabe 0), bei Gleichstand nach ihrem Namen `<plugin>.<id>`. Die Reihenfolge hängt so weder von der Aktivierung noch von der Reihenfolge in `PLUGINS` ab, und ein Plugin rückt mit `order` vor oder hinter die anderen. Erwogen wurde die Reihenfolge der Aktivierung; sie ändert sich, sobald ein Plugin neue Abhängigkeiten nennt, und kein Plugin könnte sich davor- oder dahinterstellen.

## Rendern in der Region

`layout.Region` rendert über der Docking-Fläche die Stellen `header` und `toolbar` und darunter `footer`, je als Gruppe (`<fieldset>`, Rolle `group`) mit Namen wie „Toolbar of Main area“, und nur, wenn dort mindestens ein Beitrag steht; eine Region ohne Beiträge behält ihren ganzen Platz für Views. Ein Layout-Plugin muss dafür nichts tun. Die Beiträge erreichen die Region über einen Kontext der Shell (`RegionContributionsProvider`), nicht über dockview. Erwogen wurde `role="toolbar"`; ARIA erwartet dann eine Bedienung mit Pfeiltasten, die die Shell den Einträgen fremder Plugins nicht geben kann.

Ein deaktiviertes Plugin lädt die Shell nicht (`GET /api/plugins`); seine Beiträge gibt es dann nicht, und anders als eine fehlende View hinterlässt ein Beitrag keinen Platzhalter, weil kein Layout ihn speichert.

## Consequences

- Header, Toolbar und Footer stehen in jeder Region, die das Layout rendert, auch in Topbar und Statusleiste; dort nehmen sie der Docking-Fläche Höhe.
- Ein Beitrag, der beim Rendern wirft, reißt die Shell mit wie eine View; eine Fehlergrenze je Beitrag fehlt noch.
- Zwei Beiträge eines Plugins mit derselben `id` lehnt die Shell nicht ab, wie bei Commands.
