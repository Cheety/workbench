import {
	type Actor,
	type DeclaredOperationError,
	type EventDefinition,
	isOperationErrorCode,
	OPERATION_ERROR_KINDS,
	OPERATION_KINDS,
	OPERATION_TARGETS,
	type OperationContext,
	type OperationDefinition,
	type OperationErrors,
	type OperationKind,
	type OperationName,
	type OperationTarget,
	type Schema,
	type Sql,
	type StartRole,
	type WorkspaceId,
} from "@workbench/sdk";
import { isSameActor } from "./actor-id.ts";
import type { CallingToken } from "./api-tokens.ts";
import { type AuditSubject, NO_AUDIT_SUBJECT } from "./audit-subject.ts";
import type { Secret } from "./config.ts";
import { TAKES_IDEMPOTENCY_KEY } from "./idempotency-keys.ts";
import { isRecord } from "./is-record.ts";
import { type JsonSchema, jsonSchemaReaderOf } from "./json-schema.ts";
import { describeOwner, isOwnerName, type Owner, ownerName } from "./owner.ts";
import { PLUGIN_ID_SEPARATOR } from "./plugin-id.ts";
import { quote } from "./quote.ts";
import { type DeclaredRights, isRightOf } from "./rights.ts";
import { type Validator, validatorOf } from "./schema-validation.ts";
import type { SecretsKey } from "./secrets-key.ts";
import type { SourcesClient } from "./sources-client.ts";

export type RoleGrant = {
	readonly by: "role";
	readonly grantedTo: ReadonlySet<StartRole>;
};

export type InstanceAdminGrant = { readonly by: "instance_admin" };

export type EveryActorGrant = { readonly by: "every_actor" };

export type ExecutionDenial =
	| "instance_admin_service_account"
	| "instance_admin_user"
	| "operations_outside_calling_token"
	| "expiry_after_calling_token";

export type InstanceContext = {
	readonly actor: Actor;
	readonly sql: Sql;
	readonly apiToken: CallingToken | null;
	readonly grantableRights: ReadonlySet<string>;
	readonly operationNames: ReadonlySet<string>;
	isInstanceAdmin(actor: Actor): boolean;
	deny(denial: ExecutionDenial, member: Actor | null): never;
	now(): Date;
	newId(): string;
	newApiToken(): Secret;
	newInvitationToken(): Secret;
	readonly secretsKey: SecretsKey;
	publish<Payload>(
		event: EventDefinition<Payload>,
		payload: Payload,
		workspaces: readonly WorkspaceId[],
	): Promise<void>;
	requestRestart(): void;
};

export function isInstanceAdminOf(
	instanceAdmins: readonly Actor[],
): (actor: Actor) => boolean {
	return (actor) => instanceAdmins.some((admin) => isSameActor(admin, actor));
}

export type PreparationContext = {
	readonly sql: Sql;
	readonly sources: SourcesClient;
	readonly secretsKey: SecretsKey;
};

/** The domain errors an operation declares, by their code without the prefix of the owner. */
export type DeclaredErrors = ReadonlyMap<string, DeclaredOperationError>;

type DescribedOperation = {
	readonly name: OperationName;
	readonly owner: Owner;
	readonly kind: OperationKind;
	readonly right: string;
	/** `null` for an operation that says nothing about its errors. */
	readonly declaredErrors: DeclaredErrors | null;
	readonly takesIdempotencyKey: boolean;
	readonly validateInput: Validator;
	readonly validateOutput: Validator;
	describeInput(): JsonSchema;
	describeOutput(): JsonSchema;
	auditSubjectOf(input: unknown, output: unknown): AuditSubject;
};

export type WorkspaceOperation = DescribedOperation & {
	readonly scope: "workspace";
	readonly target: OperationTarget;
	readonly capabilities: readonly string[];
	readonly grant: RoleGrant | InstanceAdminGrant;
	execute(input: unknown, ctx: OperationContext): Promise<unknown>;
};

export type InstanceOperation = DescribedOperation & {
	readonly scope: "instance";
	readonly grant: InstanceAdminGrant | EveryActorGrant;
	prepare(input: unknown, ctx: PreparationContext): Promise<unknown>;
	execute(
		input: unknown,
		ctx: InstanceContext,
		prepared: unknown,
	): Promise<unknown>;
};

export type RegisteredOperation = WorkspaceOperation | InstanceOperation;

export type OperationScope = RegisteredOperation["scope"];

export type AuditedBy<Input, Output> =
	| { readonly kind: "query" }
	| {
			readonly kind: "mutation";
			auditSubject(input: Input, output: Output): AuditSubject;
	  };

