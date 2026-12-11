import { defineEvent } from "./event.ts";
import type { Schema } from "./schema.ts";

export type UserDeactivatedPayload = {
	readonly user: string;
};

const userDeactivatedPayload: Schema<UserDeactivatedPayload> = {
	"~standard": {
		version: 1,
		vendor: "workbench",
		validate: (value) => {
			if (
				typeof value !== "object" ||
				value === null ||
				!("user" in value) ||
				typeof value.user !== "string" ||
				value.user === ""
			)
				return {
					issues: [{ message: "must name the user", path: ["user"] }],
				};
			return { value: { user: value.user } };
		},
	},
};

/**
 * Published by the core when a user is deactivated, once in each workspace in
 * which the user holds a membership, with the user's ID in `payload.user`.
 */
export const userDeactivated = defineEvent({
	plugin: "core",
	name: "UserDeactivated",
	version: 1,
	payload: userDeactivatedPayload,
});
