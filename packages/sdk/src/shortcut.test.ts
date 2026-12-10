import { describe, expect, test } from "bun:test";
import {
	InvalidShortcutError,
	isShortcut,
	type KeyPress,
	shortcut,
	shortcutOf,
} from "./shortcut.ts";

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

describe("a shortcut made from text", () => {
	test("is the text in its canonical form", () => {
		expect<string>(shortcut("Alt+Shift+N")).toBe("Alt+Shift+N");
	});

	test("cannot be made from a text that is no shortcut", () => {
		expect(() => shortcut("Shift+Alt+N")).toThrow(InvalidShortcutError);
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
		(keyPress, expected) => {
			expect<string | null>(shortcutOf(keyPress)).toBe(expected);
		},
	);

	test.each([
		[press("˜", { altKey: true, shiftKey: true, code: "KeyN" }), "Alt+Shift+N"],
		[press("Dead", { altKey: true, code: "KeyN" }), "Alt+N"],
		[press("¡", { altKey: true, code: "Digit1" }), "Alt+1"],
	])(
		"names the key by its place when Alt turns it into another character",
		(keyPress, expected) => {
			expect<string | null>(shortcutOf(keyPress)).toBe(expected);
		},
	);

	test.each([
		[press("z", { ctrlKey: true, code: "KeyY" }), "Ctrl+Z"],
		[press("@", { ctrlKey: true, altKey: true, code: "KeyQ" }), "Ctrl+Alt+@"],
	])(
		"names the key by the character of the layout when it is one of the keyboard",
		(keyPress, expected) => {
			expect<string | null>(shortcutOf(keyPress)).toBe(expected);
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
