import { z } from "zod";
import { setSystemTimer } from "../hook-timeout.ts";
import { describeHttpApi } from "../openapi.ts";
import { CORE_OWNER_NAME } from "../owner.ts";
import { statusOf } from "../problem-details.ts";
import type { OperationHarness } from "./operation-harness.ts";

const DOMAIN_ERROR_PREFIX = `${CORE_OWNER_NAME}.`;

const documentedCodes = z.object({
	content: z.object({
		"application/problem+json": z.object({
			schema: z.object({
				allOf: z.tuple([
					z.unknown(),
					z.object({
						properties: z.object({
							code: z.object({ enum: z.array(z.string()) }),
						}),
					}),
				]),
			}),
		}),
	}),
});

class UndeclaredErrorAnsweredError extends Error {
	constructor(operation: string, code: string, status: number) {
		super(
			`${operation} answered ${code}, which the HTTP API description does not name for it under the status ${status}`,
		);
		this.name = "UndeclaredErrorAnsweredError";
	}
}

const coreApi = describeHttpApi([], setSystemTimer);

async function documentedCodesOf(
	operation: string,
	status: number,
): Promise<readonly string[]> {
	const { paths } = await coreApi;
	const pathItem =
		paths[`/api/operations/${operation}`] ??
		paths[`/api/workspaces/{workspace}/operations/${operation}`];
	const response = pathItem?.post?.responses[String(status)];
	if (response === undefined) return [];
	return documentedCodes.parse(response).content["application/problem+json"]
		.schema.allOf[1].properties.code.enum;
}

/**
 * The harness, throwing when one of the `operations`
 * answers a call with a domain error that the HTTP API description does not
 * name for it under the status of the error's kind.
 */
export function expectingDeclaredErrors(
	harness: OperationHarness,
	operations: readonly string[],
): OperationHarness {
	return {
		...harness,
		call: async (call) => {
			const result = await harness.call(call);
			if (
				result.ok ||
				!operations.includes(call.operation) ||
				!result.failure.code.startsWith(DOMAIN_ERROR_PREFIX)
			)
				return result;
			const { code, kind } = result.failure;
			const status = statusOf(kind);
			if (!(await documentedCodesOf(call.operation, status)).includes(code))
				throw new UndeclaredErrorAnsweredError(call.operation, code, status);
			return result;
		},
	};
}
