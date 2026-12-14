import { describe, expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { SHELL_MESSAGES } from "./messages.ts";
import { OptionalDependenciesNotice } from "./optional-dependencies-notice.tsx";
import type { OptionalDependency } from "./plugin-administration-api.ts";

const MAPS: OptionalDependency = {
	plugin: "acme/maps",
	range: "^1.0.0",
	state: "active",
};

function markupOf(
	optionalDependencies: readonly OptionalDependency[],
	messages = SHELL_MESSAGES.en,
): string {
	return renderToStaticMarkup(
		<OptionalDependenciesNotice
			plugin="acme/routes"
			optionalDependencies={optionalDependencies}
			messages={messages}
		/>,
	);
}

function textOf(markup: string): string {
	return markup
		.replaceAll(/<[^>]+>/g, " ")
		.replaceAll(/\s+/g, " ")
		.trim();
}

describe("the notice of optional dependencies after activating a plugin", () => {
	test("shows nothing for a plugin without optional dependencies", () => {
		expect(markupOf([])).toBe("");
	});

	test("names an active optional dependency with its range, marked optional, without a hint of missing features", () => {
		expect(textOf(markupOf([MAPS]))).toBe(
			"Optional dependencies acme/routes uses these plugins when they are active but does not require them. acme/maps ^1.0.0 optional active",
		);
	});

	test.each<[OptionalDependency["state"], string]>([
		["inactive", "installed but not active – some features are missing"],
		["not_installed", "not installed – some features are missing"],
		[
			"version_mismatch",
			"installed version does not match – some features are missing",
		],
	])(
		"names a %s optional dependency as missing features and says how to get them",
		(state, stateText) => {
			expect(textOf(markupOf([{ ...MAPS, state }]))).toBe(
				`Optional dependencies acme/routes uses these plugins when they are active but does not require them. acme/maps ^1.0.0 optional ${stateText} The missing features become available once you install or activate the plugins and restart the instance.`,
			);
		},
	);

	test("lists each optional dependency as an item under its own heading, in German as well", () => {
		const markup = markupOf(
			[MAPS, { plugin: "acme/tags", range: "^2.0.0", state: "not_installed" }],
			SHELL_MESSAGES.de,
		);

		expect({
			heading: textOf(markup.match(/<h2[^>]*>(.*?)<\/h2>/s)?.[1] ?? ""),
			items: markup.match(/<li/g)?.length,
			text: textOf(markup),
		}).toEqual({
			heading: "Optionale Abhängigkeiten",
			items: 2,
			text: "Optionale Abhängigkeiten acme/routes nutzt diese Plugins, wenn sie aktiv sind, setzt sie aber nicht voraus. acme/maps ^1.0.0 optional aktiv acme/tags ^2.0.0 optional nicht installiert – einige Funktionen fehlen Die fehlenden Funktionen kommen hinzu, sobald du die Plugins installierst oder aktivierst und die Instanz neu startest.",
		});
	});

	test("marks missing optional dependencies as a hint, not in the colour of an error", () => {
		const markup = markupOf([
			{ ...MAPS, state: "inactive" },
			{ plugin: "acme/tags", range: "^2.0.0", state: "version_mismatch" },
		]);

		expect(markup).not.toContain("destructive");
	});
});
