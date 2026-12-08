import {
	DEFAULT_LOCALE,
	type Locale,
	type Messages,
	type Translations,
} from "@workbench/sdk/client";
import { createContext, type ReactNode, useContext } from "react";

const LocaleContext = createContext<Locale>(DEFAULT_LOCALE);

export function LocaleProvider({
	locale,
	children,
}: {
	readonly locale: Locale;
	readonly children: ReactNode;
}) {
	return <LocaleContext value={locale}>{children}</LocaleContext>;
}

export function useLocale(): Locale {
	return useContext(LocaleContext);
}

export function useMessages<M extends Messages>(
	translations: Translations<M>,
): M {
	return translations[useLocale()];
}
