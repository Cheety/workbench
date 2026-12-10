import { useCallback, useEffect, useMemo, useState } from "react";
import { latestRequest } from "./latest-request.ts";
import { reportDefect, type Session } from "./session.ts";
import { type ListedSetting, listPersonalSettings } from "./settings-api.ts";
import { showDefaultTheme, showTheme, themeHintsOf, themeOf } from "./theme.ts";

/**
 * Shows the theme the user's settings name, and again each time the settings
 * dialog lists them, keeping it as the hint for the next page load; shows
 * light and drops the hint once the shell for the user closes. Returns the
 * function that shows the theme among the listed settings and drops any
 * listing still pending.
 */
export function useTheme(
	session: Session,
): (settings: readonly ListedSetting[]) => void {
	const [latest] = useState(latestRequest);
	const hints = useMemo(() => themeHintsOf(window), []);
	useEffect(() => {
		const isLatest = latest.start();
		listPersonalSettings(session).then(
			(settings) => {
				if (isLatest()) showTheme(document, hints, themeOf(settings));
			},
			(error: unknown) => reportDefect(error, reportError),
		);
		return () => {
			latest.start();
			showDefaultTheme(document, hints);
		};
	}, [latest, session, hints]);
	return useCallback(
		(settings: readonly ListedSetting[]) => {
			latest.start();
			showTheme(document, hints, themeOf(settings));
		},
		[latest, hints],
	);
}
