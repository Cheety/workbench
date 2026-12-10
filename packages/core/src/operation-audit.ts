import type { Actor, OperationKind, WorkspaceId } from "@workbench/sdk";
import type { SQL } from "bun";
import type { CallingToken } from "./api-tokens.ts";
import {
	type AuditOutcome,
	type NewAuditEntry,
	recordAuditEntry,
} from "./audit.ts";
import type { RegisteredOperation } from "./operation-registry.ts";

export type AuditEntrySources = {
	readonly now: () => Date;
	readonly newAuditEntryId: () => string;
};

export type AuditedCall = {
	readonly actor: Actor;
	readonly apiToken: CallingToken | null;
	readonly workspace: WorkspaceId | null;
};

export type DenialBuffer = {
	bufferDenial(entry: NewAuditEntry): void;
	recordDenials(): Promise<void>;
};

const IS_AUDITED: Record<OperationKind, boolean> = {
	query: false,
	mutation: true,
};

export function newAuditEntryOf(
	call: AuditedCall,
	operation: RegisteredOperation,
	sources: AuditEntrySources,
	outcome: AuditOutcome,
): NewAuditEntry {
	return {
		id: sources.newAuditEntryId(),
		occurredAt: sources.now(),
		actor: call.actor,
		apiTokenId: call.apiToken?.id ?? null,
		operation: operation.name,
		workspace: call.workspace ?? auditedWorkspaceOf(outcome),
		outcome,
	};
}

function auditedWorkspaceOf(outcome: AuditOutcome): WorkspaceId | null {
	switch (outcome.result) {
		case "succeeded":
			return outcome.subject.workspace;
		case "denied":
			return null;
	}
}

export async function recordSucceededOperation(
	transaction: SQL,
	call: AuditedCall,
	operation: RegisteredOperation,
	{
		input,
		output,
		sources,
	}: {
		readonly input: unknown;
		readonly output: unknown;
		readonly sources: AuditEntrySources;
	},
): Promise<void> {
	if (!IS_AUDITED[operation.kind]) return;
	await recordAuditEntry(
		transaction,
		newAuditEntryOf(call, operation, sources, {
			result: "succeeded",
			subject: operation.auditSubjectOf(input, output),
		}),
	);
}

export function recordDenialInTransaction(
	sql: SQL,
): (entry: NewAuditEntry) => Promise<void> {
	return async (entry) => {
		await sql.begin((transaction) => recordAuditEntry(transaction, entry));
	};
}

export function denialBufferOf(sql: SQL): DenialBuffer {
	const denials: NewAuditEntry[] = [];
	return {
		bufferDenial: (entry) => {
			denials.push(entry);
		},
		recordDenials: async () => {
			const pending = denials.splice(0);
			if (pending.length === 0) return;
			await sql.begin(async (transaction) => {
				for (const entry of pending) await recordAuditEntry(transaction, entry);
			});
		},
	};
}
