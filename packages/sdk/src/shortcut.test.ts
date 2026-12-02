import { describe, expect, test } from "bun:test";
import { isShortcut, type KeyPress, shortcutOf } from "./shortcut.ts";

function press(key: string, modifiers: Partial<KeyPress> = {}): KeyPress {
	return {
		key,
		ctrlKey: false,
		altKey: false,
		shiftKey: false,
		metaKey: false,
		...modifiers,
	};
}

describe("a shortcut written as text", () => {
	test.each([
		"Ctrl+K",
		"Alt+Shift+N",
		"Ctrl+Alt+Shift+Meta+ArrowUp",
		"Meta+1",
		"Ctrl+Plus",
		"Ctrl+Space",
		"F2",
		"Shift+F12",
	])("is taken in its canonical form %p", (text) => {
		expect(isShortcut(text)).toBe(true);
	});

	test.each([
		["a key alone, which typing would trigger", "K"],
		["Shift as the only modifier", "Shift+K"],
		["a lowercase letter", "Ctrl+k"],
		["modifiers out of order", "Shift+Alt+N"],
		["a modifier as the key", "Ctrl+Shift"],
		["a modifier twice", "Ctrl+Ctrl+K"],
		["a blank key", "Ctrl+ "],
		["no key", "Ctrl+"],
		["an empty text", ""],
		["an unknown modifier", "Hyper+K"],
	])("is refused for %s", (_case, text) => {
		expect(isShortcut(text)).toBe(false);
	});
});

describe("the shortcut of a key press", () => {
	test.each([
		[press("k", { ctrlKey: true }), "Ctrl+K"],
		[press("N", { altKey: true, shiftKey: true }), "Alt+Shift+N"],
		[press("+", { ctrlKey: true }), "Ctrl+Plus"],
		[press(" ", { ctrlKey: true }), "Ctrl+Space"],
		[press("ArrowUp", { metaKey: true, ctrlKey: true }), "Ctrl+Meta+ArrowUp"],
		[press("F2"), "F2"],
	])(
		"names the modifiers in a fixed order before the key",
		(keyPress, shortcut) => {
			expect(shortcutOf(keyPress)).toBe(shortcut);
		},
	);

	test.each([
		["a modifier pressed alone", press("Control", { ctrlKey: true })],
		["a key without a modifier", press("k")],
		["a key with only Shift", press("K", { shiftKey: true })],
		["a key the browser cannot name", press("Unidentified", { ctrlKey: true })],
		["a dead key", press("Dead", { altKey: true })],
	])("is none for %s", (_case, keyPress) => {
		expect(shortcutOf(keyPress)).toBeNull();
	});
});
