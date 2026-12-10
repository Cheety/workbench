import { afterEach, describe, expect, test } from "bun:test";
import { defineOperation, definePlugin } from "@workbench/sdk";
import { z } from "zod";
import { coreOperations } from "./core-operations.ts";
import { setSystemTimer } from "./hook-timeout.ts";
import type { PluginPackage } from "./kernel.ts";
import {
	describeHttpApi,
	OPENAPI_DOCUMENT_PATH,
	type OpenApiDocument,
	type OpenApiOperation,
} from "./openapi.ts";
import { NO_OVERRIDES } from "./overrides.ts";
import { NO_ATTEMPTED_PLUGINS } from "./plugin-administration.ts";
import { discoverPluginPackages } from "./plugin-discovery.ts";
import { NO_REGISTRATIONS } from "./plugin-registrations.ts";
import { NO_SETTINGS } from "./settings.ts";
import {
	API_INSTANCE_WORKSPACE,
	type ApiInstance,
	startApiInstance,
} from "./testing/api-instance.ts";
import { WORKBENCH_VERSION } from "./workbench-version.ts";

const PACKAGES_DIRECTORY = new URL("../../", import.meta.url).pathname;

const renameLabel = defineOperation({
	name: "renameLabel",
	kind: "mutation",
	target: "workspace",
	right: "acme/board.label.edit",
	input: z.object({ label: z.string().min(1) }),
	output: z.object({ label: z.string() }),
	execute: async ({ label }) => ({ label }),
});

const moveLabel = defineOperation({
	...renameLabel,
	name: "moveLabel",
	target: "object",
});

const archiveLabel = defineOperation({
	...renameLabel,
	name: "archiveLabel",
	target: "object",
	errors: {
		label_in_use: {
			kind: "conflict",
			description: "cards still carry the label",
		},
		label_archived: {
			kind: "conflict",
			description: "the label is archived already",
		},
		label_set_not_found: {
			kind: "not_found",
			description: "the label names a label set that does not exist",
		},
	},
});

const opaqueSchema = {
	"~standard": {
		version: 1,
		vendor: "acme/board",
		validate: (value: unknown) => ({ value }),
	},
} as const;

const countLabels = defineOperation({
	name: "countLabels",
	kind: "query",
	target: "workspace",
	right: "acme/board.label.read",
	input: opaqueSchema,
	output: opaqueSchema,
	execute: async () => 0,
});

const board: PluginPackage = {
	packageName: "@workbench/plugin-board",
	pluginId: "acme/board",
	version: "1.0.0",
	loadDefinition: async () => ({
		...definePlugin({ manifest: { name: "acme/board" } }),
		rights: [
			{ name: "acme/board.label.edit", defaultRoles: ["owner"] },
			{ name: "acme/board.label.read", defaultRoles: ["owner"] },
		],
		operations: [renameLabel, countLabels, moveLabel, archiveLabel],
	}),
};

const findLabels = defineOperation({
	...countLabels,
	name: "findLabels",
	right: "acme/tagging.label.read",
});

const findLabelSets = defineOperation({
	...findLabels,
	name: "findLabelSets",
});

const tagging: PluginPackage = {
	packageName: "@workbench/plugin-tagging",
	pluginId: "acme/tagging",
	version: "1.0.0",
	loadDefinition: async () => ({
		...definePlugin({ manifest: { name: "acme/tagging" } }),
		rights: [{ name: "acme/tagging.label.read", defaultRoles: ["owner"] }],
		operations: [findLabels, findLabelSets],
	}),
};

const RENAME_LABEL_PATH = `/api/workspaces/${API_INSTANCE_WORKSPACE}/operations/acme/board.renameLabel`;

const AUDIT_PATH =
	"/api/workspaces/{workspace}/operations/core.listAuditEntries";

const AUDIT_INSTANCE_PATH = `/api/workspaces/${API_INSTANCE_WORKSPACE}/operations/core.listAuditEntries`;

const auditPage = z.looseObject({
	entries: z.array(z.looseObject({ occurredAt: z.string() })),
});

const problemCode = z.looseObject({ code: z.string() });

const jsonSchema = z.record(z.string(), z.unknown());

const documentedComponents = z.object({
	schemas: z.record(z.string(), jsonSchema),
	headers: z.object({ CorrelationId: z.object({ schema: jsonSchema }) }),
});

const instances = new Set<ApiInstance>();

