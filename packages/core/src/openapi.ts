import { fileURLToPath } from "node:url";
import { DATABASE_CAPABILITY, OPERATION_KINDS } from "@workbench/sdk";
import { pluginClientSchema } from "./client/client-catalog.ts";
import { OIDC_CALLBACK_PATH, OIDC_LOGIN_PATH } from "./config.ts";
import { coreOperations } from "./core-operations.ts";
import { discoveredPluginsOf } from "./discovered-plugins.ts";
import type { SetTimer } from "./hook-timeout.ts";
import {
	API_VERSION,
	EXECUTABLE_OPERATION_LIST_PATH_TEMPLATE,
	IDEMPOTENCY_KEY_HEADER,
	INSTANCE_OPERATION_PATH_TEMPLATE,
	OPERATION_LIST_PATH,
	OPERATION_PATH_TEMPLATE,
	PLUGIN_LIST_PATH,
} from "./http-api.ts";
import { IDEMPOTENCY_KEY_PATTERN } from "./idempotency-keys.ts";
import { INVITATION_PATH, invitedUserSchema } from "./invitation-api.ts";
import { type JsonSchema, jsonSchemaReaderOf } from "./json-schema.ts";
import type { PluginPackage } from "./kernel.ts";
import { OIDC_LOGIN_COOKIE } from "./oidc-api.ts";
import { denialsOf } from "./operation-pipeline.ts";
import {
	byOperationName,
	type OperationScope,
	problemCodeOf,
	type RegisteredOperation,
} from "./operation-registry.ts";
import { declaredOverridesOf } from "./overrides.ts";
import { NO_ATTEMPTED_PLUGINS } from "./plugin-administration.ts";
import type { ValidPlugin } from "./plugin-manifest.ts";
import { NO_REGISTRATIONS } from "./plugin-registrations.ts";
import {
	PROBLEM_CONTENT_TYPE,
	type Problem,
	REQUEST_PROBLEMS,
	statusOf,
} from "./problem-details.ts";
import { CORRELATION_ID_HEADER, VALID_CORRELATION_ID } from "./server.ts";
import {
	CSRF_TOKEN_HEADER,
	credentialsSchema,
	openedSessionSchema,
	SESSION_COOKIE,
	SESSION_PATH,
} from "./session-api.ts";
import { declaredSettingsOf } from "./settings.ts";
import { WORKBENCH_VERSION } from "./workbench-version.ts";

export const OPENAPI_DOCUMENT_PATH = fileURLToPath(
	new URL("../../../docs/openapi.json", import.meta.url),
);

const OPENAPI_VERSION = "3.1.1";

const JSON_CONTENT_TYPE = "application/json";

const LOAD_TIMEOUT_MS = 10_000;

const PROBLEM_DETAILS_REF = "#/components/schemas/ProblemDetails";

const CORRELATION_ID_REF = "#/components/headers/CorrelationId";

type Content = {
	readonly [contentType: string]: { readonly schema: JsonSchema };
};

type Responses = {
	readonly [status: string]: {
		readonly description: string;
		readonly headers: { readonly [name: string]: JsonSchema };
		readonly content: Content;
	};
};

export type OpenApiOperation = {
	readonly operationId: string;
	readonly parameters: readonly JsonSchema[];
	readonly requestBody: { readonly required: true; readonly content: Content };
	readonly responses: Responses;
};

type OpenApiListing = {
	readonly operationId: string;
	readonly responses: Responses;
};

type OpenApiWorkspaceListing = OpenApiListing & {
	readonly parameters: readonly JsonSchema[];
};

type Security = readonly JsonSchema[];

type OpenApiSessionItem = {
	readonly post: OpenApiOperation & { readonly security: Security };
	readonly get: OpenApiListing & { readonly security: Security };
	readonly delete: {
		readonly operationId: string;
		readonly security: Security;
		readonly parameters: readonly JsonSchema[];
		readonly responses: {
			readonly [status: string]:
				| Responses[string]
				| Omit<Responses[string], "content">;
		};
	};
};

type OpenApiRedirect = {
	readonly operationId: string;
	readonly security: Security;
	readonly parameters: readonly JsonSchema[];
	readonly responses: {
		readonly [status: string]:
			| Responses[string]
			| Omit<Responses[string], "content">;
	};
};

