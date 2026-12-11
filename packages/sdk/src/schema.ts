export type SchemaIssue = {
	readonly message: string;
	readonly path?:
		| ReadonlyArray<PropertyKey | { readonly key: PropertyKey }>
		| undefined;
};

export type SchemaResult<Value> =
	| { readonly value: Value; readonly issues?: undefined }
	| { readonly issues: ReadonlyArray<SchemaIssue> };

/**
 * Standard Schema v1 (`~standard`) validator used across operations, events,
 * jobs, extension points and settings. For `SettingDefinition.schema`, the
 * schema must also expose Standard JSON Schema (`~standard.jsonSchema`).
 */
export type Schema<Value> = {
	readonly "~standard": {
		readonly version: 1;
		readonly vendor: string;
		readonly validate: (
			value: unknown,
		) => SchemaResult<Value> | Promise<SchemaResult<Value>>;
	};
};
