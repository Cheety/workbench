import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import {
	CallToolRequestSchema,
	type CallToolResult,
	ListToolsRequestSchema,
	type Tool,
} from "@modelcontextprotocol/sdk/types.js";
import type { OperationKind } from "@workbench/sdk";
import type { AuthenticatedToken } from "./api-tokens.ts";
import {
	API_VERSION,
	type ApiRequest,
	authenticateRequest,
	type HttpApi,
} from "./http-api.ts";
import { IDEMPOTENCY_KEY_PATTERN } from "./idempotency-keys.ts";
import {
	INVALID_IDEMPOTENCY_KEY,
	WORKSPACE_NOT_EXPECTED,
} from "./operation-pipeline.ts";
import {
	OPERATION_NAME_SEPARATOR,
	type OperationRegistry,
	type OperationScope,
	type RegisteredOperation,
} from "./operation-registry.ts";
import { PLUGIN_ID_SEPARATOR } from "./plugin-id.ts";
import {
	MAX_BODY_BYTES,
	type Problem,
	problemResponse,
	REQUEST_PROBLEMS,
	toProblemDetails,
} from "./problem-details.ts";
import { quote } from "./quote.ts";
import { isWorkspaceId } from "./workspaces.ts";

export const MCP_PATH = "/api/mcp";

const MCP_METHOD = "POST";

const SERVER_INFO = { name: "workbench", version: API_VERSION };

const TOOL_NAME_SEPARATOR = "_";

// MCP clients take only letters, digits, "_" and "-" in a tool name. No part of
// an operation name contains "_", so "__" for the slash of the plugin ID and
// "_" for the dot keep two operations apart (ADR-0043).
const TOOL_PUBLISHER_SEPARATOR = "__";

const IS_READ_ONLY: Record<OperationKind, boolean> = {
	query: true,
	mutation: false,
};

const MCP_METHOD_NOT_ALLOWED: Problem = {
	...REQUEST_PROBLEMS.method_not_allowed,
	detail: "the MCP endpoint only accepts POST",
};

const INVALID_WORKSPACE_ARGUMENT: Problem = {
	...REQUEST_PROBLEMS.invalid_workspace_id,
	detail: "the workspace argument of the tool is not a UUID",
};

const IDEMPOTENCY_KEY_ARGUMENT = {
	type: "string",
	pattern: IDEMPOTENCY_KEY_PATTERN,
};

export type McpApi = Pick<HttpApi, "authenticate" | "pipeline" | "operations">;

type McpRequest = {
	readonly api: McpApi;
	readonly authentication: AuthenticatedToken;
	readonly correlationId: string;
};

export async function answerMcpRequest(
	api: McpApi,
	incoming: ApiRequest,
): Promise<Response> {
	const { request, correlationId } = incoming;
	if (request.method !== MCP_METHOD) {
		const response = problemResponse(MCP_METHOD_NOT_ALLOWED, correlationId);
		response.headers.set("Allow", MCP_METHOD);
		return response;
	}
	const authentication = await authenticateRequest(api, incoming);
	if (!authentication.authenticated) return authentication.response;
	const server = mcpServerFor({ api, authentication, correlationId });
	const transport = new WebStandardStreamableHTTPServerTransport({
		enableJsonResponse: true,
		maxRequestBodySize: MAX_BODY_BYTES,
	});
	try {
		await server.connect(transport);
		return await transport.handleRequest(request);
	} finally {
		await server.close();
	}
}

function mcpServerFor(mcpRequest: McpRequest): Server {
	const server = new Server(SERVER_INFO, { capabilities: { tools: {} } });
	server.setRequestHandler(ListToolsRequestSchema, () => ({
		tools: mcpRequest.api.operations.list().map(toolOf),
	}));
	server.setRequestHandler(CallToolRequestSchema, ({ params }) =>
		callTool(mcpRequest, params),
	);
	return server;
}

function toolNameOf(operationName: string): string {
	return operationName
		.replace(PLUGIN_ID_SEPARATOR, TOOL_PUBLISHER_SEPARATOR)
		.replace(OPERATION_NAME_SEPARATOR, TOOL_NAME_SEPARATOR);
}

function findOperationOfTool(
	operations: Pick<OperationRegistry, "list">,
	toolName: string,
): RegisteredOperation | undefined {
	return operations
		.list()
		.find((operation) => toolNameOf(operation.name) === toolName);
}

const SCOPE_ARGUMENTS: Record<
	OperationScope,
	{
		readonly properties: Readonly<Record<string, unknown>>;
		readonly required: readonly string[];
	}
> = {
	workspace: {
		properties: { workspace: { type: "string", format: "uuid" } },
		required: ["workspace"],
	},
	instance: { properties: {}, required: [] },
};

function toolOf(operation: RegisteredOperation): Tool {
	const scope = SCOPE_ARGUMENTS[operation.scope];
	return {
		name: toolNameOf(operation.name),
		inputSchema: {
			type: "object",
			properties: {
				...scope.properties,
				input: operation.describeInput(),
				...(operation.takesIdempotencyKey
					? { idempotencyKey: IDEMPOTENCY_KEY_ARGUMENT }
					: {}),
			},
			required: [...scope.required, "input"],
			additionalProperties: false,
		},
		annotations: { readOnlyHint: IS_READ_ONLY[operation.kind] },
	};
}

async function callTool(
	{ api, authentication, correlationId }: McpRequest,
	params: {
		readonly name: string;
		readonly arguments?: Readonly<Record<string, unknown>> | undefined;
	},
): Promise<CallToolResult> {
	const operation = findOperationOfTool(api.operations, params.name);
	if (operation === undefined)
		return toolError(unknownTool(params.name), correlationId);
	const workspace = workspaceArgumentOf(
		operation.scope,
		params.arguments?.workspace,
	);
	if (!workspace.valid) return toolError(workspace.problem, correlationId);
	const key = params.arguments?.idempotencyKey ?? null;
	const idempotencyKey = typeof key === "string" ? key : null;
	if (key !== idempotencyKey && operation.takesIdempotencyKey)
		return toolError(INVALID_IDEMPOTENCY_KEY, correlationId);
	const result = await api.pipeline.invoke({
		operation: operation.name,
		actor: authentication.actor,
		apiToken: authentication.apiToken,
		idempotencyKey,
		workspace: workspace.workspace,
		input: params.arguments?.input,
		correlationId,
	});
	if (!result.ok) return toolError(result.failure, correlationId);
	return { content: [{ type: "text", text: JSON.stringify(result.output) }] };
}

type WorkspaceArgument =
	| { readonly valid: true; readonly workspace: string | null }
	| { readonly valid: false; readonly problem: Problem };

function workspaceArgumentOf(
	scope: OperationScope,
	argument: unknown,
): WorkspaceArgument {
	switch (scope) {
		case "instance":
			return argument === undefined
				? { valid: true, workspace: null }
				: { valid: false, problem: WORKSPACE_NOT_EXPECTED };
		case "workspace":
			return typeof argument === "string" && isWorkspaceId(argument)
				? { valid: true, workspace: argument }
				: { valid: false, problem: INVALID_WORKSPACE_ARGUMENT };
	}
}

function unknownTool(toolName: string): Problem {
	return {
		code: "unknown_operation",
		kind: "not_found",
		detail: `no tool is named ${quote(toolName)}`,
		issues: [],
	};
}

function toolError(problem: Problem, correlationId: string): CallToolResult {
	return {
		isError: true,
		content: [
			{
				type: "text",
				text: JSON.stringify(toProblemDetails(problem, correlationId)),
			},
		],
	};
}
