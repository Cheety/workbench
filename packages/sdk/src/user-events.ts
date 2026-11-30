import { defineEvent } from "./event.ts";
import type { Schema } from "./operation.ts";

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

export const userDeactivated = defineEvent({
	plugin: "core",
	name: "UserDeactivated",
	version: 1,
	payload: userDeactivatedPayload,
});
