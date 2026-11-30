import { describe, expect, test } from "bun:test";
import { type Locale, negotiateLocale } from "./locale.ts";

describe("the locale of the client", () => {
	test.each<[readonly string[], Locale]>([
		[["de-DE", "en-US"], "de"],
		[["fr-FR", "en-GB", "de"], "en"],
		[["DE-at"], "de"],
		[["fr", "it"], "en"],
		[[], "en"],
	])("for the preferred languages %j is %s", (languages, locale) => {
		expect(negotiateLocale(languages)).toBe(locale);
	});
});
