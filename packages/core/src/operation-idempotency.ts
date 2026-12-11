import type { WorkspaceId } from "@workbench/sdk";
import type { SQL } from "bun";
import {
	findStoredAnswer,
	type IdempotencyKey,
	type IdempotentCall,
	parseIdempotencyKey,
	runIdempotently,
	type StoredAnswer,
} from "./idempotency-keys.ts";
import type { OperationCall } from "./operation-call.ts";
import type { RegisteredOperation } from "./operation-registry.ts";

export type IdempotentCallScope = Pick<
	OperationCall,
	"actor" | "input" | "idempotencyKey"
> & { readonly workspace: WorkspaceId | null };

export type CallIdempotency = {
	findReplay(sql: SQL): Promise<StoredAnswer>;
	run(transaction: SQL, body: () => Promise<unknown>): Promise<unknown>;
};

export type CallIdempotencyCheck =
	| { readonly valid: true; readonly idempotency: CallIdempotency | null }
	| { readonly valid: false };

type IdempotencyKeyOfCall =
	| { readonly valid: true; readonly key: IdempotencyKey | null }
	| { readonly valid: false };

export function callIdempotencyOf(
	call: IdempotentCallScope,
	operation: RegisteredOperation,
	now: () => Date,
): CallIdempotencyCheck {
	const parsed = idempotencyKeyOf(call, operation);
	if (!parsed.valid) return { valid: false };
	if (parsed.key === null) return { valid: true, idempotency: null };
	// Read the clock only when an idempotency entry can actually be recorded.
	const idempotent = idempotentCallOf(call, operation, parsed.key, now());
	return {
		valid: true,
		idempotency: {
			findReplay: (sql) => findStoredAnswer(sql, idempotent),
			run: (transaction, body) =>
				runIdempotently(transaction, idempotent, body),
		},
	};
}

function idempotencyKeyOf(
	call: IdempotentCallScope,
	operation: RegisteredOperation,
): IdempotencyKeyOfCall {
	if (call.idempotencyKey === null || !operation.takesIdempotencyKey)
		return { valid: true, key: null };
	return parseIdempotencyKey(call.idempotencyKey);
}

function idempotentCallOf(
	call: IdempotentCallScope,
	operation: RegisteredOperation,
	key: IdempotencyKey,
	calledAt: Date,
): IdempotentCall {
	return {
		actor: call.actor,
		key,
		operation: operation.name,
		workspace: call.workspace,
		input: call.input,
		calledAt,
	};
}