export type InstanceOperationDefinition<Input, Output, Prepared = undefined> = {
	readonly name: string;
	readonly right: string;
	readonly input: Schema<Input>;
	readonly output: Schema<Output>;
	readonly errors?: OperationErrors;
	prepare?(input: Input, ctx: PreparationContext): Promise<Prepared>;
	execute(
		input: Input,
		ctx: InstanceContext,
		prepared: Prepared,
	): Promise<Output>;
} & AuditedBy<Input, Output>;

export function defineInstanceOperation<Input, Output, Prepared = undefined>(
	definition: InstanceOperationDefinition<Input, Output, Prepared>,
): InstanceOperationDefinition<Input, Output, Prepared> {
	return definition;
}

export type InstanceAdminWorkspaceOperationDefinition<Input, Output> =
	OperationDefinition<Input, Output> & AuditedBy<Input, Output>;

export function defineInstanceAdminWorkspaceOperation<Input, Output>(
	definition: InstanceAdminWorkspaceOperationDefinition<Input, Output>,
): InstanceAdminWorkspaceOperationDefinition<Input, Output> {
	return definition;
}

export class InvalidCoreOperationError extends Error {
	constructor(name: string) {
		super(
			`the core operation ${quote(name)} must be named in camelCase, name a right of its owner, declare its input and output as schemas and its errors, if any, by their code`,
		);
		this.name = "InvalidCoreOperationError";
	}
}

type CoreOperationDeclaration = {
	readonly name: string;
	readonly right: string;
	readonly input: unknown;
	readonly output: unknown;
	readonly errors?: unknown;
} & AuditedBy<unknown, unknown>;

function describedCoreOperationOf(
	owner: Owner,
	definition: CoreOperationDeclaration,
): DescribedOperation {
	const validateInput = validatorOf(definition.input);
	const validateOutput = validatorOf(definition.output);
	const declaredErrors = readDeclaredErrors(definition.errors);
	if (
		!OPERATION_NAME.test(definition.name) ||
		!isRightOf(owner, definition.right) ||
		validateInput === undefined ||
		validateOutput === undefined ||
		declaredErrors === undefined
	)
		throw new InvalidCoreOperationError(definition.name);
	return {
		name: qualifiedOperationName({
			plugin: ownerName(owner),
			name: definition.name,
		}),
		owner,
		kind: definition.kind,
		right: definition.right,
		declaredErrors,
		takesIdempotencyKey: TAKES_IDEMPOTENCY_KEY[definition.kind],
		validateInput,
		validateOutput,
		describeInput: jsonSchemaReaderOf(definition.input, "input"),
		describeOutput: jsonSchemaReaderOf(definition.output, "output"),
		auditSubjectOf: auditSubjectOf(definition),
	};
}

function auditSubjectOf(
	definition: AuditedBy<unknown, unknown>,
): DescribedOperation["auditSubjectOf"] {
	switch (definition.kind) {
		case "query":
			return () => NO_AUDIT_SUBJECT;
		case "mutation":
			return (input, output) => definition.auditSubject(input, output);
	}
}

export function instanceOperationOf(
	owner: Owner,
	definition: InstanceOperationDefinition<unknown, unknown, unknown>,
	grant: InstanceAdminGrant | EveryActorGrant,
): InstanceOperation {
	return {
		...describedCoreOperationOf(owner, definition),
		scope: "instance",
		grant,
		prepare: async (value, ctx) => definition.prepare?.(value, ctx),
		execute: (value, ctx, prepared) => definition.execute(value, ctx, prepared),
	};
}

export function instanceAdminWorkspaceOperationOf(
	owner: Owner,
	definition: InstanceAdminWorkspaceOperationDefinition<unknown, unknown>,
): WorkspaceOperation {
	return {
		...describedCoreOperationOf(owner, definition),
		scope: "workspace",
		target: definition.target,
		capabilities: [],
		grant: { by: "instance_admin" },
		execute: (value, ctx) => definition.execute(value, ctx),
	};
}

/** The operation, with an audit entry that names the subject of its output. */
export function auditedBy(
	operation: WorkspaceOperation,
	auditSubjectOf: (output: unknown) => AuditSubject,
): WorkspaceOperation {
	return {
		...operation,
		auditSubjectOf: (_input, output) => auditSubjectOf(output),
	};
}

export function withoutIdempotencyKey(
	operation: InstanceOperation,
): InstanceOperation {
	return { ...operation, takesIdempotencyKey: false };
}

export type OperationRegistry = {
	find(name: string): RegisteredOperation | undefined;
	list(): readonly RegisteredOperation[];
	grantableRights(): ReadonlySet<string>;
	startRolesGranting(right: string): ReadonlySet<StartRole>;
	operationNames(): ReadonlySet<string>;
};

