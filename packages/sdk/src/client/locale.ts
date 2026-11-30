export const LOCALES = ["en", "de"] as const;

export type Locale = (typeof LOCALES)[number];

export const DEFAULT_LOCALE: Locale = "en";

/** The texts of one locale, by key. */
export type Messages = Readonly<Record<string, string>>;

/** The texts of a package in every locale, each from its own translation file. */
export type Catalog<M extends Messages> = Readonly<Record<Locale, M>>;

/**
 * The first locale whose primary language subtag matches one of the preferred
 * languages, in their order (as in `navigator.languages`); otherwise the
 * default locale.
 */
export function negotiateLocale(languages: readonly string[]): Locale {
	for (const language of languages) {
		const primary = language.split("-")[0]?.toLowerCase();
		const locale = LOCALES.find((each) => each === primary);
		if (locale !== undefined) return locale;
	}
	return DEFAULT_LOCALE;
}
