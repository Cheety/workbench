import type { Actor } from "@workbench/sdk";
import type {
	AuthenticatedToken,
	Authentication,
	CallingToken,
} from "./api-tokens.ts";
import type { PluginClient } from "./client/client-catalog.ts";
import { answerInvitationRequest, INVITATION_PATH } from "./invitation-api.ts";
import { parseJsonText } from "./json-text.ts";
import type { Logger } from "./logger.ts";
import {
	answerOidcRequest,
	isOidcPath,
	type OidcLogInSetup,
} from "./oidc-api.ts";
import type { OperationPipeline } from "./operation-pipeline.ts";
import {
	byOperationName,
	type OperationRegistry,
} from "./operation-registry.ts";
import {
	type Problem,
	problemResponse,
	REQUEST_PROBLEMS,
} from "./problem-details.ts";
import type { RealtimeHub } from "./realtime-hub.ts";
import { limitedText } from "./request-body.ts";
import {
	answerSessionRequest,
	authenticateSession,
	SESSION_PATH,
	sessionTokenOf,
} from "./session-api.ts";
import type { Sessions } from "./sessions.ts";
import { isWorkspaceId } from "./workspaces.ts";

export const API_PATH_PREFIX = "/api/";

export const API_VERSION = "1";

export const OPERATION_PATH_TEMPLATE =
	"/api/workspaces/{workspace}/operations/{operation}";

const OPERATION_PATH_PATTERN =
	/^\/api\/workspaces\/([^/]+)\/operations\/([^/]+(?:\/[^/]+)?)$/;

export const INSTANCE_OPERATION_PATH_TEMPLATE = "/api/operations/{operation}";

const INSTANCE_OPERATION_PATH_PATTERN =
	/^\/api\/operations\/([^/]+(?:\/[^/]+)?)$/;

const OPERATION_METHOD = "POST";

export const OPERATION_LIST_PATH = "/api/operations";

const LIST_METHOD = "GET";

const OPERATION_LIST_METHOD_NOT_ALLOWED: Problem = {
	...REQUEST_PROBLEMS.method_not_allowed,
	detail: "the list of operations only accepts GET",
};

export const EXECUTABLE_OPERATION_LIST_PATH_TEMPLATE =
	"/api/workspaces/{workspace}/operations";

const EXECUTABLE_OPERATION_LIST_PATH_PATTERN =
	/^\/api\/workspaces\/([^/]+)\/operations$/;

const EXECUTABLE_OPERATION_LIST_METHOD_NOT_ALLOWED: Problem = {
	...REQUEST_PROBLEMS.method_not_allowed,
	detail:
		"the list of the operations a caller may call on a workspace only accepts GET",
};

export const PLUGIN_LIST_PATH = "/api/plugins";

const PLUGIN_LIST_METHOD_NOT_ALLOWED: Problem = {
	...REQUEST_PROBLEMS.method_not_allowed,
	detail: "the list of active plugins only accepts GET",
};

const BEARER = /^Bearer ([^\s]+)$/i;

export const IDEMPOTENCY_KEY_HEADER = "Idempotency-Key";

