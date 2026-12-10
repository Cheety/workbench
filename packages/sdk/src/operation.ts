import type { Collab } from "./collab.ts";
import type { EventDefinition } from "./event.ts";
import type { ExecOptions, ExecResult } from "./exec.ts";
import type {
	AcceptedContribution,
	ExtensionPoint,
} from "./extension-point.ts";
import type { JobDefinition } from "./job.ts";
import type { ObjectRegister } from "./object.ts";
import type { Realtime } from "./realtime.ts";
import type { SecretScope, SecretValue } from "./secret.ts";
import type { ProvidedService, ServiceContract } from "./service.ts";
import type { SettingDefinition } from "./setting.ts";

export const OPERATION_KINDS = ["query", "mutation"] as const;
export type OperationKind = (typeof OPERATION_KINDS)[number];

export const OPERATION_TARGETS = ["object", "workspace"] as const;
export type OperationTarget = (typeof OPERATION_TARGETS)[number];

export type SchemaIssue = {
	readonly message: string;
	readonly path?:
		| ReadonlyArray<PropertyKey | { readonly key: PropertyKey }>
		| undefined;
};

export type SchemaResult<Value> =
	| { readonly value: Value; readonly issues?: undefined }
	| { readonly issues: ReadonlyArray<SchemaIssue> };

export type Schema<Value> = {
	readonly "~standard": {
		readonly version: 1;
		readonly vendor: string;
		readonly validate: (
			value: unknown,
		) => SchemaResult<Value> | Promise<SchemaResult<Value>>;
	};
};

export const ACTOR_KINDS = ["user", "service_account"] as const;
export type ActorKind = (typeof ACTOR_KINDS)[number];

export type Actor = {
	readonly kind: ActorKind;
	readonly id: string;
};

export const START_ROLES = ["owner", "editor", "viewer"] as const;
export type StartRole = (typeof START_ROLES)[number];

export type RightDefinition = {
	readonly name: string;
	readonly defaultRoles: readonly StartRole[];
};

export function defineRight(definition: RightDefinition): RightDefinition {
	return definition;
}

export type AccessedObject = {
	readonly workspace: string;
	readonly holder: Actor | null;
};

export type OperationAuth = {
	requireAccess<Accessed extends AccessedObject>(
		object: Accessed | undefined,
	): Accessed;
};

export type Sql = (
	strings: TemplateStringsArray,
	...values: readonly unknown[]
) => Promise<readonly unknown[]>;

export type OperationContext = {
	readonly actor: Actor;
	readonly workspace: string;
	readonly auth: OperationAuth;
	readonly sql: Sql;
	now(): Date;
	newId(): string;
	random(): number;
	publish<Payload>(
		event: EventDefinition<Payload>,
		payload: Payload,
	): Promise<void>;
	enqueue<Payload>(
		job: JobDefinition<Payload>,
		payload: Payload,
	): Promise<void>;
	readonly realtime: Realtime;
	readonly collab: Collab;
	/**
	 * The value of a setting of the calling plugin that applies to the actor in
	 * the workspace: the user's before the workspace's before the instance's
	 * before the default, only the instance's while the instance admin locks
	 * it. Throws if the plugin does not declare the setting.
	 */
	readSetting<Value>(setting: SettingDefinition<Value>): Promise<Value>;
	readonly objects: ObjectRegister;
	services<Service>(
		contract: ServiceContract<Service>,
	): readonly ProvidedService<Service>[];
	contributionsTo<Contribution>(
		extensionPoint: ExtensionPoint<Contribution>,
	): Promise<readonly AcceptedContribution<Contribution>[]>;
	findSecret(scope: SecretScope, name: string): Promise<SecretValue | null>;
	exec(
		binary: string,
		args: readonly string[],
		options: ExecOptions,
	): Promise<ExecResult>;
};

