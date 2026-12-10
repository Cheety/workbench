import { useEffect, useEffectEvent, useState } from "react";
import { latestRequest } from "./latest-request.ts";
import { findSession, reportDefect, type Session } from "./session.ts";

export type SessionCheck = {
	readonly isChecking: boolean;
	readonly onChecked: (session: Session | null) => void;
	readonly onFailed: () => void;
};

/**
 * Asks the instance for the session of the browser each time `isChecking`
 * turns true, and reports the session found, or null without one. An answer
 * to a check that another one replaced, or that was dropped, is not reported.
 */
export function useSessionCheck({ isChecking, ...check }: SessionCheck): void {
	const [checks] = useState(latestRequest);
	const onChecked = useEffectEvent(check.onChecked);
	const onFailed = useEffectEvent(check.onFailed);
	useEffect(() => {
		if (!isChecking) return;
		const isLatest = checks.start();
		findSession().then(
			(session) => {
				if (isLatest()) onChecked(session);
			},
			(error: unknown) => {
				reportDefect(error, reportError);
				if (isLatest()) onFailed();
			},
		);
		return () => {
			checks.start();
		};
	}, [isChecking, checks]);
}
