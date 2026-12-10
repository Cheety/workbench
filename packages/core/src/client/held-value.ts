import { useState } from "react";

/**
 * Holds what `create` made of `inputs` until one of them is another value,
 * then makes it anew. Unlike `useMemo`, which React may empty at any time,
 * this never replaces the value while the inputs stay, so it can hold an
 * object with a state of its own. `create` runs during render and must have
 * no effect beyond making the value.
 */
export function useHeld<Inputs extends readonly unknown[], Value>(
	inputs: readonly [...Inputs],
	create: (...inputs: Inputs) => Value,
): Value {
	const [held, setHeld] = useState(() => ({
		inputs,
		value: create(...inputs),
	}));
	if (isSame(held.inputs, inputs)) return held.value;
	const next = { inputs, value: create(...inputs) };
	setHeld(next);
	return next.value;
}

function isSame(held: readonly unknown[], inputs: readonly unknown[]): boolean {
	return held.every((input, index) => Object.is(input, inputs[index]));
}
