/**
 * Parameterized SQL template tag bound to the current transaction with
 * `search_path` set to the plugin's schema. Interpolated values are sent as
 * query parameters; in jobs and event handlers, calls after the attempt's
 * deadline reject.
 */
export type Sql = (
	strings: TemplateStringsArray,
	...values: readonly unknown[]
) => Promise<readonly unknown[]>;