afterEach(async () => {
	for (const instance of instances) await instance.stop();
	instances.clear();
});

async function startInstance(): Promise<ApiInstance> {
	const instance = await startApiInstance([board]);
	instances.add(instance);
	return instance;
}

function bearer(token: string): Record<string, string> {
	return { Authorization: `Bearer ${token}` };
}

function operationAt(
	document: OpenApiDocument,
	path: string,
): OpenApiOperation {
	const workspacePath = path.replace(API_INSTANCE_WORKSPACE, "{workspace}");
	const operation = document.paths[workspacePath]?.post;
	if (operation === undefined)
		throw new Error(`${workspacePath} is not documented`);
	return operation;
}

function resolvedSchema(document: OpenApiDocument, schema: unknown): z.ZodType {
	const pointingIntoDefinitions = JSON.stringify(schema).replaceAll(
		'"#/components/schemas/',
		'"#/$defs/',
	);
	return z.fromJSONSchema({
		...jsonSchema.parse(JSON.parse(pointingIntoDefinitions)),
		$defs: documentedComponents.parse(document.components).schemas,
	});
}

function documentedRequestOf(
	document: OpenApiDocument,
	path: string,
): z.ZodType {
	return resolvedSchema(
		document,
		operationAt(document, path).requestBody.content["application/json"]?.schema,
	);
}

function documentedResponseOf(
	document: OpenApiDocument,
	path: string,
	response: Response,
): z.ZodType {
	const { responses } = operationAt(document, path);
	const documented = responses[String(response.status)] ?? responses.default;
	const contentType = response.headers.get("Content-Type")?.split(";")[0] ?? "";
	return resolvedSchema(document, documented?.content[contentType]?.schema);
}

function correlationIdSchemaOf(document: OpenApiDocument): z.ZodType {
	return z.fromJSONSchema(
		documentedComponents.parse(document.components).headers.CorrelationId
			.schema,
	);
}

const CSRF_TOKEN_PARAMETER = expect.objectContaining({
	name: "X-CSRF-Token",
	in: "header",
	required: false,
	schema: { type: "string" },
});

const CORRELATION_ID_HEADERS = {
	"X-Correlation-ID": { $ref: "#/components/headers/CorrelationId" },
};