type OpenApiPathItem =
	| { readonly post: OpenApiOperation; readonly get?: never }
	| { readonly get: OpenApiListing; readonly post?: never }
	| { readonly get: OpenApiRedirect; readonly post?: never }
	| OpenApiSessionItem;

export type OpenApiDocument = {
	readonly openapi: string;
	readonly info: { readonly title: string; readonly version: string };
	readonly security: readonly JsonSchema[];
	readonly components: JsonSchema;
	readonly paths: {
		readonly [path: string]: OpenApiPathItem | undefined;
	};
};

export class HttpApiDescriptionError extends Error {
	constructor(detail: string) {
		super(`the HTTP API cannot be described: ${detail}`);
		this.name = "HttpApiDescriptionError";
	}
}

const PROBLEM_DETAILS_SCHEMA: JsonSchema = {
	type: "object",
	properties: {
		type: { type: "string" },
		title: { type: "string" },
		status: { type: "integer" },
		detail: { type: "string" },
		code: { type: "string" },
		correlationId: { type: "string" },
		issues: {
			type: "array",
			items: {
				type: "object",
				properties: {
					path: {
						type: "array",
						items: { type: ["string", "integer"] },
					},
					message: { type: "string" },
				},
				required: ["path", "message"],
			},
		},
	},
	required: [
		"type",
		"title",
		"status",
		"detail",
		"code",
		"correlationId",
		"issues",
	],
};

const CORRELATION_ID_HEADER_SCHEMA: JsonSchema = {
	description: "the correlation ID of the request, also in its log entries",
	required: true,
	schema: { type: "string", pattern: VALID_CORRELATION_ID.source },
};

const WORKSPACE_PARAMETER: JsonSchema = {
	name: "workspace",
	in: "path",
	required: true,
	schema: { type: "string", format: "uuid" },
};

const IDEMPOTENCY_KEY_PARAMETER: JsonSchema = {
	name: IDEMPOTENCY_KEY_HEADER,
	in: "header",
	required: false,
	description:
		"a key of the caller under which a repeated call receives the answer of the first instead of running the mutation again",
	schema: { type: "string", pattern: IDEMPOTENCY_KEY_PATTERN },
};

const RESPONSE_HEADERS = {
	[CORRELATION_ID_HEADER]: { $ref: CORRELATION_ID_REF },
};

const PROBLEM_CONTENT: Content = {
	[PROBLEM_CONTENT_TYPE]: { schema: { $ref: PROBLEM_DETAILS_REF } },
};

const UNAUTHENTICATED_RESPONSE = {
	description:
		"the request carries neither a valid API token nor a valid session cookie",
	headers: RESPONSE_HEADERS,
	content: PROBLEM_CONTENT,
};

const OPERATION_LIST_SCHEMA: JsonSchema = {
	type: "object",
	properties: {
		operations: {
			type: "array",
			items: {
				type: "object",
				properties: {
					name: { type: "string" },
					kind: { enum: OPERATION_KINDS },
				},
				required: ["name", "kind"],
			},
		},
	},
	required: ["operations"],
};

const OPERATION_LISTING: OpenApiListing = {
	operationId: "listOperations",
	responses: {
		"200": {
			description:
				"the operations of the core and the active plugins, sorted by the code points of the name",
			headers: RESPONSE_HEADERS,
			content: { [JSON_CONTENT_TYPE]: { schema: OPERATION_LIST_SCHEMA } },
		},
		"401": UNAUTHENTICATED_RESPONSE,
		default: {
			description: "the request failed",
			headers: RESPONSE_HEADERS,
			content: PROBLEM_CONTENT,
		},
	},
};

const EXECUTABLE_OPERATION_LISTING: OpenApiWorkspaceListing = {
	operationId: "listExecutableOperations",
	parameters: [WORKSPACE_PARAMETER],
	responses: {
		"200": {
			description:
				"the operations on the workspace the caller may call there, by the same rules as a call, sorted by the code points of the name",
			headers: RESPONSE_HEADERS,
			content: { [JSON_CONTENT_TYPE]: { schema: OPERATION_LIST_SCHEMA } },
		},
		"401": UNAUTHENTICATED_RESPONSE,
		"404": {
			description:
				"the workspace does not exist, or the caller may call no operation on it for want of a membership (workspace_not_found)",
			headers: RESPONSE_HEADERS,
			content: PROBLEM_CONTENT,
		},
		default: {
			description: "the request failed",
			headers: RESPONSE_HEADERS,
			content: PROBLEM_CONTENT,
		},
	},
};

