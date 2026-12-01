# Docking mit dockview als eigene Docking-Fläche je Region, gekapselt in der Shell hinter `ctx.layout` und `useLayout()`

Stories 56 und 57 verlangen (#26), dass Nutzer Views ziehen, splitten, schließen, schwebend oder als Popout öffnen und dass eine View in jeder erlaubten Region läuft und sich kompakt darstellt, wenn sie klein ist. Spec #1 legt dockview fest, gekapselt hinter `ctx.layout` und `useLayout()`, und verlangt Tests gegen sichtbare Zustände, nicht gegen dockview. dockview ist seit dem 2026-11-26 freigegeben. Seit Version 8 ist das Paket `dockview` nur noch der Kern ohne React; die Shell nutzt `dockview-react` 8.11.0, das `dockview` und `dockview-core` mitbringt.

## dockview nur in der Shell

dockview steht ausschließlich in `packages/core/src/client/docking`; nur sein Stylesheet nennt außerdem der Build der Shell (`client-build.ts`). Ein Layout-Plugin erhält in seinen Props `layout` (`ctx.layout` der Spec): `layout.Region` rendert eine Region an der Stelle, an der das Layout sie haben will, `layout.openView(id)` zeigt eine View oder öffnet eine geschlossene wieder. Eine View erfährt über `useLayout()` ihre Region und `isCompact`. Die Typen (`Region`, `REGIONS`, `LayoutApi`, `ViewLayout`) stehen in `@workbench/sdk/client`, der Hook `useLayout()` in `@workbench/ui`, neben `useMessages()`, sein Provider in `@workbench/ui/shell`, den nur die Shell importiert; der Client-Teil eines Plugins darf diesen Pfad nicht importieren (`foreign_client_import`): Das SDK hat bisher keine Laufzeit-Abhängigkeit von React, und die Architekturprüfung `foreign_ui_library` erkennt eine UI-Bibliothek gerade daran, dass ihr Paket `react` nennt; mit `react` in den Abhängigkeiten des SDK lehnte sie jeden Import des SDK aus dem Server-Teil eines Plugins ab. Der Architekturtest `findDockingEngineImports` lehnt jeden Import eines Pakets `dockview` oder `dockview-…` in `packages/` ab, auch in Tests und über einen Pfad nach `node_modules`; erlaubt ist er nur in `packages/core/src/client/docking` außerhalb der Tests und in den Tests von `packages/architecture`, deren Fixtures Importe als Text enthalten. Die End-to-End-Tests prüfen Rollen, Namen und Texte im Browser (Reiter, Regionen, Landmarks, Dialoge), keine Klassen oder Objekte von dockview.

Erwogen wurden:

- dockview in `@workbench/ui`. Das Designsystem enthält Komponenten, die Plugins benutzen; ein Plugin soll Regionen aber nicht selbst docken, sondern nur über die Shell, die weiß, welche View wohin darf.
- `useLayout()` im SDK mit `react` als Abhängigkeit. Dann müsste die Prüfung der UI-Bibliotheken das SDK ausnehmen, also schwächer werden.

## Eine Docking-Fläche je Region

Jede Region ist ein eigener `DockviewReact`. Innerhalb einer Region splittet, ordnet und schwebt dockview selbst. Zwischen Regionen bietet dockview einen fremden Reiter nur über `onUnhandledDragOver` an; die Shell nimmt ihn genau dann an, wenn die Region zu den erlaubten der View gehört, und verschiebt die View beim Drop (`removePanel` in der alten, `addPanel` in der neuen Region, am Rand der getroffenen Gruppe oder als Reiter in ihr). Da dockview fremde Reiter nur über einer Gruppe anfragt, nicht über einer leeren Fläche, hält die Shell in jeder Region mindestens eine Gruppe im Raster (`noPanelsOverlay: "emptyGroup"` und eine neue, wenn die letzte schwebt oder geht); die leere Gruppe zeigt „Hier ist keine View“. Schweben bleibt in der Region, ein Popout öffnet `GET /popout`, eine leere Seite der Instanz unter derselben Content-Security-Policy, in die dockview View und Stylesheets verschiebt; schließt der Nutzer das Fenster, kehrt die View in ihre Region zurück. Die Landmarks (`header`, `nav`, `main`, `aside`, `footer`) bleiben Sache des Layout-Plugins.

Erwogen wurden:

- ein einziger dockview für alle Regionen, mit den Rand-Gruppen (`addEdgeGroup`) als Topbar, Navigation, Sidebar und Statusleiste. Eine Rand-Gruppe lässt sich nicht teilen, die Landmarks des Layouts gingen im DOM von dockview auf, und eine Region wäre nur noch eine Konvention über Gruppen, die der Nutzer frei umbauen kann.
- das Layout-Plugin baut die Regionen selbst aus dockview. Dann importierte jedes Layout-Plugin dockview, und jedes müsste die Regel der erlaubten Regionen selbst durchsetzen.

## Erlaubte Regionen

Eine View nennt in `regions` mindestens eine Region; die erste ist die, in der sie öffnet, wenn das Layout sie rendert, sonst öffnet `openView` sie in der ersten erlaubten, die es gibt. Die Shell prüft die Liste beim Laden des Client-Teils (`InvalidClientPluginError` für eine leere Liste oder eine unbekannte Region). Eine Region außerhalb der Liste nimmt die View beim Ziehen nicht an, und der Dialog der Layout-Aktionen bietet sie nicht an. Erwogen wurde, dass das Layout-Plugin die Startplätze aller Views festlegt; es kennt die Views fremder Plugins aber nicht, und bis Layouts gespeichert werden (#27) genügt der erste Eintrag.

## Kompakte Darstellung

Die Shell misst jede View über die Größe, die dockview ihr gibt, und setzt `isCompact`, solange sie schmaler als 320 oder niedriger als 160 CSS-Pixel ist (`isCompactSize`), aber nicht vor ihrem ersten Layout, wenn dockview 0 × 0 meldet. Was kompakt heißt, entscheidet die View. Erwogen wurde eine Klasse je Region (Sidebar ist immer kompakt); eine schwebende View oder ein schmal geteilter Hauptbereich wäre dann falsch eingeordnet. Erwogen wurden auch CSS-Container-Queries allein; dann könnte eine View nur ihr Aussehen, nicht ihren Inhalt anpassen.

## Tastatur und Barrierefreiheit

Die Tastaturbedienung von dockview (`keyboardNavigation`) gehört zu den kostenpflichtigen Modulen. Die Shell legt deshalb in den Kopf jeder Gruppe eine Schaltfläche „Layout“ (Name „Layout actions for …“), die einen nativen modalen `<dialog>` öffnet: verschieben in jede andere erlaubte Region, rechts oder unten teilen, wenn die Gruppe weitere Views hat, schweben lassen oder andocken, Popout, schließen. Ein modaler Dialog liegt in der obersten Ebene und wird in einer kleinen Region nicht abgeschnitten; Escape schließt ihn. Die Schaltfläche zum Schließen im Reiter blendet die Shell aus, weil ein Button in einem `role="tab"` gegen ARIA verstößt; geschlossen wird über den Dialog, wieder geöffnet über die Navigation. Den Fokus der Reiter zeichnet die Shell mit dem Ring des Designsystems; dafür liegt das Stylesheet von dockview in der Ebene `components` von Tailwind, sonst schlüge es als ungeschichtetes Stylesheet jede Utility. dockview setzt auf schwebende Gruppen `aria-level`, das ARIA für `role="dialog"` nicht erlaubt und bei 0 beginnt; die Shell entfernt das Attribut, bis dockview es nicht mehr setzt.

## Consequences

- Das Layout gilt bis zum Neuladen; Speichern je Workspace und Zurücksetzen folgen mit #27, voraussichtlich über `toJSON` je Region.
- Ziehen zwischen Regionen verschiebt eine einzelne View; eine ganze Gruppe zieht nur innerhalb ihrer Region.
- Ein Reiter hat keine Schaltfläche zum Schließen; geschlossen wird über den Dialog der Layout-Aktionen.
- Schweben lassen geht nur über den Dialog, nicht per Ziehen.
- Jede View muss `regions` nennen; eine View ohne erlaubte Region lädt nicht.
- Eine Version von dockview, die `aria-level`, die Ebenen ihres Stylesheets oder das Anfragen fremder Reiter ändert, zeigt sich im End-to-End-Test, nicht in einem Test gegen dockview.
- `/popout` ist eine leere Seite; die Shell gibt dem Fenster ihre Sprache (`lang`), sobald dockview es geöffnet hat, und verschiebt die View hinein; blockiert der Browser das Fenster, bleibt die View, wo sie ist, und die Region meldet das in einem `role="alert"`.
- Eine View, die in eine andere Region wandert, wird dort neu gerendert und verliert ihren React-Zustand. Zustand, der den Wechsel überdauern soll, hält die View außerhalb ihrer Komponente.
- Ein Layout-Plugin rendert jede Region höchstens einmal und blendet sie nicht aus: Eine Region, die verschwindet, nimmt die Views mit, die der Nutzer hineingezogen hat; erscheint sie wieder, kehren nur die Views zurück, deren erste erlaubte Region sie ist.
