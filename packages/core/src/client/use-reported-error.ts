import { useEffect } from "react";

/**
 * Hands `error` to the browser's `reportError` once it is on screen, and again
 * only for another error: pass the same value across renders.
 */
export function useReportedError(error: unknown): void {
	useEffect(() => {
		reportError(error);
	}, [error]);
}
