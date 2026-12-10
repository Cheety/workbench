# Der Client-Build läuft ohne React Compiler

Biome prüft den Client-Code mit `nursery/useReactCompiler`: Er ist so geschrieben, dass der React Compiler ihn übersetzen könnte. Der Build in `client-build.ts` lässt den Compiler aber nicht laufen. Die Memoisierung ist deshalb Handarbeit (zur Zeit des Audits 19 `useMemo` und 11 `useCallback`), und die Lint-Regel prüft eine Eigenschaft, die niemand nutzt. Der Audit der Code-Regeln (REACT-6, DEC-7) verlangt eine Entscheidung.

## Entscheidung

**Der React Compiler wird nicht eingebaut.** Der Client-Build bleibt ein Aufruf des Bundlers von Bun ohne weiteren Übersetzungsschritt.

**`nursery/useReactCompiler` bleibt eingeschaltet.** Die Regel verbietet, was auch ohne Compiler ein Fehler ist: Refs im Render lesen oder schreiben und `setState` synchron im Effect. Sie hält außerdem den Weg zum Compiler offen.

**Memoisiert wird von Hand und nur mit Grund:** wenn ein Wert als Abhängigkeit eines Effects oder als Prop einer memoisierten Komponente stabil sein muss, oder wenn eine Messung die Berechnung als teuer zeigt.

## Erwogen und verworfen

- **Den Compiler einbauen.** Er läuft als Babel-Plugin. Der Build bräuchte zwei neue Abhängigkeiten und vor dem Bundler einen zweiten Übersetzungsschritt, der für den Entwicklungsmodus und die Chunks der Plugins ebenso gelten müsste. Dem steht kein gemessenes Problem gegenüber: Das Budget für den Start der Shell (`shell-start-budget.test.ts`) wird eingehalten.
- **Die Lint-Regel abschalten.** Dann fiele die Prüfung auf Refs im Render und `setState` im Effect weg, und ein späterer Einbau des Compilers begänne mit Aufräumen.

## Folgen

- Stabile Referenzen bleiben Sache des Autors; ein vergessenes `useMemo` kostet Renderzeit.
- Zeigt eine Messung, dass die Shell an unnötigen Renders leidet, ist der Einbau eine neue Entscheidung mit eigener ADR. Der Code ist darauf vorbereitet.