const PLUGIN_LIST_SCHEMA: JsonSchema = {
	type: "object",
	properties: {
		plugins: {
			type: "array",
			items: {
				type: "object",
				properties: {
					name: { type: "string" },
					client: jsonSchemaReaderOf(pluginClientSchema, "input")(),
				},
				required: ["name"],
			},
		},
	},
	required: ["plugins"],
};

const PLUGIN_LISTING: OpenApiListing = {
	operationId: "listPlugins",
	responses: {
		"200": {
			description:
				"the active plugins in the order of their activation; a plugin with a client part in its artifact carries its catalog, the chunk of its code, which the shell loads on demand, and its stylesheet",
			headers: RESPONSE_HEADERS,
			content: { [JSON_CONTENT_TYPE]: { schema: PLUGIN_LIST_SCHEMA } },
		},
		"401": UNAUTHENTICATED_RESPONSE,
		default: {
			description: "the request failed",
			headers: RESPONSE_HEADERS,
			content: PROBLEM_CONTENT,
		},
	},
};

const SESSION_SECURITY: Security = [{ session: [] }];

const SESSION_CONTENT: Content = {
	[JSON_CONTENT_TYPE]: {
		schema: jsonSchemaReaderOf(openedSessionSchema, "output")(),
	},
};

const NO_SESSION_RESPONSE = {
	description: "the request carries no valid session cookie",
	headers: RESPONSE_HEADERS,
	content: PROBLEM_CONTENT,
};

const CSRF_TOKEN_DESCRIPTION =
	"the CSRF token of the session, which every request with the session cookie needs except GET and HEAD";

const CSRF_TOKEN_PARAMETER: JsonSchema = {
	name: CSRF_TOKEN_HEADER,
	in: "header",
	required: true,
	description: CSRF_TOKEN_DESCRIPTION,
	schema: { type: "string" },
};

const OPERATION_CSRF_TOKEN_PARAMETER: JsonSchema = {
	...CSRF_TOKEN_PARAMETER,
	required: false,
	description: `${CSRF_TOKEN_DESCRIPTION}; a call with a bearer token needs none`,
};

const SESSION_ITEM: OpenApiSessionItem = {
	post: {
		operationId: "logIn",
		security: [],
		parameters: [],
		requestBody: {
			required: true,
			content: {
				[JSON_CONTENT_TYPE]: {
					schema: jsonSchemaReaderOf(credentialsSchema, "input")(),
				},
			},
		},
		responses: {
			"200": {
				description:
					"the user is logged in; Set-Cookie carries the session cookie, the body its CSRF token",
				headers: {
					...RESPONSE_HEADERS,
					"Set-Cookie": {
						description: `the session cookie ${SESSION_COOKIE}, Secure, HttpOnly and SameSite=Strict`,
						required: true,
						schema: { type: "string" },
					},
				},
				content: SESSION_CONTENT,
			},
			"401": {
				description:
					"the name or the password is wrong, for an unknown name as for a wrong password: invalid_credentials",
				headers: RESPONSE_HEADERS,
				content: PROBLEM_CONTENT,
			},
			"429": {
				description: "too many failed logins with this name: login_throttled",
				headers: {
					...RESPONSE_HEADERS,
					"Retry-After": {
						description: "the seconds until the name may try again",
						required: true,
						schema: { type: "integer", minimum: 1 },
					},
				},
				content: PROBLEM_CONTENT,
			},
			"503": {
				description:
					"the instance is checking too many passwords at once: too_many_password_checks",
				headers: {
					...RESPONSE_HEADERS,
					"Retry-After": {
						description: "the seconds until the login may be tried again",
						required: true,
						schema: { type: "integer", minimum: 1 },
					},
				},
				content: PROBLEM_CONTENT,
			},
			default: {
				description: "the login failed",
				headers: RESPONSE_HEADERS,
				content: PROBLEM_CONTENT,
			},
		},
	},
	get: {
		operationId: "showSession",
		security: SESSION_SECURITY,
		responses: {
			"200": {
				description: "the user, CSRF token and expiry of the session",
				headers: RESPONSE_HEADERS,
				content: SESSION_CONTENT,
			},
			"401": NO_SESSION_RESPONSE,
			default: {
				description: "the request failed",
				headers: RESPONSE_HEADERS,
				content: PROBLEM_CONTENT,
			},
		},
	},
	delete: {
		operationId: "logOut",
		security: SESSION_SECURITY,
		parameters: [CSRF_TOKEN_PARAMETER],
		responses: {
			"204": {
				description:
					"the session has ended; Set-Cookie removes the session cookie",
				headers: RESPONSE_HEADERS,
			},
			"401": NO_SESSION_RESPONSE,
			"403": {
				description:
					"the request lacks the CSRF token of the session: invalid_csrf_token",
				headers: RESPONSE_HEADERS,
				content: PROBLEM_CONTENT,
			},
			default: {
				description: "the request failed",
				headers: RESPONSE_HEADERS,
				content: PROBLEM_CONTENT,
			},
		},
	},
};

