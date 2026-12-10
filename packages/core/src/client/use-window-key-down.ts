import { useEffect, useEffectEvent } from "react";

/**
 * Hands every key pressed anywhere in the window to the `onKeyDown` of the
 * latest render, without re-registering the listener when it changes.
 */
export function useWindowKeyDown(
	onKeyDown: (event: KeyboardEvent) => void,
): void {
	const handleKeyDown = useEffectEvent(onKeyDown);
	useEffect(() => {
		const listener = (event: KeyboardEvent) => handleKeyDown(event);
		window.addEventListener("keydown", listener);
		return () => window.removeEventListener("keydown", listener);
	}, []);
}
