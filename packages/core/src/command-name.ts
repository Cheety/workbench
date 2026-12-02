import { quote } from "./quote.ts";

declare const commandNameBrand: unique symbol;

/** The name of a command, `<plugin>.<id>`, such as `core.resetLayout`. */
export type CommandName = string & { readonly [commandNameBrand]: true };

const PLUGIN_NAME_PATTERN = "[a-z][a-z0-9-]*";

const CAMEL_CASE_PATTERN = "[a-z][a-zA-Z0-9]*";

/** The form of the id of a command and of the operation it calls. */
export const CAMEL_CASE = new RegExp(`^${CAMEL_CASE_PATTERN}$`);

/** The form of a command name, for a schema that publishes it as a pattern. */
export const COMMAND_NAME = new RegExp(
	`^${PLUGIN_NAME_PATTERN}\\.${CAMEL_CASE_PATTERN}$`,
);

export class InvalidCommandNameError extends Error {
	constructor(text: string) {
		super(
			`command name ${quote(text)} must be the name of a plugin and an id in camelCase, joined by a dot`,
		);
		this.name = "InvalidCommandNameError";
	}
}

export function isCommandName(text: string): text is CommandName {
	return COMMAND_NAME.test(text);
}

/** The text as the name of a command; throws `InvalidCommandNameError` unless it is one. */
export function commandName(text: string): CommandName {
	if (!isCommandName(text)) throw new InvalidCommandNameError(text);
	return text;
}