const INVITATION_REDEMPTION: OpenApiOperation & {
	readonly security: Security;
} = {
	operationId: "redeemInvitation",
	security: [],
	parameters: [],
	requestBody: {
		required: true,
		content: {
			[JSON_CONTENT_TYPE]: {
				schema: jsonSchemaReaderOf(invitedUserSchema, "input")(),
			},
		},
	},
	responses: {
		"200": {
			description:
				"the invitation created the user with its membership and logged it in; Set-Cookie carries the session cookie, the body its CSRF token",
			headers: {
				...RESPONSE_HEADERS,
				"Set-Cookie": {
					description: `the session cookie ${SESSION_COOKIE}, Secure, HttpOnly and SameSite=Strict`,
					required: true,
					schema: { type: "string" },
				},
			},
			content: SESSION_CONTENT,
		},
		"400": {
			description:
				"the body names no token, no valid user name or a password outside 15 to 256 characters: invalid_input",
			headers: RESPONSE_HEADERS,
			content: PROBLEM_CONTENT,
		},
		"401": {
			description:
				"the token names no invitation, or one redeemed, revoked or expired, without telling which: invalid_invitation",
			headers: RESPONSE_HEADERS,
			content: PROBLEM_CONTENT,
		},
		"409": {
			description:
				"another user has the name already; the invitation stays redeemable: user_name_taken",
			headers: RESPONSE_HEADERS,
			content: PROBLEM_CONTENT,
		},
		"429": {
			description:
				"more than five redemptions of this invitation within 15 minutes: redemption_throttled",
			headers: {
				...RESPONSE_HEADERS,
				"Retry-After": {
					description: "the seconds until the invitation may be redeemed again",
					required: true,
					schema: { type: "integer", minimum: 1 },
				},
			},
			content: PROBLEM_CONTENT,
		},
		"503": {
			description:
				"the instance is checking or hashing too many passwords at once: too_many_password_checks",
			headers: {
				...RESPONSE_HEADERS,
				"Retry-After": {
					description: "the seconds until the redemption may be tried again",
					required: true,
					schema: { type: "integer", minimum: 1 },
				},
			},
			content: PROBLEM_CONTENT,
		},
		default: {
			description: "the redemption failed",
			headers: RESPONSE_HEADERS,
			content: PROBLEM_CONTENT,
		},
	},
};

const OIDC_NOT_CONFIGURED_RESPONSE = {
	description:
		"the instance has no OIDC configuration and only offers the local login: route_not_found",
	headers: RESPONSE_HEADERS,
	content: PROBLEM_CONTENT,
};

const OIDC_PROVIDER_FAILED_RESPONSE = {
	description:
		"the OIDC provider could not be reached or refused the login: oidc_provider_failed",
	headers: RESPONSE_HEADERS,
	content: PROBLEM_CONTENT,
};

const OIDC_FAILED_RESPONSE = {
	description: "the login failed",
	headers: RESPONSE_HEADERS,
	content: PROBLEM_CONTENT,
};

function queryParameter(name: string, description: string): JsonSchema {
	return {
		name,
		in: "query",
		required: false,
		description,
		schema: { type: "string" },
	};
}

const OIDC_LOGIN_START: OpenApiRedirect = {
	operationId: "startOidcLogin",
	security: [],
	parameters: [],
	responses: {
		"303": {
			description:
				"Location sends the browser to the OIDC provider; Set-Cookie carries the login cookie",
			headers: {
				...RESPONSE_HEADERS,
				Location: {
					description: "the authorization URL of the OIDC provider",
					required: true,
					schema: { type: "string", format: "uri" },
				},
				"Set-Cookie": {
					description: `the login cookie ${OIDC_LOGIN_COOKIE}, Secure, HttpOnly and SameSite=Lax, for ten minutes`,
					required: true,
					schema: { type: "string" },
				},
			},
		},
		"404": OIDC_NOT_CONFIGURED_RESPONSE,
		"502": OIDC_PROVIDER_FAILED_RESPONSE,
		default: OIDC_FAILED_RESPONSE,
	},
};

