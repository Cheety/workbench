import { z } from "zod";
import { OWNER_NAME_PATTERN } from "./owner.ts";
import { quote } from "./quote.ts";

/** `<plugin>.<key>`, as the CHECK of the setting columns in `core` takes it. */
const SETTING_NAME = new RegExp(`^${OWNER_NAME_PATTERN}\\.[a-z][a-zA-Z0-9]*$`);

/** The name of a setting, `<plugin>.<key>`, such as `acme/editor.fontSize`. */
export type SettingName = string & z.$brand<"SettingName">;

const settingNameSchema = z.string().regex(SETTING_NAME).brand<"SettingName">();

export class InvalidSettingNameError extends Error {
	constructor(value: string) {
		super(
			`setting name ${quote(value)} must be "core" or a plugin ID and a key in camelCase, joined by a dot`,
		);
		this.name = "InvalidSettingNameError";
	}
}

/** The name, or `undefined` if the text names no setting. */
export function findSettingName(value: string): SettingName | undefined {
	const parsed = settingNameSchema.safeParse(value);
	return parsed.success ? parsed.data : undefined;
}

/** The name of the setting `key` of `plugin`; throws InvalidSettingNameError if either is malformed. */
export function settingNameOf(plugin: string, key: string): SettingName {
	const name = `${plugin}.${key}`;
	const found = findSettingName(name);
	if (found === undefined) throw new InvalidSettingNameError(name);
	return found;
}
