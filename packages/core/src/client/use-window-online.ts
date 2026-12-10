import { useEffect, useEffectEvent } from "react";

/** Runs `onOnline` each time the browser reports that it is back online. */
export function useWindowOnline(onOnline: () => void): void {
	const cameOnline = useEffectEvent(onOnline);
	useEffect(() => {
		const listener = () => cameOnline();
		window.addEventListener("online", listener);
		return () => window.removeEventListener("online", listener);
	}, []);
}
