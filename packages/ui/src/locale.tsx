import {
	type Catalog,
	DEFAULT_LOCALE,
	type Locale,
	type Messages,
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

/** The texts of the catalog in the locale the shell chose. */
export function useMessages<M extends Messages>(catalog: Catalog<M>): M {
	return catalog[useLocale()];
}
