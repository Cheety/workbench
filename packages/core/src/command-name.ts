import { CAMEL_CASE_PATTERN } from "./camel-case.ts";
import { OWNER_NAME_PATTERN } from "./owner.ts";
import { quote } from "./quote.ts";

declare const commandNameBrand: unique symbol;

export type CommandName = string & { readonly [commandNameBrand]: true };

export { CAMEL_CASE } from "./camel-case.ts";

export const COMMAND_NAME = new RegExp(
	`^${OWNER_NAME_PATTERN}\\.${CAMEL_CASE_PATTERN}$`,
);

export class InvalidCommandNameError extends Error {
	constructor(text: string) {
		super(
			`command name ${quote(text)} must be "core" or a plugin ID and an id in camelCase, joined by a dot`,
		);
		this.name = "InvalidCommandNameError";
	}
}

export function isCommandName(text: string): text is CommandName {
	return COMMAND_NAME.test(text);
}

export function commandName(text: string): CommandName {
	if (!isCommandName(text)) throw new InvalidCommandNameError(text);
	return text;
}
