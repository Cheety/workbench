import type { Locale, Region, Translations } from "@workbench/sdk/client";
import de from "./messages/de.json";
import en from "./messages/en.json";

export const SHELL_MESSAGES = { en, de } satisfies Translations<typeof en>;

export type ShellMessages = (typeof SHELL_MESSAGES)["en"];

export function regionName(region: Region, messages: ShellMessages): string {
	const names: Record<Region, string> = {
		topbar: messages.regionTopbar,
		navigation: messages.regionNavigation,
		main: messages.regionMain,
		sidebar: messages.regionSidebar,
		statusBar: messages.regionStatusBar,
	};
	return names[region];
}

export function filled(
	text: string,
	values: Readonly<Record<string, string>>,
): string {
	return text.replaceAll(/\{(\w+)\}/g, (placeholder, name: string) =>
		Object.hasOwn(values, name) ? (values[name] ?? placeholder) : placeholder,
	);
}

export type PluralForms = { readonly one: string; readonly other: string };

export function pluralForm(
	count: number,
	locale: Locale,
	forms: PluralForms,
): string {
	// The supported locales know only the categories "one" and "other".
	return new Intl.PluralRules(locale).select(count) === "one"
		? forms.one
		: forms.other;
}
