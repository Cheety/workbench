/**
 * An object as the calling plugin registers it in the object register: its
 * type among the plugin's objects (camelCase), its id among
 * the plugin's objects of that type (1 to 200 characters) and its title
 * (1 to 200 characters after trimming). The register keeps nothing else.
 */
export type ObjectRegistration = {
	readonly type: string;
	readonly id: string;
	readonly title: string;
};

/** The type and id of an object of the calling plugin. */
export type ObjectKey = {
	readonly type: string;
	readonly id: string;
};

/**
 * The object register as an operation sees it. Both methods act only on
 * objects of the calling plugin in the workspace of the call, run in the
 * transaction of the mutation and take at most 1000 objects at once.
 */
export type ObjectRegister = {
	/**
	 * Registers the objects or, if registered already, replaces their title.
	 * Throws, failing the mutation, if a query calls it, an object is invalid
	 * or named twice, or one is registered in another workspace.
	 */
	register(objects: readonly ObjectRegistration[]): Promise<void>;
	/**
	 * Removes the objects from the register; an object that is not registered
	 * stays unregistered. Throws, failing the mutation, if a query calls it.
	 */
	unregister(objects: readonly ObjectKey[]): Promise<void>;
};
