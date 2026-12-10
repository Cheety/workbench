declare const workspaceIdBrand: unique symbol;

/**
 * The ID of a workspace: a UUID in the form Postgres stores, 32 hexadecimal
 * digits in groups of 8-4-4-4-12, in either case. `workspaceId` and
 * `isWorkspaceId` are the only ways to obtain one from a string.
 */
export type WorkspaceId = string & { readonly [workspaceIdBrand]: true };

const WORKSPACE_ID =
	/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function isWorkspaceId(value: unknown): value is WorkspaceId {
	return typeof value === "string" && WORKSPACE_ID.test(value);
}

export class InvalidWorkspaceIdError extends Error {
	constructor(value: string) {
		super(`workspace ID ${JSON.stringify(value)} must be a UUID`);
		this.name = "InvalidWorkspaceIdError";
	}
}

/** Throws `InvalidWorkspaceIdError` if the value is not a UUID. */
export function workspaceId(value: string): WorkspaceId {
	if (!isWorkspaceId(value)) throw new InvalidWorkspaceIdError(value);
	return value;
}
