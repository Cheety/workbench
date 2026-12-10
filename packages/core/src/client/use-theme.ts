import { useEffect, useMemo } from "react";
import type { Loadable } from "./loadable.ts";
import type { ListedSetting } from "./settings-api.ts";
import { showDefaultTheme, showTheme, themeHintsOf, themeOf } from "./theme.ts";

/**
 * Shows the theme the personal settings of the user name, and again each time
 * they are loaded anew, keeping it as the hint for the next page load; shows
 * light and drops the hint once the shell for the user closes.
 */
export function useTheme(
	personalSettings: Loadable<readonly ListedSetting[]>,
): void {
	const hints = useMemo(() => themeHintsOf(window), []);
	useEffect(() => {
		const showLoadedTheme = () => {
			const settings = personalSettings.state();
			if (settings.kind === "loaded")
				showTheme(document, hints, themeOf(settings.value));
		};
		showLoadedTheme();
		const unwatch = personalSettings.watch(showLoadedTheme);
		return () => {
			unwatch();
			showDefaultTheme(document, hints);
		};
	}, [personalSettings, hints]);
}
