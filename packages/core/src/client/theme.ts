import {
	DEFAULT_THEME,
	THEME_ATTRIBUTE,
	THEMES,
	type Theme,
} from "@workbench/ui/themes";
import type { SettingLabels } from "./client-plugins.ts";
import type { ShellMessages } from "./messages.ts";
import type { ListedSetting } from "./settings-api.ts";

export const THEME_SETTING_ID = "core.theme";

/** The effective theme among the listed settings, light if none names a shipped theme. */
export function themeOf(settings: readonly ListedSetting[]): Theme {
	const value = settings.find((listed) => listed.setting === THEME_SETTING_ID)
		?.effective.value;
	return THEMES.find((theme) => theme === value) ?? DEFAULT_THEME;
}

/** The texts of the theme setting, which the core declares and the shell labels. */
export function themeSettingLabels(messages: ShellMessages): SettingLabels {
	const names: Record<Theme, string> = {
		light: messages.lightTheme,
		dark: messages.darkTheme,
	};
	return {
		label: messages.themeSetting,
		choices: THEMES.map((theme) => ({ value: theme, label: names[theme] })),
	};
}

/**
 * Where the browser keeps the theme shown last, a hint for the next page load
 * until the instance names the theme; the setting stays the source of truth.
 */
export type ThemeHints = Pick<Storage, "getItem" | "setItem" | "removeItem">;

const THEME_HINT_KEY = "workbench.theme";

/** The local storage of the window, or none if the browser refuses it. */
export function themeHintsOf(window: Window): ThemeHints | null {
	try {
		return window.localStorage;
	} catch (error) {
		if (error instanceof DOMException && error.name === "SecurityError")
			return null;
		throw error;
	}
}

/** Shows the theme and keeps it as the hint for the next page load. */
export function showTheme(
	document: Document,
	hints: ThemeHints | null,
	theme: Theme,
): void {
	applyTheme(document, theme);
	hints?.setItem(THEME_HINT_KEY, theme);
}

/**
 * Shows light and drops the hint, so that the next user who logs in on this
 * browser does not see the theme of the one before.
 */
export function showDefaultTheme(
	document: Document,
	hints: ThemeHints | null,
): void {
	applyTheme(document, DEFAULT_THEME);
	hints?.removeItem(THEME_HINT_KEY);
}

/** Shows the theme of the hint, if it names a shipped theme, and else nothing. */
export function showHintedTheme(
	document: Document,
	hints: ThemeHints | null,
): void {
	const hinted = hints?.getItem(THEME_HINT_KEY);
	const theme = THEMES.find((shipped) => shipped === hinted);
	if (theme !== undefined) applyTheme(document, theme);
}

function applyTheme(document: Document, theme: Theme): void {
	document.documentElement.setAttribute(THEME_ATTRIBUTE, theme);
}