const OIDC_LOGIN_CALLBACK: OpenApiRedirect = {
	operationId: "completeOidcLogin",
	security: [],
	parameters: [
		queryParameter("state", "the state the OIDC provider returns"),
		queryParameter("code", "the authorization code of the OIDC provider"),
		queryParameter("error", "the error the OIDC provider answers with"),
		{
			name: OIDC_LOGIN_COOKIE,
			in: "cookie",
			required: false,
			description: "the login cookie the start of the login set",
			schema: { type: "string" },
		},
	],
	responses: {
		"303": {
			description:
				"the user is logged in, created at the first login of the identity; Location is /, Set-Cookie carries the session cookie and removes the login cookie",
			headers: {
				...RESPONSE_HEADERS,
				Location: {
					description: "the start page of the instance",
					required: true,
					schema: { type: "string" },
				},
				"Set-Cookie": {
					description: `the session cookie ${SESSION_COOKIE}, Secure, HttpOnly and SameSite=Strict, and the removed login cookie`,
					required: true,
					schema: { type: "string" },
				},
			},
		},
		"400": {
			description:
				"the state does not belong to the login cookie, or the ID token cannot be trusted: invalid_oidc_response",
			headers: RESPONSE_HEADERS,
			content: PROBLEM_CONTENT,
		},
		"404": OIDC_NOT_CONFIGURED_RESPONSE,
		"409": {
			description:
				"no user is linked to the identity at the OIDC provider, and another user has the name from its claims already: oidc_user_name_taken",
			headers: RESPONSE_HEADERS,
			content: PROBLEM_CONTENT,
		},
		"422": {
			description:
				"no user is linked to the identity at the OIDC provider, and neither preferred_username, email nor sub is a valid user name: oidc_user_name_missing",
			headers: RESPONSE_HEADERS,
			content: PROBLEM_CONTENT,
		},
		"502": OIDC_PROVIDER_FAILED_RESPONSE,
		default: OIDC_FAILED_RESPONSE,
	},
};

const PATH_TEMPLATES: Record<OperationScope, string> = {
	workspace: OPERATION_PATH_TEMPLATE,
	instance: INSTANCE_OPERATION_PATH_TEMPLATE,
};

const SCOPE_PARAMETERS: Record<OperationScope, readonly JsonSchema[]> = {
	workspace: [WORKSPACE_PARAMETER],
	instance: [],
};

export async function describeHttpApi(
	packages: readonly PluginPackage[],
	setTimer: SetTimer,
): Promise<OpenApiDocument> {
	const operations = await operationsOf(packages, setTimer);
	return {
		openapi: OPENAPI_VERSION,
		info: { title: "Workbench HTTP API", version: API_VERSION },
		security: [{ apiToken: [] }, { session: [] }],
		components: {
			securitySchemes: {
				apiToken: { type: "http", scheme: "bearer" },
				session: { type: "apiKey", in: "cookie", name: SESSION_COOKIE },
			},
			schemas: { ProblemDetails: PROBLEM_DETAILS_SCHEMA },
			headers: { CorrelationId: CORRELATION_ID_HEADER_SCHEMA },
		},
		paths: {
			[OPERATION_LIST_PATH]: { get: OPERATION_LISTING },
			[PLUGIN_LIST_PATH]: { get: PLUGIN_LISTING },
			[EXECUTABLE_OPERATION_LIST_PATH_TEMPLATE]: {
				get: EXECUTABLE_OPERATION_LISTING,
			},
			[SESSION_PATH]: SESSION_ITEM,
			[INVITATION_PATH]: { post: INVITATION_REDEMPTION },
			[OIDC_LOGIN_PATH]: { get: OIDC_LOGIN_START },
			[OIDC_CALLBACK_PATH]: { get: OIDC_LOGIN_CALLBACK },
			...Object.fromEntries(
				operations
					.toSorted(byOperationName)
					.map((operation) => [
						PATH_TEMPLATES[operation.scope].replace(
							"{operation}",
							operation.name,
						),
						{ post: describeOperation(operation) },
					]),
			),
		},
	};
}

