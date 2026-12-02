import { describe, expect, test } from "bun:test";
import type { Region, RegionPlace } from "@workbench/sdk/client";
import { LocaleProvider } from "@workbench/ui";
import { renderToStaticMarkup } from "react-dom/server";
import type { RegionContribution } from "./client-plugins.ts";
import {
	RegionContributionBar,
	RegionContributionsProvider,
} from "./region-contributions.tsx";

const SEARCH: RegionContribution = {
	id: "acme/notes.search",
	region: "main",
	place: "toolbar",
	component: () => <button type="button">Search notes</button>,
};

const CLOCK: RegionContribution = {
	id: "acme/clock.time",
	region: "main",
	place: "toolbar",
	component: () => <span>12:00</span>,
};

const STATUS: RegionContribution = {
	id: "acme/clock.status",
	region: "statusBar",
	place: "footer",
	component: () => <span>Synchronised</span>,
};

function markupOf(
	contributions: readonly RegionContribution[],
	region: Region,
	place: RegionPlace,
): string {
	return renderToStaticMarkup(
		<LocaleProvider locale="en">
			<RegionContributionsProvider contributions={contributions}>
				<RegionContributionBar region={region} place={place} />
			</RegionContributionsProvider>
		</LocaleProvider>,
	);
}

describe("the contributions of plugins to a region", () => {
	test("shows a toolbar entry in a group named after the toolbar of the region", () => {
		const markup = markupOf([SEARCH], "main", "toolbar");

		expect([
			markup.includes('aria-label="Toolbar of Main area"'),
			markup.includes("Search notes"),
		]).toEqual([true, true]);
	});

	test("shows the entries in the order the shell gives them", () => {
		const markup = markupOf([SEARCH, CLOCK], "main", "toolbar");

		expect(markup.indexOf("Search notes")).toBeLessThan(
			markup.indexOf("12:00"),
		);
	});

	test.each([
		["header", "main", "Header of Main area"],
		["footer", "statusBar", "Footer of Status bar"],
	] as const)("names the %s of a region after it", (place, region, name) => {
		const contribution = { ...STATUS, region, place };

		expect(markupOf([contribution], region, place)).toContain(
			`aria-label="${name}"`,
		);
	});

	test.each([
		["another region", [STATUS], "main", "footer"],
		["another place of the region", [SEARCH], "main", "header"],
		["no plugin", [], "main", "toolbar"],
	] as const)(
		"shows nothing for a place whose contributions come from %s",
		(_case, contributions, region, place) => {
			expect(markupOf(contributions, region, place)).toBe("");
		},
	);
});
