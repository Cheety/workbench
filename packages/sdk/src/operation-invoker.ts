import type { OperationName } from "./operation-name.ts";
import type { WorkspaceId } from "./workspace-id.ts";

export type OperationInvocation = {
	readonly workspace: WorkspaceId;
	readonly input: unknown;
};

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
	 */
	invoke(
		operation: OperationName,
		invocation: OperationInvocation,
	): Promise<unknown>;
};
