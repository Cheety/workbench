import type { OperationKind } from "@workbench/sdk";
import type { SQL, TransactionSQL } from "bun";
import { z } from "zod";
import type { RegisteredOperation } from "./operation-registry.ts";
import { schemaOf } from "./owner.ts";

const BEGIN_TRANSACTION: Record<
	OperationKind,
	(sql: SQL, body: (transaction: SQL) => Promise<unknown>) => Promise<unknown>
> = {
	query: (sql, body) => sql.begin("read only", body),
	mutation: (sql, body) => sql.begin("isolation level read committed", body),
};

export type CallBody = (transaction: SQL) => Promise<unknown>;

export type BeginCall = (
	operation: RegisteredOperation,
	run: CallBody,
) => Promise<unknown>;

function inSchemaOf(operation: RegisteredOperation, run: CallBody): CallBody {
	const schema = schemaOf(operation.owner);
	return async (transaction) => {
		await transaction.unsafe(`SET LOCAL search_path TO "${schema}"`);
		return run(transaction);
	};
}

export function inOwnTransaction(sql: SQL): BeginCall {
	return (operation, run) =>
		BEGIN_TRANSACTION[operation.kind](sql, inSchemaOf(operation, run));
}

const searchPathRow = z.object({ search_path: z.string() });

export function inSavepointOf(transaction: TransactionSQL): BeginCall {
	return async (operation, run) => {
		const [row]: unknown[] = await transaction`
			SELECT current_setting('search_path') AS search_path`;
		const { search_path } = searchPathRow.parse(row);
		const output = await transaction.savepoint(inSchemaOf(operation, run));
		await transaction`SELECT set_config('search_path', ${search_path}, true)`;
		return output;
	};
}