async function operationsOf(
	packages: readonly PluginPackage[],
	setTimer: SetTimer,
): Promise<readonly RegisteredOperation[]> {
	const discovered = discoveredPluginsOf(
		{ packages, rejected: [] },
		[DATABASE_CAPABILITY],
		{
			ms: LOAD_TIMEOUT_MS,
			setTimer,
		},
	);
	const plugins: ValidPlugin[] = [];
	for (const { pluginId } of packages) {
		const load = await discovered.load(pluginId);
		if (!load.loaded) throw new HttpApiDescriptionError(load.failure.detail);
		plugins.push(load.plugin);
	}
	return [
		...coreOperations({
			settings: declaredSettingsOf(
				plugins.flatMap((plugin) => plugin.settings),
			),
			linkTypes: new Set(plugins.flatMap((plugin) => plugin.linkTypes)),
			overrides: declaredOverridesOf(
				plugins.flatMap((plugin) => plugin.overrides),
			),
			registrations: NO_REGISTRATIONS,
			attempted: NO_ATTEMPTED_PLUGINS,
			workbenchVersion: WORKBENCH_VERSION,
		}),
		...plugins.flatMap((plugin) => plugin.operations),
	];
}

function describeOperation(operation: RegisteredOperation): OpenApiOperation {
	return {
		operationId: operation.name,
		parameters: [
			...SCOPE_PARAMETERS[operation.scope],
			...(operation.takesIdempotencyKey ? [IDEMPOTENCY_KEY_PARAMETER] : []),
			OPERATION_CSRF_TOKEN_PARAMETER,
		],
		requestBody: {
			required: true,
			content: { [JSON_CONTENT_TYPE]: { schema: operation.describeInput() } },
		},
		responses: {
			"200": {
				description: "the output of the operation",
				headers: RESPONSE_HEADERS,
				content: {
					[JSON_CONTENT_TYPE]: { schema: operation.describeOutput() },
				},
			},
			"401": UNAUTHENTICATED_RESPONSE,
			...refusedResponsesOf(operation),
			default: {
				description: "the operation failed",
				headers: RESPONSE_HEADERS,
				content: PROBLEM_CONTENT,
			},
		},
	};
}

type DocumentedProblem = Pick<Problem, "code" | "kind">;

type DeclaredProblem = DocumentedProblem & { readonly description: string };

function declaredProblemsOf(
	operation: RegisteredOperation,
): readonly DeclaredProblem[] {
	return [...(operation.declaredErrors ?? [])].map(
		([code, { kind, description }]) => ({
			code: problemCodeOf(operation.owner, code),
			kind,
			description,
		}),
	);
}

function describeRefusals(
	denials: readonly DocumentedProblem[],
	declared: readonly DeclaredProblem[],
): string {
	return [
		...(denials.length > 0
			? [`the call was denied: ${denials.map(({ code }) => code).join(", ")}`]
			: []),
		...(declared.length > 0
			? [
					`the operation failed: ${declared.map(({ code, description }) => `${code} (${description})`).join(", ")}`,
				]
			: []),
	].join("; ");
}

function refusedResponsesOf(operation: RegisteredOperation): Responses {
	const denials: readonly DocumentedProblem[] = [
		...denialsOf(operation),
		REQUEST_PROBLEMS.invalid_csrf_token,
	];
	const declared = declaredProblemsOf(operation);
	const statusOfProblem = ({ kind }: DocumentedProblem) => statusOf(kind);
	const denialsByStatus = Map.groupBy(denials, statusOfProblem);
	const declaredByStatus = Map.groupBy(declared, statusOfProblem);
	const statuses = new Set([
		...denialsByStatus.keys(),
		...declaredByStatus.keys(),
	]);
	return Object.fromEntries(
		[...statuses].map((status) => {
			const denied = denialsByStatus.get(status) ?? [];
			const failed = declaredByStatus.get(status) ?? [];
			return [
				String(status),
				{
					description: describeRefusals(denied, failed),
					headers: RESPONSE_HEADERS,
					content: {
						[PROBLEM_CONTENT_TYPE]: {
							schema: {
								allOf: [
									{ $ref: PROBLEM_DETAILS_REF },
									{
										properties: {
											code: {
												enum: [...denied, ...failed].map(({ code }) => code),
											},
										},
									},
								],
							},
						},
					},
				},
			];
		}),
	);
}
