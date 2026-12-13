/** The longest token the instance takes for a private source. */
export const MAX_SOURCE_TOKEN_LENGTH = 4096;

/**
 * Whether `value` is a token the instance takes for a private source: 1 to
 * 4096 visible ASCII characters, without spaces. The instance checks the same
 * rule; checking it here first names the field instead of failing the request.
 */
export function isSourceToken(value: string): boolean {
	return (
		value.length <= MAX_SOURCE_TOKEN_LENGTH && /^[\x21-\x7e]+$/.test(value)
	);
}

/**
 * The token typed into `input`, trimmed, or `null` for none. Empties the field
 * at once, so the token stays only as long as the request that sends it.
 */
export function takeSourceToken(input: HTMLInputElement | null): string | null {
	if (input === null) return null;
	const token = input.value.trim();
	input.value = "";
	return token === "" ? null : token;
}