describe("the OpenAPI document of the HTTP API", () => {
	test("describes each operation as a POST behind the bearer token or the session cookie with the status codes it answers", async () => {
		const document = await describeHttpApi([board], setSystemTimer);

		const operation =
			document.paths[
				"/api/workspaces/{workspace}/operations/acme/board.renameLabel"
			]?.post;

		expect(document).toMatchObject({
			openapi: "3.1.1",
			security: [{ apiToken: [] }, { session: [] }],
			components: {
				securitySchemes: {
					apiToken: { type: "http", scheme: "bearer" },
					session: {
						type: "apiKey",
						in: "cookie",
						name: "__Host-workbench-session",
					},
				},
			},
		});
		expect(operation?.operationId).toBe("acme/board.renameLabel");
		expect(operation?.requestBody.required).toBe(true);
		expect(Object.keys(operation?.responses ?? {})).toEqual([
			"200",
			"401",
			"403",
			"404",
			"default",
		]);
	});

	test("documents the request body an operation accepts and the instance agrees", async () => {
		const api = await startInstance();
		const token = await api.issueToken("owner");
		const document = await describeHttpApi([board], setSystemTimer);
		const accepted = documentedRequestOf(document, RENAME_LABEL_PATH);

		const answers = await Promise.all(
			[{ label: "urgent" }, { label: "" }, {}].map(async (body) => ({
				documented: accepted.safeParse(body).success,
				status: (
					await api.post(RENAME_LABEL_PATH, JSON.stringify(body), bearer(token))
				).status,
			})),
		);

		expect(answers).toEqual([
			{ documented: true, status: 200 },
			{ documented: false, status: 400 },
			{ documented: false, status: 400 },
		]);
	});

	test("documents the bodies and the correlation ID the instance answers a call with", async () => {
		const api = await startInstance();
		const token = await api.issueToken("owner");
		const document = await describeHttpApi([board], setSystemTimer);

		const answers = [
			await api.post(
				RENAME_LABEL_PATH,
				JSON.stringify({ label: "urgent" }),
				bearer(token),
			),
			await api.post(
				RENAME_LABEL_PATH,
				JSON.stringify({ label: "urgent" }),
				{},
			),
			await api.post(
				RENAME_LABEL_PATH,
				JSON.stringify({ label: "" }),
				bearer(token),
			),
		];

		const issues = await Promise.all(
			answers.map(async (response) => ({
				body: documentedResponseOf(
					document,
					RENAME_LABEL_PATH,
					response,
				).safeParse(await response.json()).error?.issues,
				correlationId: correlationIdSchemaOf(document).safeParse(
					response.headers.get("X-Correlation-ID"),
				).error?.issues,
			})),
		);
		expect(answers.map((response) => response.status)).toEqual([200, 401, 400]);
		expect(issues).toEqual([
			{ body: undefined, correlationId: undefined },
			{ body: undefined, correlationId: undefined },
			{ body: undefined, correlationId: undefined },
		]);
	});

	test.each([
		[
			"a workspace",
			"acme/board.renameLabel",
			["missing_right", "operation_outside_token_scope", "invalid_csrf_token"],
			["workspace_not_found"],
		],
		[
			"an object",
			"acme/board.moveLabel",
			[
				"missing_right",
				"operation_outside_token_scope",
				"not_object_holder",
				"invalid_csrf_token",
			],
			["workspace_not_found", "object_not_found"],
		],
	])(
		"names the codes of a denied call on %s as 403 and 404",
		async (_case, operation, forbidden, notFound) => {
			const document = await describeHttpApi([board], setSystemTimer);

			expect(
				document.paths[`/api/workspaces/{workspace}/operations/${operation}`]
					?.post?.responses,
			).toMatchObject({
				"403": {
					headers: CORRELATION_ID_HEADERS,
					content: {
						"application/problem+json": {
							schema: {
								allOf: [
									{ $ref: "#/components/schemas/ProblemDetails" },
									{ properties: { code: { enum: forbidden } } },
								],
							},
						},
					},
				},
				"404": {
					headers: CORRELATION_ID_HEADERS,
					content: {
						"application/problem+json": {
							schema: {
								allOf: [
									{ $ref: "#/components/schemas/ProblemDetails" },
									{ properties: { code: { enum: notFound } } },
								],
							},
						},
					},
				},
			});
		},
	);

	test("names the errors an operation declares under the status of their kind, after the codes of a denied call", async () => {
		const document = await describeHttpApi([board], setSystemTimer);

		const responses =
			document.paths[
				"/api/workspaces/{workspace}/operations/acme/board.archiveLabel"
			]?.post?.responses;

		expect(Object.keys(responses ?? {})).toEqual([
			"200",
			"401",
			"403",
			"404",
			"409",
			"default",
		]);
		expect(responses).toMatchObject({
			"404": {
				description:
					"the call was denied: workspace_not_found, object_not_found; the operation failed: acme/board.label_set_not_found (the label names a label set that does not exist)",
				content: {
					"application/problem+json": {
						schema: {
							allOf: [
								{ $ref: "#/components/schemas/ProblemDetails" },
								{
									properties: {
										code: {
											enum: [
												"workspace_not_found",
												"object_not_found",
												"acme/board.label_set_not_found",
											],
										},
									},
								},
							],
						},
					},
				},
			},
			"409": {
				description:
					"the operation failed: acme/board.label_in_use (cards still carry the label), acme/board.label_archived (the label is archived already)",
				headers: CORRELATION_ID_HEADERS,
				content: {
					"application/problem+json": {
						schema: {
							allOf: [
								{ $ref: "#/components/schemas/ProblemDetails" },
								{
									properties: {
										code: {
											enum: [
												"acme/board.label_in_use",
												"acme/board.label_archived",
											],
										},
									},
								},
							],
						},
					},
				},
			},
		});
	});

	test("names the errors a core operation declares, such as a plugin that is still required", async () => {
		const document = await describeHttpApi([board], setSystemTimer);

		expect(
			document.paths["/api/operations/core.deactivatePlugin"]?.post?.responses,
		).toMatchObject({
			"404": {
				content: {
					"application/problem+json": {
						schema: {
							allOf: [
								{ $ref: "#/components/schemas/ProblemDetails" },
								{
									properties: { code: { enum: ["core.plugin_not_installed"] } },
								},
							],
						},
					},
				},
			},
			"409": {
				content: {
					"application/problem+json": {
						schema: {
							allOf: [
								{ $ref: "#/components/schemas/ProblemDetails" },
								{ properties: { code: { enum: ["core.plugin_required"] } } },
							],
						},
					},
				},
			},
		});
	});

	test("describes an operation on the instance as a POST without a workspace in its path", async () => {
		const document = await describeHttpApi([], setSystemTimer);

		expect(
			document.paths["/api/operations/core.createWorkspace"]?.post,
		).toMatchObject({
			operationId: "core.createWorkspace",
			parameters: [
				expect.objectContaining({ name: "Idempotency-Key" }),
				expect.objectContaining({ name: "X-CSRF-Token" }),
			],
			responses: {
				"403": {
					content: {
						"application/problem+json": {
							schema: {
								allOf: [
									{ $ref: "#/components/schemas/ProblemDetails" },
									{
										properties: {
											code: {
												enum: [
													"not_instance_admin",
													"instance_outside_token_scope",
													"operation_outside_token_scope",
													"invalid_csrf_token",
												],
											},
										},
									},
								],
							},
						},
					},
				},
			},
		});
		expect(Object.keys(document.paths)).not.toContain(
			"/api/workspaces/{workspace}/operations/core.createWorkspace",
		);
	});

	test("names not_instance_admin, but not missing_right, for an operation on a workspace that only an instance admin calls", async () => {
		const document = await describeHttpApi([], setSystemTimer);

		expect(
			document.paths[
				"/api/workspaces/{workspace}/operations/core.grantMembership"
			]?.post?.responses,
		).toMatchObject({
			"403": {
				content: {
					"application/problem+json": {
						schema: {
							allOf: [
								{ $ref: "#/components/schemas/ProblemDetails" },
								{
									properties: {
										code: {
											enum: [
												"not_instance_admin",
												"operation_outside_token_scope",
												"invalid_csrf_token",
											],
										},
									},
								},
							],
						},
					},
				},
			},
		});
	});

	test("names only the scope of the token and the CSRF token as a denied call for the list of workspaces, which every actor calls", async () => {
		const document = await describeHttpApi([], setSystemTimer);

		const responses =
			document.paths["/api/operations/core.listWorkspaces"]?.post?.responses;

		expect(Object.keys(responses ?? {})).toEqual([
			"200",
			"401",
			"403",
			"422",
			"default",
		]);
		expect(responses).toMatchObject({
			"403": {
				content: {
					"application/problem+json": {
						schema: {
							allOf: [
								{ $ref: "#/components/schemas/ProblemDetails" },
								{
									properties: {
										code: {
											enum: [
												"instance_outside_token_scope",
												"operation_outside_token_scope",
												"invalid_csrf_token",
											],
										},
									},
								},
							],
						},
					},
				},
			},
			"422": {
				content: {
					"application/problem+json": {
						schema: {
							allOf: [
								{ $ref: "#/components/schemas/ProblemDetails" },
								{
									properties: {
										code: { enum: ["core.invalid_cursor"] },
									},
								},
							],
						},
					},
				},
			},
		});
	});

	test("offers no Idempotency-Key header to core.createApiToken, whose answer holds the token", async () => {
		const document = await describeHttpApi([], setSystemTimer);

		expect(
			document.paths["/api/operations/core.createApiToken"]?.post?.parameters,
		).toEqual([CSRF_TOKEN_PARAMETER]);
	});

	test("offers a mutation, but not a query, an optional Idempotency-Key header", async () => {
		const document = await describeHttpApi([board], setSystemTimer);

		const parametersOf = (operation: string) =>
			document.paths[`/api/workspaces/{workspace}/operations/${operation}`]
				?.post?.parameters;

		expect(parametersOf("acme/board.renameLabel")).toEqual([
			{
				name: "workspace",
				in: "path",
				required: true,
				schema: { type: "string", format: "uuid" },
			},
			expect.objectContaining({
				name: "Idempotency-Key",
				in: "header",
				required: false,
				schema: { type: "string", pattern: "^[ -+\\--~]{1,255}$" },
			}),
			CSRF_TOKEN_PARAMETER,
		]);
		expect(parametersOf("acme/board.countLabels")).toEqual([
			{
				name: "workspace",
				in: "path",
				required: true,
				schema: { type: "string", format: "uuid" },
			},
			CSRF_TOKEN_PARAMETER,
		]);
	});

	test("admits any JSON for a schema that cannot describe itself as JSON Schema", async () => {
		const document = await describeHttpApi([board], setSystemTimer);

		expect(
			document.paths[
				"/api/workspaces/{workspace}/operations/acme/board.countLabels"
			]?.post?.requestBody.content["application/json"]?.schema,
		).toEqual({});
	});

	test("documents the page of the audit the instance answers, with each time as an RFC 3339 date-time", async () => {
		const api = await startInstance();
		const token = await api.issueToken("owner");
		const document = await describeHttpApi([board], setSystemTimer);
		await api.post(
			RENAME_LABEL_PATH,
			JSON.stringify({ label: "urgent" }),
			bearer(token),
		);
		const request = { limit: 10, cursor: null };

		const response = await api.post(
			AUDIT_INSTANCE_PATH,
			JSON.stringify(request),
			bearer(token),
		);

		const documentedPage = documentedResponseOf(document, AUDIT_PATH, response);
		const page = auditPage.parse(await response.json());
		const [entry] = page.entries;
		expect(response.status).toBe(200);
		expect(entry).toBeDefined();
		expect(operationAt(document, AUDIT_PATH).operationId).toBe(
			"core.listAuditEntries",
		);
		expect(
			documentedRequestOf(document, AUDIT_PATH).safeParse(request).success,
		).toBe(true);
		expect(documentedPage.safeParse(page).error?.issues).toBeUndefined();
		expect(
			documentedPage.safeParse({
				...page,
				entries: [{ ...entry, occurredAt: "26 November 2026" }],
			}).success,
		).toBe(false);
	});

	test.each([
		[{ limit: 0, cursor: null }],
		[{ limit: 101, cursor: null }],
		[{ limit: 10 }],
	])(
		"documents that the audit refuses the page request %j, as the instance does",
		async (request) => {
			const api = await startInstance();
			const token = await api.issueToken("owner");
			const document = await describeHttpApi([board], setSystemTimer);

			const response = await api.post(
				AUDIT_INSTANCE_PATH,
				JSON.stringify(request),
				bearer(token),
			);

			expect(response.status).toBe(400);
			expect(
				documentedRequestOf(document, AUDIT_PATH).safeParse(request).success,
			).toBe(false);
		},
	);

	test("describes the list of operations as a GET answering with the list or problem details", async () => {
		const document = await describeHttpApi([], setSystemTimer);

		const listing = document.paths["/api/operations"];

		expect(listing?.post).toBeUndefined();
		expect(listing?.get?.operationId).toBe("listOperations");
		expect(Object.keys(listing?.get?.responses ?? {})).toEqual([
			"200",
			"401",
			"default",
		]);
	});

	test("orders the paths of the operations by the code points of their names", async () => {
		const document = await describeHttpApi([tagging], setSystemTimer);

		const paths = Object.keys(document.paths).filter((path) =>
			path.includes("/tagging."),
		);

		expect(paths).toEqual([
			"/api/workspaces/{workspace}/operations/acme/tagging.findLabelSets",
			"/api/workspaces/{workspace}/operations/acme/tagging.findLabels",
		]);
	});

	test("describes the list of active plugins as a GET answering with their names and client parts or problem details", async () => {
		const document = await describeHttpApi([], setSystemTimer);

		const listing = document.paths["/api/plugins"];

		expect(listing?.post).toBeUndefined();
		expect(listing?.get?.operationId).toBe("listPlugins");
		expect(Object.keys(listing?.get?.responses ?? {})).toEqual([
			"200",
			"401",
			"default",
		]);
		expect(listing?.get?.responses["200"]).toMatchObject({
			content: {
				"application/json": {
					schema: {
						type: "object",
						properties: {
							plugins: {
								type: "array",
								items: {
									type: "object",
									properties: {
										name: { type: "string" },
										client: {
											type: "object",
											properties: {
												catalog: { type: "object" },
												chunk: { type: "string" },
												stylesheet: { type: "string" },
											},
											required: ["catalog", "chunk", "stylesheet"],
										},
									},
									required: ["name"],
								},
							},
						},
						required: ["plugins"],
					},
				},
			},
		});
	});

	test("describes logging in without a token, reading the session and logging out with its cookie", async () => {
		const document = await describeHttpApi([], setSystemTimer);

		const session = document.paths["/api/session"];

		expect(document.components).toMatchObject({
			securitySchemes: {
				session: {
					type: "apiKey",
					in: "cookie",
					name: "__Host-workbench-session",
				},
			},
		});
		expect(session).toMatchObject({
			post: { operationId: "logIn", security: [] },
			get: { operationId: "showSession", security: [{ session: [] }] },
			delete: {
				operationId: "logOut",
				security: [{ session: [] }],
				parameters: [
					expect.objectContaining({
						name: "X-CSRF-Token",
						in: "header",
						required: true,
					}),
				],
			},
		});
		expect(Object.keys(session?.post?.responses ?? {})).toEqual([
			"200",
			"401",
			"429",
			"503",
			"default",
		]);
		expect(session?.post?.requestBody.content["application/json"]).toEqual({
			schema: expect.objectContaining({ required: ["name", "password"] }),
		});
	});

	test("describes the redemption of an invitation as a POST without a token that answers like a login", async () => {
		const document = await describeHttpApi([], setSystemTimer);

		const redemption = document.paths["/api/session/invitation"];

		expect(redemption).toMatchObject({
			post: { operationId: "redeemInvitation", security: [] },
		});
		expect(redemption?.post?.responses).toContainAllKeys([
			"200",
			"400",
			"401",
			"409",
			"429",
			"503",
			"default",
		]);
		expect(redemption?.post?.requestBody.content["application/json"]).toEqual({
			schema: expect.objectContaining({
				required: ["token", "name", "password"],
			}),
		});
	});

	test("describes the login through the OIDC provider as two GETs without a token that answer with redirects", async () => {
		const document = await describeHttpApi([], setSystemTimer);

		const start = document.paths["/api/session/oidc"];
		const callback = document.paths["/api/session/oidc/callback"];

		expect(start).toMatchObject({
			get: { operationId: "startOidcLogin", security: [] },
		});
		expect(start?.get?.responses).toContainAllKeys([
			"303",
			"404",
			"502",
			"default",
		]);
		expect(callback).toMatchObject({
			get: {
				operationId: "completeOidcLogin",
				security: [],
			},
		});
		expect(callback).toHaveProperty("get.parameters.length", 4);
		expect(callback).toHaveProperty(
			"get.parameters",
			expect.arrayContaining([
				expect.objectContaining({ name: "state", in: "query" }),
				expect.objectContaining({ name: "code", in: "query" }),
				expect.objectContaining({ name: "error", in: "query" }),
				expect.objectContaining({
					name: "__Host-workbench-oidc-login",
					in: "cookie",
				}),
			]),
		);
		expect(callback?.get?.responses).toContainAllKeys([
			"303",
			"400",
			"404",
			"409",
			"422",
			"502",
			"default",
		]);
	});

	test("documents the answer to a call with the session cookie but without its CSRF token, as the instance gives it", async () => {
		const api = await startInstance();
		await api.createUser("alice", "correct horse battery staple");
		const loggedIn = await api.post(
			"/api/session",
			JSON.stringify({
				name: "alice",
				password: "correct horse battery staple",
			}),
			{ "Content-Type": "application/json" },
		);
		const cookie = Bun.Cookie.parse(loggedIn.headers.get("Set-Cookie") ?? "");
		const document = await describeHttpApi([board], setSystemTimer);

		const response = await api.post(
			RENAME_LABEL_PATH,
			JSON.stringify({ label: "urgent" }),
			{ Cookie: `${cookie.name}=${cookie.value}` },
		);

		const { code } = problemCode.parse(await response.json());
		expect(response.status).toBe(403);
		expect(operationAt(document, RENAME_LABEL_PATH).responses).toMatchObject({
			"403": {
				content: {
					"application/problem+json": {
						schema: {
							allOf: [
								{ $ref: "#/components/schemas/ProblemDetails" },
								{
									properties: {
										code: { enum: expect.arrayContaining([code]) },
									},
								},
							],
						},
					},
				},
			},
		});
	});

	test("in the repository matches the operations of all plugin packages", async () => {
		const { packages } = await discoverPluginPackages(PACKAGES_DIRECTORY)();
		const expected = await describeHttpApi(packages, setSystemTimer);

		const committed: unknown = await Bun.file(OPENAPI_DOCUMENT_PATH).json();

		expect(committed).toEqual(expected);
	});
});

describe("the operations of the core", () => {
	test("declare their domain errors", () => {
		const undeclared = coreOperations({
			settings: NO_SETTINGS,
			linkTypes: new Set(),
			overrides: NO_OVERRIDES,
			registrations: NO_REGISTRATIONS,
			attempted: NO_ATTEMPTED_PLUGINS,
			workbenchVersion: WORKBENCH_VERSION,
		})
			.filter((operation) => operation.declaredErrors === null)
			.map((operation) => operation.name);

		expect(undeclared).toEqual([]);
	});
});
