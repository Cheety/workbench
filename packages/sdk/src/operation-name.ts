/**
 * The name under which an operation is called: its owner and its own name,
 * joined by a dot, such as `core.listWorkspaces` or
 * `acme/ledger.closeBooks`. The type claims only this form; whether
 * an operation has the name, the instance decides when it is called.
 */
export type OperationName = `${string}.${string}`;

export function isOperationName(value: unknown): value is OperationName {
	return typeof value === "string" && value.includes(".");
}
