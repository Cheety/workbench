import { useEffect, useEffectEvent, useState } from "react";
import { latestRequest } from "./latest-request.ts";
import { findSession, reportDefect, type Session } from "./session.ts";

export type SessionCheck = {
	readonly check: number | null;
	readonly onChecked: (session: Session | null) => void;
	readonly onFailed: (check: number) => void;
};

/**
 * Asks the instance for the session of the browser for each `check` that is
 * not null, and reports the session found, or null without one. An answer to a
 * check that another one replaced, or that was dropped, is not reported.
 */
export function useSessionCheck({ check, ...callbacks }: SessionCheck): void {
	const [checks] = useState(latestRequest);
	const onChecked = useEffectEvent(callbacks.onChecked);
	const onFailed = useEffectEvent(callbacks.onFailed);
	useEffect(() => {
		if (check === null) return;
		const isLatest = checks.start();
		findSession().then(
			(session) => {
				if (isLatest()) onChecked(session);
			},
			(error: unknown) => {
				reportDefect(error, reportError);
				if (isLatest()) onFailed(check);
			},
		);
		return () => {
			checks.start();
		};
	}, [check, checks]);
}