export type OperationDefinition<Input, Output> = {
	readonly name: string;
	readonly kind: OperationKind;
	readonly target: OperationTarget;
	readonly right: string;
	readonly input: Schema<Input>;
	readonly output: Schema<Output>;
	/**
	 * The domain errors `execute` answers with, each under the code it throws
	 * as an `OperationError`. Without the field the operation says nothing
	 * about its errors. With it, the HTTP API description names each code
	 * under the status of its kind, and an `OperationError` whose code is
	 * missing here, or declared under another kind, is still answered as
	 * thrown and logged as a warning. The instance does not load a plugin
	 * whose declaration is not a record from a valid error code to a kind and
	 * a description.
	 */
	readonly errors?: OperationErrors;
	execute(input: Input, ctx: OperationContext): Promise<Output>;
};

export function defineOperation<Input, Output>(
	definition: OperationDefinition<Input, Output>,
): OperationDefinition<Input, Output> {
	return definition;
}

export type OperationInvocation = {
	readonly workspace: string;
	readonly input: unknown;
};

export type OperationInvoker = {
	invoke(operation: string, invocation: OperationInvocation): Promise<unknown>;
};

export type OperationFailureKind =
	| OperationErrorKind
	| "invalid_input"
	| "forbidden"
	| "internal";

export type InvokedOperationFailure = {
	readonly code: string;
	readonly kind: OperationFailureKind;
	readonly detail: string;
};

export class InvokedOperationFailedError extends Error {
	readonly operation: string;
	readonly code: string;
	readonly kind: OperationFailureKind;

	constructor(operation: string, failure: InvokedOperationFailure) {
		super(
			`the operation "${operation}" failed with ${failure.code}: ${failure.detail}`,
		);
		this.name = "InvokedOperationFailedError";
		this.operation = operation;
		this.code = failure.code;
		this.kind = failure.kind;
	}
}

export const OPERATION_ERROR_KINDS = [
	"not_found",
	"conflict",
	"rejected",
] as const;
export type OperationErrorKind = (typeof OPERATION_ERROR_KINDS)[number];

const ERROR_CODE = /^[a-z][a-z0-9_]*$/;

/** Whether an `OperationError` accepts the code: lowercase letters, digits and underscores, starting with a letter. */
export function isOperationErrorCode(code: string): boolean {
	return ERROR_CODE.test(code);
}

export type DeclaredOperationError = {
	readonly kind: OperationErrorKind;
	/** What went wrong, for the reader of the API description: a short English phrase. */
	readonly description: string;
};

/** The domain errors of an operation by the code it throws, without the prefix of its plugin. */
export type OperationErrors = Readonly<Record<string, DeclaredOperationError>>;

/**
 * Keeps the codes of the declaration as literal types, so that
 * `OperationProblemCode` can name them.
 */
export function defineOperationErrors<const Errors extends OperationErrors>(
	errors: Errors,
): Errors {
	return errors;
}

/**
 * The codes a caller of the operation reads in `code` of the problem details
 * for the declared errors: `<owner>.<code>`, the owner being the plugin ID or
 * `core`. A `Record` over it makes a client decide on every declared code.
 */
export type OperationProblemCode<
	Owner extends string,
	Errors extends OperationErrors,
> = `${Owner}.${keyof Errors & string}`;

export class InvalidErrorCodeError extends Error {
	constructor(code: string) {
		super(
			`error code "${code}" must consist of lowercase letters, digits and underscores and start with a letter`,
		);
		this.name = "InvalidErrorCodeError";
	}
}

export class OperationError extends Error {
	readonly kind: OperationErrorKind;
	readonly code: string;

	constructor(kind: OperationErrorKind, code: string, detail: string) {
		if (!isOperationErrorCode(code)) throw new InvalidErrorCodeError(code);
		super(detail);
		this.name = "OperationError";
		this.kind = kind;
		this.code = code;
	}

	/**
	 * The error that answers for `cause`, which the caller caught. The caller
	 * of the operation gets kind, code and detail as from the constructor and
	 * never the cause.
	 */
	static causedBy(
		kind: OperationErrorKind,
		code: string,
		detail: string,
		cause: unknown,
	): OperationError {
		const error = new OperationError(kind, code, detail);
		Object.defineProperty(error, "cause", { value: cause });
		return error;
	}
}