export type OperationsRead = {
	readonly value: readonly WorkspaceOperation[];
	readonly problems: readonly string[];
};

export const OPERATION_NAME = /^[a-z]+(?:[A-Z][a-z0-9]*)+$/;

export const OPERATION_NAME_SEPARATOR = ".";

const MCP_TOOL_PUBLISHER_SEPARATOR = "__";

const MCP_TOOL_NAME_SEPARATOR = "_";

const MAX_MCP_TOOL_NAME_LENGTH = 64;

export function mcpToolNameOf(operationName: string): string {
	return operationName
		.replace(PLUGIN_ID_SEPARATOR, MCP_TOOL_PUBLISHER_SEPARATOR)
		.replace(OPERATION_NAME_SEPARATOR, MCP_TOOL_NAME_SEPARATOR);
}

export type QualifiedOperationName = {
	readonly plugin: string;
	readonly name: string;
};

export function qualifiedOperationName({
	plugin,
	name,
}: QualifiedOperationName): OperationName {
	return `${plugin}${OPERATION_NAME_SEPARATOR}${name}`;
}

// By code points rather than localeCompare, whose order depends on the ICU
// locale of the runtime and ignores case at first.
export function byOperationName(
	left: { readonly name: string },
	right: { readonly name: string },
): number {
	if (left.name < right.name) return -1;
	if (left.name > right.name) return 1;
	return 0;
}

export function findQualifiedOperationName(
	operation: string,
): QualifiedOperationName | undefined {
	const separator = operation.indexOf(OPERATION_NAME_SEPARATOR);
	if (separator < 0) return undefined;
	const plugin = operation.slice(0, separator);
	const name = operation.slice(separator + OPERATION_NAME_SEPARATOR.length);
	if (!isOwnerName(plugin) || !OPERATION_NAME.test(name)) return undefined;
	return { plugin, name };
}

export type OwnerDeclarations = {
	readonly rights: DeclaredRights;
	readonly capabilities: readonly string[];
};

export function readOperations(
	owner: Owner,
	declared: unknown,
	declarations: OwnerDeclarations,
): OperationsRead {
	if (declared === undefined) return { value: [], problems: [] };
	if (!Array.isArray(declared))
		return { value: [], problems: ["operations must be a list of operations"] };
	const value: WorkspaceOperation[] = [];
	const problems: string[] = [];
	const seen = new Set<string>();
	for (const [position, candidate] of declared.entries()) {
		const read = readOperation(owner, declarations, position, candidate);
		if (!read.valid) {
			problems.push(...read.problems);
			continue;
		}
		if (seen.has(read.operation.name)) {
			problems.push(
				`operation ${quote(read.operation.name)} is declared more than once`,
			);
			continue;
		}
		seen.add(read.operation.name);
		value.push(read.operation);
	}
	return { value, problems };
}

type OperationRead =
	| { readonly valid: true; readonly operation: WorkspaceOperation }
	| { readonly valid: false; readonly problems: readonly string[] };

