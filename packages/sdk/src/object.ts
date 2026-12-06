export type ObjectRegistration = {
	readonly type: string;
	readonly id: string;
	readonly title: string;
};

export type ObjectKey = {
	readonly type: string;
	readonly id: string;
};

export type ObjectRef = ObjectKey & {
	readonly plugin: string;
};

export type ObjectRegister = {
	register(objects: readonly ObjectRegistration[]): Promise<void>;
	unregister(objects: readonly ObjectKey[]): Promise<void>;
};
