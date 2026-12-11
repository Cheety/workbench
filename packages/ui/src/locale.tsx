import {
	DEFAULT_LOCALE,
	type Locale,
	type Messages,
	type Translations,
} from "@workbench/sdk/client";
import { createContext, type ReactNode, useContext } from "react";

const LocaleContext = createContext<Locale>(DEFAULT_LOCALE);

/** Supplies the active `Locale` to `useLocale()` and `useMessages()`; outside one, `DEFAULT_LOCALE` applies. */
export function LocaleProvider({
	locale,
	children,
}: {
	readonly locale: Locale;
	readonly children: ReactNode;
}) {
	return <LocaleContext value={locale}>{children}</LocaleContext>;
}

/** The active `Locale` from the nearest `LocaleProvider`, or `DEFAULT_LOCALE` outside one. */
export function useLocale(): Locale {
	return useContext(LocaleContext);
}

/** The texts of `translations` in the active `Locale` from `useLocale()`. */
export function useMessages<M extends Messages>(
	translations: Translations<M>,
): M {
	return translations[useLocale()];
}
