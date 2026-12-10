export type SchemaIssue = {
	readonly message: string;
	readonly path?:
		| ReadonlyArray<PropertyKey | { readonly key: PropertyKey }>
		| undefined;
};

export type SchemaResult<Value> =
	| { readonly value: Value; readonly issues?: undefined }
	| { readonly issues: ReadonlyArray<SchemaIssue> };

export type Schema<Value> = {
	readonly "~standard": {
		readonly version: 1;
		readonly vendor: string;
		readonly validate: (
			value: unknown,
		) => SchemaResult<Value> | Promise<SchemaResult<Value>>;
	};
};