const STRUCTURED_FIELD_STRING = /^"((?:[^"\\]|\\["\\])*)"$/;

const STRUCTURED_FIELD_ESCAPE = /\\(["\\])/g;

export type HttpApi = {
	readonly authenticate: (token: string) => Promise<Authentication>;
	readonly sessions: Sessions;
	readonly oidc: OidcLogInSetup | null;
	readonly pipeline: OperationPipeline;
	readonly operations: Pick<OperationRegistry, "list">;
	readonly activePlugins: () => readonly string[];
	/** The client part of each plugin in the built client, by plugin ID. */
	readonly pluginClients: ReadonlyMap<string, PluginClient>;
	readonly realtime: RealtimeHub;
};

export type ApiRequest = {
	readonly request: Request;
	readonly path: string;
	readonly correlationId: string;
	readonly logger: Logger;
};

type ApiAuthentication =
	| Authentication
	| { readonly authenticated: false; readonly reason: "missing_token" };

export type RequestAuthentication =
	| AuthenticatedToken
	| { readonly authenticated: false; readonly response: Response };

export async function authenticateRequest(
	api: Pick<HttpApi, "authenticate">,
	{ request, correlationId, logger }: Omit<ApiRequest, "path">,
): Promise<RequestAuthentication> {
	const token = bearerToken(request);
	const authentication: ApiAuthentication =
		token === undefined
			? { authenticated: false, reason: "missing_token" }
			: await api.authenticate(token);
	if (authentication.authenticated) return authentication;
	logger.warn("request not authenticated", {
		reason: authentication.reason,
	});
	const response = problemResponse(
		REQUEST_PROBLEMS.unauthenticated,
		correlationId,
	);
	response.headers.set("WWW-Authenticate", "Bearer");
	return { authenticated: false, response };
}

type CallerAuthentication =
	| {
			readonly authenticated: true;
			readonly actor: Actor;
			readonly apiToken: CallingToken | null;
	  }
	| { readonly authenticated: false; readonly response: Response };

export async function authenticateCaller(
	api: Pick<HttpApi, "authenticate" | "sessions">,
	incoming: Omit<ApiRequest, "path">,
): Promise<CallerAuthentication> {
	const sessionToken = sessionTokenOf(incoming.request);
	if (
		sessionToken === undefined ||
		incoming.request.headers.has("Authorization")
	)
		return authenticateRequest(api, incoming);
	const caller = await authenticateSession(
		api.sessions,
		sessionToken,
		incoming,
	);
	return caller.authenticated
		? { authenticated: true, actor: caller.actor, apiToken: null }
		: caller;
}

export async function answerApiRequest(
	api: HttpApi,
	{ request, path, correlationId, logger }: ApiRequest,
): Promise<Response> {
	if (path === SESSION_PATH)
		return answerSessionRequest(api.sessions, {
			request,
			correlationId,
			logger,
		});
	if (path === INVITATION_PATH)
		return answerInvitationRequest(api.sessions, {
			request,
			correlationId,
			logger,
		});
	if (isOidcPath(path))
		return api.oidc === null
			? problemResponse(REQUEST_PROBLEMS.route_not_found, correlationId)
			: answerOidcRequest(api.oidc, api.sessions, {
					request,
					path,
					correlationId,
					logger,
				});
	if (path === OPERATION_LIST_PATH)
		return listOperations(api, { request, correlationId, logger });
	if (path === PLUGIN_LIST_PATH)
		return listPlugins(api, { request, correlationId, logger });
	const listedWorkspace = EXECUTABLE_OPERATION_LIST_PATH_PATTERN.exec(path);
	if (listedWorkspace !== null)
		return listExecutableOperations(api, listedWorkspace[1] ?? "", {
			request,
			correlationId,
			logger,
		});
	const route = routeOf(path);
	if (route !== null && request.method !== OPERATION_METHOD) {
		const response = problemResponse(
			REQUEST_PROBLEMS.method_not_allowed,
			correlationId,
		);
		response.headers.set("Allow", OPERATION_METHOD);
		return response;
	}
	const authentication = await authenticateCaller(api, {
		request,
		correlationId,
		logger,
	});
	if (!authentication.authenticated) return authentication.response;
	if (route === null)
		return problemResponse(REQUEST_PROBLEMS.route_not_found, correlationId);
	const workspace =
		route.workspace === null ? null : decodedSegment(route.workspace);
	const operation = decodedSegments(route.operation);
	if (workspace === undefined || operation === undefined)
		return problemResponse(REQUEST_PROBLEMS.malformed_path, correlationId);
	if (workspace !== null && !isWorkspaceId(workspace))
		return problemResponse(
			REQUEST_PROBLEMS.invalid_workspace_id,
			correlationId,
		);
	const body = await limitedText(request);
	if (body === undefined)
		return problemResponse(REQUEST_PROBLEMS.body_too_large, correlationId);
	const input = parseJsonText(body);
	if (!input.parsed)
		return problemResponse(REQUEST_PROBLEMS.invalid_input, correlationId);
	const result = await api.pipeline.invoke({
		operation,
		actor: authentication.actor,
		apiToken: authentication.apiToken,
		idempotencyKey: idempotencyKeyOf(request),
		workspace,
		input: input.value,
		correlationId,
	});
	return result.ok
		? Response.json(result.output)
		: problemResponse(result.failure, correlationId);
}

type OperationRoute = {
	readonly workspace: string | null;
	readonly operation: string;
};

function routeOf(path: string): OperationRoute | null {
	const onWorkspace = OPERATION_PATH_PATTERN.exec(path);
	if (onWorkspace !== null) {
		const [, workspace = "", operation = ""] = onWorkspace;
		return { workspace, operation };
	}
	const onInstance = INSTANCE_OPERATION_PATH_PATTERN.exec(path);
	if (onInstance === null) return null;
	const [, operation = ""] = onInstance;
	return { workspace: null, operation };
}

function listMethodNotAllowed(
	problem: Problem,
	correlationId: string,
): Response {
	const response = problemResponse(problem, correlationId);
	response.headers.set("Allow", LIST_METHOD);
	return response;
}

async function listPlugins(
	api: HttpApi,
	incoming: Omit<ApiRequest, "path">,
): Promise<Response> {
	if (incoming.request.method !== LIST_METHOD)
		return listMethodNotAllowed(
			PLUGIN_LIST_METHOD_NOT_ALLOWED,
			incoming.correlationId,
		);
	const authentication = await authenticateCaller(api, incoming);
	if (!authentication.authenticated) return authentication.response;
	return Response.json({
		plugins: api.activePlugins().map((name) => {
			const client = api.pluginClients.get(name);
			return client === undefined ? { name } : { name, client };
		}),
	});
}

async function listOperations(
	api: HttpApi,
	incoming: Omit<ApiRequest, "path">,
): Promise<Response> {
	if (incoming.request.method !== LIST_METHOD)
		return listMethodNotAllowed(
			OPERATION_LIST_METHOD_NOT_ALLOWED,
			incoming.correlationId,
		);
	const authentication = await authenticateCaller(api, incoming);
	if (!authentication.authenticated) return authentication.response;
	return Response.json({
		operations: api.operations
			.list()
			.map(({ name, kind }) => ({ name, kind }))
			.toSorted(byOperationName),
	});
}

async function listExecutableOperations(
	api: HttpApi,
	segment: string,
	incoming: Omit<ApiRequest, "path">,
): Promise<Response> {
	if (incoming.request.method !== LIST_METHOD)
		return listMethodNotAllowed(
			EXECUTABLE_OPERATION_LIST_METHOD_NOT_ALLOWED,
			incoming.correlationId,
		);
	const authentication = await authenticateCaller(api, incoming);
	if (!authentication.authenticated) return authentication.response;
	const workspace = decodedSegment(segment);
	if (workspace === undefined)
		return problemResponse(
			REQUEST_PROBLEMS.malformed_path,
			incoming.correlationId,
		);
	if (!isWorkspaceId(workspace))
		return problemResponse(
			REQUEST_PROBLEMS.invalid_workspace_id,
			incoming.correlationId,
		);
	const result = await api.pipeline.listExecutableOperations({
		actor: authentication.actor,
		apiToken: authentication.apiToken,
		workspace,
	});
	if (!result.ok)
		return problemResponse(result.failure, incoming.correlationId);
	return Response.json({
		operations: result.operations
			.map(({ name, kind }) => ({ name, kind }))
			.toSorted(byOperationName),
	});
}

function decodedSegment(segment: string): string | undefined {
	try {
		return decodeURIComponent(segment);
	} catch (error) {
		if (error instanceof URIError) return undefined;
		throw error;
	}
}

function decodedSegments(path: string): string | undefined {
	const segments = path.split("/").map(decodedSegment);
	return segments.every((segment) => segment !== undefined)
		? segments.join("/")
		: undefined;
}

function bearerToken(request: Request): string | undefined {
	const header = request.headers.get("Authorization");
	if (header === null) return undefined;
	return BEARER.exec(header)?.[1];
}

function idempotencyKeyOf(request: Request): string | null {
	const header = request.headers.get(IDEMPOTENCY_KEY_HEADER);
	if (header === null) return null;
	const quoted = STRUCTURED_FIELD_STRING.exec(header);
	if (quoted === null) return header;
	const [, inside = ""] = quoted;
	return inside.replace(STRUCTURED_FIELD_ESCAPE, "$1");
}
