import { useSyncExternalStore } from "react";

const CONNECTIVITY_EVENTS = ["online", "offline"] as const;

function subscribe(onChange: () => void): () => void {
	for (const type of CONNECTIVITY_EVENTS)
		window.addEventListener(type, onChange);
	return () => {
		for (const type of CONNECTIVITY_EVENTS)
			window.removeEventListener(type, onChange);
	};
}

/** Whether the browser has a network connection, updated when it changes. */
export function useIsOnline(): boolean {
	return useSyncExternalStore(subscribe, () => navigator.onLine);
}
