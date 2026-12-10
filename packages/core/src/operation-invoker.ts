import {
	type Actor,
	InvokedOperationFailedError,
	type OperationContract,
	type OperationInvocation,
	type OperationInvoker,
	type OperationName,
	UnexpectedOperationOutputError,
	type WorkspaceId,
} from "@workbench/sdk";
import type { TransactionSQL } from "bun";
import type { NamedActor } from "./actor-id.ts";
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
	readonly actor: NamedActor;
	readonly workspace: WorkspaceId;
};

export type ReauthorizationResult =
	| { readonly ok: true; readonly actor: Actor }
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

type InvokeByName = (
	operation: OperationName,
	invocation: OperationInvocation,
) => Promise<unknown>;

async function invokeByContract<Input, Output>(
	invokeByName: InvokeByName,
	contract: OperationContract<Input, Output>,
	invocation: OperationInvocation<Input>,
): Promise<Output> {
	const output = await invokeByName(contract.operation, invocation);
	const validated = await contract.output["~standard"].validate(output);
	if (validated.issues !== undefined)
		throw new UnexpectedOperationOutputError(
			contract.operation,
			validated.issues,
		);
	return validated.value;
}

export function invokerWithin(
	calls: NestedCalls,
	hook: InvokingHook,
): OperationInvoker["invoke"] {
	const invokeByName = byNameWithin(calls, hook);
	function invoke<Input, Output>(
		operation: OperationContract<Input, Output>,
		invocation: OperationInvocation<Input>,
	): Promise<Output>;
	function invoke(
		operation: OperationName,
		invocation: OperationInvocation,
	): Promise<unknown>;
	function invoke(
		operation: OperationName | OperationContract<unknown, unknown>,
		invocation: OperationInvocation,
	): Promise<unknown> {
		return typeof operation === "string"
			? invokeByName(operation, invocation)
			: invokeByContract(invokeByName, operation, invocation);
	}
	return invoke;
}

function byNameWithin(calls: NestedCalls, hook: InvokingHook): InvokeByName {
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
