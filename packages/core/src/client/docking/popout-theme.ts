import { THEME_ATTRIBUTE } from "@workbench/ui/themes";
import type { DockviewIDisposable } from "dockview-react";

/**
 * Keeps the theme of a popout window equal to that of the shell that opened
 * it, since a popout copies the styles of the shell but not its root element.
 */
export function mirrorTheme(
	shell: Document,
	popout: Document,
): DockviewIDisposable {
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
