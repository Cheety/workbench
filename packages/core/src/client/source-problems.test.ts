import { describe, expect, test } from "bun:test";
import { SHELL_MESSAGES } from "./messages.ts";
import {
	addSourceProblemText,
	changeSourceTokenProblemText,
	type SourceAccess,
} from "./source-problems.ts";

describe("the notice after adding a source failed", () => {
	test.each<[string | null, SourceAccess, string]>([
		[
			"core.source_not_served",
			"public",
			"Unter dieser URL liefert die Quelle keine workbench-source.json. Ist die Quelle privat, gib zusätzlich ihr Token an und füge sie erneut hinzu.",
		],
		[
			"core.source_not_served",
			"private",
			"Die Quelle hat mit diesem Token keine workbench-source.json geliefert. Prüfe die URL und ob das Token die Quelle lesen darf. Die Quelle ist nicht hinzugefügt, das Token nicht gespeichert.",
		],
		[
			"core.too_many_secrets",
			"private",
			"Die Instanz hat schon so viele Secrets gespeichert, wie sie darf (100), darunter die Tokens privater Quellen. Entferne eine Quelle oder ein Secret der Instanz, das du nicht mehr brauchst, und versuche es dann erneut.",
		],
		[
			"core.source_server_error",
			"private",
			"Die Quelle hat mit einem Serverfehler geantwortet.",
		],
		[null, "public", "Die Quelle konnte nicht hinzugefügt werden."],
	])(
		"for %s with %s access says what to do",
		(problemCode, access, expected) => {
			expect(addSourceProblemText(problemCode, access, SHELL_MESSAGES.de)).toBe(
				expected,
			);
		},
	);
});

describe("the notice after changing the token of a source failed", () => {
	test.each<[string | null, string]>([
		[
			"core.source_not_served",
			"Die Quelle hat das neue Token abgelehnt oder liefert unter ihrer URL keine workbench-source.json. Das bisherige Token bleibt gespeichert. Prüfe das Token und versuche es erneut.",
		],
		[
			"core.source_url_changed",
			"Während der Prüfung wurde die URL der Quelle geändert. Das neue Token ist nicht gespeichert, das bisherige bleibt. Schließe den Dialog, prüfe die neue URL und gib das Token dann erneut ein.",
		],
		["core.source_unreachable", "Die Quelle ist nicht erreichbar."],
		[null, "Das Token konnte nicht geändert werden."],
	])("for %s says what to do", (problemCode, expected) => {
		expect(changeSourceTokenProblemText(problemCode, SHELL_MESSAGES.de)).toBe(
			expected,
		);
	});
});
