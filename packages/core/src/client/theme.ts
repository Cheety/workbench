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

export function applyTheme(document: Document, theme: Theme): void {
	document.documentElement.setAttribute(THEME_ATTRIBUTE, theme);
}

/**
 * Keeps the theme of a popout window equal to that of the shell that opened
 * it, since a popout copies the styles of the shell but not its root element.
 */
export function mirrorTheme(
	shell: Document,
	popout: Document,
): { dispose(): void } {
	const copy = () => {
		const theme = shell.documentElement.getAttribute(THEME_ATTRIBUTE);
		if (theme === null) popout.documentElement.removeAttribute(THEME_ATTRIBUTE);
		else popout.documentElement.setAttribute(THEME_ATTRIBUTE, theme);
	};
	copy();
	const observer = new MutationObserver(copy);
	observer.observe(shell.documentElement, {
		attributes: true,
		attributeFilter: [THEME_ATTRIBUTE],
	});
	return { dispose: () => observer.disconnect() };
}
