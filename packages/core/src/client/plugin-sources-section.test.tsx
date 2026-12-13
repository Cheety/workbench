import { describe, expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { SHELL_MESSAGES } from "./messages.ts";
import type { Source } from "./plugin-administration-api.ts";
import {
	NO_SOURCES_NOTICE,
	PluginSourcesSection,
	type SourcesNotice,
} from "./plugin-sources-section.tsx";

const PRIVATE_SOURCE: Source = {
	publisher: "acme",
	url: "https://forge.acme.example/plugins/workbench-source.json",
	hasToken: true,
	plugins: [],
};

const PUBLIC_SOURCE: Source = {
	publisher: "globex",
	url: "https://plugins.globex.example/workbench-source.json",
	hasToken: false,
	plugins: [],
};

function markupOf(
	sources: readonly Source[],
	notice: SourcesNotice = NO_SOURCES_NOTICE,
): string {
	return renderToStaticMarkup(
		<PluginSourcesSection
			sources={sources}
			installedPlugins={new Set()}
			messages={SHELL_MESSAGES.en}
			notice={notice}
			onAdd={async () => true}
			onInstall={() => {}}
			onChangeUrl={() => {}}
			onChangeToken={() => {}}
			onRemove={() => {}}
		/>,
	);
}

function textOf(markup: string): string {
	return markup
		.replaceAll(/<[^>]+>/g, " ")
		.replaceAll(/\s+/g, " ")
		.trim();
}

describe("the list of sources", () => {
	test("says which source has a token and offers to change it or to set one", () => {
		const text = textOf(markupOf([PRIVATE_SOURCE, PUBLIC_SOURCE]));

		expect([
			text.includes("acme Access Private · token stored"),
			text.includes("globex Access Public · no token"),
		]).toEqual([true, true]);
	});

	test("names the source in the token buttons", () => {
		const markup = markupOf([PRIVATE_SOURCE, PUBLIC_SOURCE]);

		expect([
			markup.includes('aria-label="Change token (source acme)"'),
			markup.includes('aria-label="Set token (source globex)"'),
		]).toEqual([true, true]);
	});
});

describe("the form that adds a source", () => {
	test("asks for the token in a password field that no saved password fills in", () => {
		const tokenField = /<input[^>]*name="token"[^>]*>/.exec(markupOf([]))?.[0];

		expect([
			tokenField?.includes('type="password"'),
			tokenField?.includes('autoComplete="new-password"'),
			tokenField?.includes('maxLength="4096"'),
			tokenField?.includes("value="),
		]).toEqual([true, true, true, false]);
	});

	test("holds the form while the source is fetched", () => {
		const markup = markupOf([], { kind: "adding", access: "private" });

		expect([
			markup.includes('aria-busy="true"'),
			textOf(markup).includes("Fetching the source with the token…"),
		]).toEqual([true, true]);
	});
});

describe("the notice under the form", () => {
	test.each<[string, SourcesNotice, string]>([
		[
			"announces a private source as added",
			{ kind: "added", publisher: "acme", access: "private" },
			'<div role="status"><p>The private source acme is added; its plugins are listed under “Available plugins”.</p></div>',
		],
		[
			"announces a changed token",
			{ kind: "token_changed", publisher: "acme" },
			'<div role="status"><p>The token of the source acme is changed; the instance fetches the source with it from now on.</p></div>',
		],
	])("%s", (_, notice, expected) => {
		expect(markupOf([], notice)).toContain(expected);
	});

	test.each<[string, SourcesNotice, string]>([
		[
			"tells that a source without a token may be private",
			{
				kind: "add_failed",
				problemCode: "core.source_not_served",
				access: "public",
			},
			"If the source is private, enter its token as well and add it again.",
		],
		[
			"tells that the token did not open the source",
			{
				kind: "add_failed",
				problemCode: "core.source_not_served",
				access: "private",
			},
			"The source served no workbench-source.json with this token.",
		],
		[
			"tells why the URL could not be changed",
			{ kind: "change_failed", problemCode: "core.source_publisher_changed" },
			"The source under the new URL names a different publisher.",
		],
	])("%s as an alert", (_, notice, expected) => {
		const alert = /<div role="alert">.*?<\/div>/.exec(
			markupOf([], notice),
		)?.[0];

		expect(alert).toContain(expected);
	});
});
