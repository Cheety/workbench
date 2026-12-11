export const LOCALES = ["en", "de"] as const;

export type Locale = (typeof LOCALES)[number];

export const DEFAULT_LOCALE: Locale = "en";

export type Messages = Readonly<Record<string, string>>;

/** Translations of a client part or the shell in every `Locale`, each with the same keys `M`. */
export type Translations<M extends Messages> = Readonly<Record<Locale, M>>;

/**
 * The first `Locale` whose primary language subtag matches one of `languages`
 * in order (case-insensitively, as in `navigator.languages`); otherwise
 * `DEFAULT_LOCALE`.
 */
export function negotiateLocale(languages: readonly string[]): Locale {
	for (const language of languages) {
		const primary = language.split("-")[0]?.toLowerCase();
		const locale = LOCALES.find((each) => each === primary);
		if (locale !== undefined) return locale;
	}
	return DEFAULT_LOCALE;
}
