import { defineSetting } from "@workbench/sdk";
import { DEFAULT_THEME, THEMES } from "@workbench/ui/themes";
import { z } from "zod";
import { CORE_OWNER_NAME } from "./owner.ts";
import { type DeclaredSetting, readSettings } from "./settings.ts";

/** The theme of the shell, `core.theme`: one of the themes the design system ships. */
export const THEME_SETTING = defineSetting({
	key: "theme",
	schema: z.enum(THEMES).meta({ title: "Theme" }),
	levels: ["instance", "user"],
	default: DEFAULT_THEME,
});

export class InvalidCoreSettingError extends Error {
	constructor(problems: readonly string[]) {
		super(`the core declares an invalid setting: ${problems.join("; ")}`);
		this.name = "InvalidCoreSettingError";
	}
}

/** The settings the core declares itself, checked like those of a plugin. */
export async function coreSettings(): Promise<readonly DeclaredSetting[]> {
	const read = await readSettings(CORE_OWNER_NAME, [THEME_SETTING]);
	if (read.problems.length > 0)
		throw new InvalidCoreSettingError(read.problems);
	return read.value;
}
