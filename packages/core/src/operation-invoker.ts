import {
	type Actor,
	InvokedOperationFailedError,
	type OperationInvoker,
	type WorkspaceId,
} from "@workbench/sdk";
import type { TransactionSQL } from "bun";
import { describeThrown } from "./failure-reason.ts";
import type { Logger } from "./logger.ts";
import type {
	OperationCall,
	OperationFailure,
	OperationResult,
} from "./operation-call.ts";
import { StatementRefusedError } from "./transaction-deadline.ts";

export type Reauthorization = {
	readonly operation: string;
	readonly actor: Actor;
	readonly workspace: WorkspaceId;
};

export type ReauthorizationResult =
	| { readonly ok: true }
	| { readonly ok: false; readonly failure: OperationFailure };

export type NestedCalls = {
	invokeWithin(
		transaction: TransactionSQL,
		call: OperationCall,
	): Promise<OperationResult>;
	authorizeWithin(
		transaction: TransactionSQL,
		reauthorization: Reauthorization,
	): Promise<ReauthorizationResult>;
	recordDenials(): Promise<void>;
	committed(): void;
};

export type NestedPipeline = {
	nestedCalls(): NestedCalls;
};

export type AttemptTransaction = {
	readonly transaction: TransactionSQL;
	readonly calls: NestedCalls;
};

export async function attemptAuditingDenials<Outcome>(
	pipeline: NestedPipeline,
	logger: Logger,
	attempt: (calls: NestedCalls) => Promise<Outcome>,
): Promise<Outcome> {
	const calls = pipeline.nestedCalls();
	const outcome = await attempt(calls);
	try {
		await calls.recordDenials();
	} catch (error) {
		logger.error("denials not audited", { error: describeThrown(error) });
	}
	return outcome;
}

export type InvokingHook = {
	readonly transaction: TransactionSQL;
	readonly actor: () => Promise<Actor>;
	readonly correlationId: string;
	readonly expired: AbortSignal;
};

export function invokerWithin(
	calls: NestedCalls,
	hook: InvokingHook,
): OperationInvoker["invoke"] {
	let actor: Promise<Actor> | undefined;
	return async (operation, { workspace, input }) => {
		if (hook.expired.aborted) throw new StatementRefusedError();
		actor ??= hook.actor();
		const result = await calls.invokeWithin(hook.transaction, {
			operation,
			actor: await actor,
			apiToken: null,
			idempotencyKey: null,
			workspace,
			input,
			correlationId: hook.correlationId,
		});
		if (!result.ok)
			throw new InvokedOperationFailedError(operation, result.failure);
		return result.output;
	};
}
