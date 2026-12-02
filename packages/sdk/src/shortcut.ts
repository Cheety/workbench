/**
 * A keyboard shortcut as text: the modifiers that are held, in the order
 * `Ctrl`, `Alt`, `Shift`, `Meta`, then the key, joined by `+`, such as
 * `Alt+Shift+N`. The key is a single character, a letter in uppercase, or the
 * name the browser gives it (`ArrowUp`, `Enter`, `F2`); `+` is `Plus` and the
 * space bar `Space`. A shortcut holds `Ctrl`, `Alt` or `Meta`, unless its key
 * is a function key, so that typing text never triggers one.
 */
export type Shortcut = string & { readonly [shortcutBrand]: true };

declare const shortcutBrand: unique symbol;

export const SHORTCUT_MODIFIERS = ["Ctrl", "Alt", "Shift", "Meta"] as const;

/** The keys and modifiers of a key press, as a `KeyboardEvent` holds them. */
export type KeyPress = {
	readonly key: string;
	readonly code?: string;
	readonly ctrlKey: boolean;
	readonly altKey: boolean;
	readonly shiftKey: boolean;
	readonly metaKey: boolean;
};

const MODIFIER_POSITIONS: ReadonlyMap<string, number> = new Map(
	SHORTCUT_MODIFIERS.map((modifier, position) => [modifier, position]),
);

export const MAX_SHORTCUT_LENGTH = 64;

const NAMED_KEY = /^[A-Z][A-Za-z0-9]+$/;

const FUNCTION_KEY = /^F([1-9]|1[0-9]|2[0-4])$/;

const KEYS_NAMED_BY_SHORTCUT: Readonly<Record<string, string>> = {
	"+": "Plus",
	" ": "Space",
};

const KEYS_WITHOUT_SHORTCUT: ReadonlySet<string> = new Set([
	"Control",
	"Alt",
	"AltGraph",
	"Shift",
	"Meta",
	"OS",
	"Hyper",
	"Super",
	"Fn",
	"FnLock",
	"CapsLock",
	"NumLock",
	"ScrollLock",
	"Symbol",
	"SymbolLock",
	"Dead",
	"Unidentified",
	"Process",
]);

/**
 * Whether the key never makes a shortcut, such as a modifier, a lock or a
 * dead key: one a user presses on the way to a shortcut.
 */
export function isKeyWithoutShortcut(key: string): boolean {
	return KEYS_WITHOUT_SHORTCUT.has(key);
}

function isKey(key: string): boolean {
	if (isKeyWithoutShortcut(key)) return false;
	if (NAMED_KEY.test(key)) return true;
	return [...key].length === 1 && key.trim() === key && key !== "+";
}

function isCanonicalKey(key: string): boolean {
	return isKey(key) && ([...key].length > 1 || key === key.toUpperCase());
}

function holdsTypingModifier(modifiers: readonly string[]): boolean {
	return modifiers.some((modifier) => modifier !== "Shift");
}

/** Whether the text is a shortcut in its canonical form. */
export function isShortcut(text: string): text is Shortcut {
	if (text.length > MAX_SHORTCUT_LENGTH) return false;
	const parts = text.split("+");
	const key = parts.pop() ?? "";
	if (!isCanonicalKey(key)) return false;
	const order = parts.map((part) => MODIFIER_POSITIONS.get(part) ?? -1);
	if (order.some((position, index) => position <= (order[index - 1] ?? -1)))
		return false;
	return holdsTypingModifier(parts) || FUNCTION_KEY.test(key);
}

const KEY_IN_PLACE = /^(?:Key([A-Z])|Digit([0-9]))$/;

const KEYBOARD_CHARACTER = /^[\x20-\x7E]$/;

function keyOf(press: KeyPress): string {
	if (!press.altKey || KEYBOARD_CHARACTER.test(press.key)) return press.key;
	const place = KEY_IN_PLACE.exec(press.code ?? "");
	return place?.[1] ?? place?.[2] ?? press.key;
}

/** The shortcut the key press makes, or `null` for one that makes none. */
export function shortcutOf(press: KeyPress): Shortcut | null {
	const pressed = keyOf(press);
	const named = KEYS_NAMED_BY_SHORTCUT[pressed] ?? pressed;
	if (!isKey(named)) return null;
	const key = [...named].length === 1 ? named.toUpperCase() : named;
	const held = {
		Ctrl: press.ctrlKey,
		Alt: press.altKey,
		Shift: press.shiftKey,
		Meta: press.metaKey,
	};
	const text = [
		...SHORTCUT_MODIFIERS.filter((modifier) => held[modifier]),
		key,
	].join("+");
	return isShortcut(text) ? text : null;
}

export class InvalidShortcutError extends Error {
	constructor(text: string) {
		super(
			`${JSON.stringify(text)} is no shortcut in its canonical form, such as "Alt+Shift+N"`,
		);
		this.name = "InvalidShortcutError";
	}
}

/** The text as a shortcut; throws `InvalidShortcutError` unless it is one in its canonical form. */
export function shortcut(text: string): Shortcut {
	if (!isShortcut(text)) throw new InvalidShortcutError(text);
	return text;
}
