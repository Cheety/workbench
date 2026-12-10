import type { OperationName } from "./operation-name.ts";
import type { Schema, SchemaIssue } from "./schema.ts";
import type { WorkspaceId } from "./workspace-id.ts";

export type OperationInvocation<Input = unknown> = {
	readonly workspace: WorkspaceId;
	readonly input: Input;
};

/**
 * An operation as a caller in a job or an event handler knows it: the name
 * under which it is called, and the schemas of its input and its output.
 */
export type OperationContract<Input, Output> = {
	readonly operation: OperationName;
	readonly input: Schema<Input>;
	readonly output: Schema<Output>;
};

/**
 * The contract of an operation of the plugin. It takes an operation
 * definition, or name and schemas alone where the contract of a plugin names
 * an operation for other plugins without its code.
 */
export function defineOperationContract<Input, Output>(
	plugin: string,
	operation: {
		readonly name: string;
		readonly input: Schema<Input>;
		readonly output: Schema<Output>;
	},
): OperationContract<Input, Output> {
	return {
		operation: `${plugin}.${operation.name}`,
		input: operation.input,
		output: operation.output,
	};
}

export class UnexpectedOperationOutputError extends Error {
	readonly operation: string;

	constructor(operation: string, issues: readonly SchemaIssue[]) {
		super(
			`the output of the operation "${operation}" does not match the output schema of the contract it was invoked with: ${issues.map((issue) => issue.message).join("; ")}`,
		);
		this.name = "UnexpectedOperationOutputError";
		this.operation = operation;
	}
}

export type OperationInvoker = {
	/**
	 * Calls the operation in the workspace through the pipeline, as the actor
	 * that triggered the job, or as the service account of the plugin for a
	 * cron job and an event handler, and resolves with its output. The
	 * operation runs in a savepoint of the job's or handler's transaction:
	 * what it wrote commits only with the job or the delivery. Throws
	 * `InvokedOperationFailedError` with code and kind of the failure if the
	 * operation is unknown, denied, or fails; what it wrote is then rolled
	 * back. Also throws, with an error that is not exported, once the
	 * deadline of the calling job or handler has passed.
	 *
	 * Called with a contract, the input is the one of the operation, and the
	 * output is validated against the output schema of the contract. Throws
	 * `UnexpectedOperationOutputError` if it does not match, as when the
	 * contract is of another version of the operation; what the operation
	 * wrote then stays in the transaction and is rolled back only if the job
	 * or handler lets the error pass. Called with a name, the output is
	 * `unknown` and not validated again.
	 */
	invoke<Input, Output>(
		operation: OperationContract<Input, Output>,
		invocation: OperationInvocation<NoInfer<Input>>,
	): Promise<Output>;
	invoke(
		operation: OperationName,
		invocation: OperationInvocation,
	): Promise<unknown>;
};
