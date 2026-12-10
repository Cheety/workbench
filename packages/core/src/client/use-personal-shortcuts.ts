import { useCallback, useEffect, useState } from "react";
import type { PersonalShortcuts } from "./commands.ts";
import { listShortcuts } from "./commands-api.ts";
import { latestRequest } from "./latest-request.ts";
import { reportDefect, type Session } from "./session.ts";

/**
 * Loads the personal shortcuts of the session's user on mount, whenever the
 * session changes and on `refresh()`. A failed load calls `onLoadFailed`,
 * which must stay the same function across renders: a new one loads anew.
 */
export function usePersonalShortcuts(
	session: Session,
	onLoadFailed: () => void,
): {
	readonly personal: PersonalShortcuts;
	readonly refresh: () => Promise<void>;
} {
	const [personal, setPersonal] = useState<PersonalShortcuts>({
		kind: "loading",
	});
	const [requests] = useState(latestRequest);

	const refresh = useCallback(() => {
		const isLatest = requests.start();
		return listShortcuts(session).then(
			(shortcuts) => {
				if (isLatest()) setPersonal({ kind: "loaded", shortcuts });
			},
			(error: unknown) => {
				reportDefect(error, reportError);
				if (!isLatest()) return;
				setPersonal({ kind: "failed" });
				onLoadFailed();
			},
		);
	}, [session, onLoadFailed, requests]);
	useEffect(() => {
		void refresh();
	}, [refresh]);

	return { personal, refresh };
}
