export const LOCALES = ["en", "de"] as const;

export type Locale = (typeof LOCALES)[number];

export const DEFAULT_LOCALE: Locale = "en";

export type Messages = Readonly<Record<string, string>>;

export type Translations<M extends Messages> = Readonly<Record<Locale, M>>;

export function negotiateLocale(languages: readonly string[]): Locale {
	for (const language of languages) {
		const primary = language.split("-")[0]?.toLowerCase();
		const locale = LOCALES.find((each) => each === primary);
		if (locale !== undefined) return locale;
	}
	return DEFAULT_LOCALE;
}
