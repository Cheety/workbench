/**
 * An object as the calling plugin registers it in the object register: `type`
 * in camelCase (at most 50 characters), `id` of 1 to 200 characters, and
 * `title` of 1 to 200 characters after trimming, stored trimmed.
 */
export type ObjectRegistration = {
	readonly type: string;
	readonly id: string;
	readonly title: string;
};

/**
 * Identifies an object within its owning plugin: `type` in camelCase (at most
 * 50 characters) and `id` of 1 to 200 characters.
 */
export type ObjectKey = {
	readonly type: string;
	readonly id: string;
};

/** Identifies an object across plugins by its owning `plugin` ID and `ObjectKey`. */
export type ObjectRef = ObjectKey & {
	readonly plugin: string;
};

export class InvalidObjectRegistrationError extends Error {
	constructor(problem: string) {
		super(`the plugin cannot register these objects: ${problem}`);
		this.name = "InvalidObjectRegistrationError";
	}
}

export class ObjectRegisteredInAnotherWorkspaceError extends Error {
	constructor(plugin: string) {
		super(
			`plugin ${JSON.stringify(plugin)} registered an object that it registered in another workspace`,
		);
		this.name = "ObjectRegisteredInAnotherWorkspaceError";
	}
}

export type ObjectRegister = {
	/**
	 * Registers the objects of the calling plugin in the workspace, or
	 * replaces the title of one it registered there already. The register
	 * keeps a copy of the title that the core cannot reconcile, so a plugin
	 * must call it with the new title in every mutation that changes the
	 * title of a registered object; otherwise search finds the object under
	 * its old title (ADR-0083). Throws
	 * `InvalidObjectRegistrationError`, before anything is written, for more
	 * than 1000 objects, an object named twice, or a type, id or title outside
	 * the rules of the register; and `ObjectRegisteredInAnotherWorkspaceError`
	 * if the plugin registered one of the objects in another workspace; the
	 * other objects of the call are then registered unless the mutation
	 * fails. Also throws, with an error that is not exported, if a query calls
	 * it. Uncaught, each fails the call with `internal_error`.
	 */
	register(objects: readonly ObjectRegistration[]): Promise<void>;
	/**
	 * Unregisters the objects of the calling plugin in the workspace; one that
	 * is not registered there is left out. Throws
	 * `InvalidObjectRegistrationError`, before anything is written, for more
	 * than 1000 objects, an object named twice, or a type or id outside the
	 * rules of the register. Also throws, with an error that is not exported,
	 * if a query calls it.
	 */
	unregister(objects: readonly ObjectKey[]): Promise<void>;
};