function readOperation(
	owner: Owner,
	{ rights, capabilities }: OwnerDeclarations,
	position: number,
	candidate: unknown,
): OperationRead {
	if (!isRecord(candidate))
		return {
			valid: false,
			problems: [`operations[${position}] must be an operation`],
		};
	const { name, kind, target, right, input, output, errors, execute } =
		candidate;
	if (typeof name !== "string" || !OPERATION_NAME.test(name))
		return {
			valid: false,
			problems: [
				`operations[${position}].name must be a verb and an object in camelCase, such as "renameWorkspace"`,
			],
		};
	const prefix = ownerName(owner);
	const fullName = qualifiedOperationName({ plugin: prefix, name });
	const operation = `operation ${quote(fullName)}`;
	const problems: string[] = [];
	const toolName = mcpToolNameOf(fullName);
	if (toolName.length > MAX_MCP_TOOL_NAME_LENGTH)
		problems.push(
			`${operation} must have a shorter name: its MCP tool name ${quote(toolName)} has more than ${MAX_MCP_TOOL_NAME_LENGTH} characters`,
		);
	const accepted = <Value>(
		value: Value | undefined,
		problem: string,
	): Value | undefined => {
		if (value === undefined) problems.push(problem);
		return value;
	};
	const validKind = accepted(
		isOneOf(kind, OPERATION_KINDS) ? kind : undefined,
		`${operation} must be of kind ${alternatives(OPERATION_KINDS)}`,
	);
	const validTarget = accepted(
		isOneOf(target, OPERATION_TARGETS) ? target : undefined,
		`${operation} must target ${alternatives(OPERATION_TARGETS)}`,
	);
	const validRight = accepted(
		isRightOf(owner, right) ? right : undefined,
		`${operation} must name exactly one right of ${describeOwner(owner)}, such as ${quote(`${prefix}.workspace.edit`)}`,
	);
	const grantedTo =
		validRight === undefined ? undefined : rights.get(validRight);
	if (validRight !== undefined && grantedTo === undefined)
		problems.push(
			`${operation} must name a right that ${describeOwner(owner)} declares in rights, not ${quote(validRight)}`,
		);
	const validateInput = accepted(
		validatorOf(input),
		`${operation} must declare its input as a schema`,
	);
	const validateOutput = accepted(
		validatorOf(output),
		`${operation} must declare its output as a schema`,
	);
	const declaredErrors = accepted(
		readDeclaredErrors(errors),
		`${operation} must declare its errors as a record from an error code of lowercase letters, digits and underscores that starts with a letter to its kind (${alternatives(OPERATION_ERROR_KINDS)}) and a description`,
	);
	const validExecute = accepted(
		typeof execute === "function" ? execute : undefined,
		`${operation} must have an execute function`,
	);
	if (
		validKind === undefined ||
		validTarget === undefined ||
		validRight === undefined ||
		grantedTo === undefined ||
		validateInput === undefined ||
		validateOutput === undefined ||
		declaredErrors === undefined ||
		validExecute === undefined ||
		problems.length > 0
	)
		return { valid: false, problems };
	return {
		valid: true,
		operation: {
			name: fullName,
			owner,
			kind: validKind,
			scope: "workspace",
			target: validTarget,
			capabilities,
			right: validRight,
			declaredErrors,
			takesIdempotencyKey: TAKES_IDEMPOTENCY_KEY[validKind],
			grant: { by: "role", grantedTo },
			validateInput,
			validateOutput,
			describeInput: jsonSchemaReaderOf(input, "input"),
			describeOutput: jsonSchemaReaderOf(output, "output"),
			auditSubjectOf: () => NO_AUDIT_SUBJECT,
			execute: async (value, ctx) => {
				const result: unknown = await validExecute.call(candidate, value, ctx);
				return result;
			},
		},
	};
}

/** The declared errors, `null` without a declaration and `undefined` for an invalid one. */
function readDeclaredErrors(
	declared: unknown,
): DeclaredErrors | null | undefined {
	if (declared === undefined) return null;
	if (!isRecord(declared)) return undefined;
	const errors = new Map<string, DeclaredOperationError>();
	for (const [code, error] of Object.entries(declared)) {
		if (!isOperationErrorCode(code) || !isRecord(error)) return undefined;
		const { kind, description } = error;
		if (
			!isOneOf(kind, OPERATION_ERROR_KINDS) ||
			typeof description !== "string" ||
			description.trim() === ""
		)
			return undefined;
		errors.set(code, { kind, description });
	}
	return errors;
}

/** The code a caller reads for a domain error of an operation of the owner. */
export function problemCodeOf(owner: Owner, errorCode: string): string {
	return `${ownerName(owner)}.${errorCode}`;
}

function alternatives(members: readonly string[]): string {
	return members.map(quote).join(" or ");
}

function isOneOf<Member extends string>(
	value: unknown,
	members: readonly Member[],
): value is Member {
	return members.some((member) => member === value);
}

export function registerOperations(
	operations: readonly RegisteredOperation[],
): OperationRegistry {
	const byName = new Map<string, RegisteredOperation>(
		operations.map((operation) => [operation.name, operation]),
	);
	const grantableRights = grantableRightsOf([...byName.values()]);
	const startRoles = startRolesByRight([...byName.values()]);
	const operationNames: ReadonlySet<string> = new Set(byName.keys());
	return {
		find: (name) => byName.get(name),
		list: () => [...byName.values()],
		grantableRights: () => grantableRights,
		startRolesGranting: (right) => startRoles.get(right) ?? new Set(),
		operationNames: () => operationNames,
	};
}

function startRolesByRight(
	operations: readonly RegisteredOperation[],
): ReadonlyMap<string, ReadonlySet<StartRole>> {
	return new Map(
		operations.flatMap((operation) =>
			operation.scope === "workspace" && operation.grant.by === "role"
				? [[operation.right, operation.grant.grantedTo] as const]
				: [],
		),
	);
}

function grantableRightsOf(
	operations: readonly RegisteredOperation[],
): ReadonlySet<string> {
	return new Set(
		operations.flatMap((operation) =>
			operation.scope === "workspace" && operation.grant.by === "role"
				? [operation.right]
				: [],
		),
	);
}
