import type { Actor } from "./actor.ts";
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
import type { Schema } from "./schema.ts";
import type { SecretScope, SecretValue } from "./secret.ts";
import type { ProvidedService, ServiceContract } from "./service.ts";
import type { SettingDefinition } from "./setting.ts";
import type { Sql } from "./sql.ts";
import type { WorkspaceId } from "./workspace-id.ts";

export const OPERATION_KINDS = ["query", "mutation"] as const;
export type OperationKind = (typeof OPERATION_KINDS)[number];

export const OPERATION_TARGETS = ["object", "workspace"] as const;
export type OperationTarget = (typeof OPERATION_TARGETS)[number];

export const START_ROLES = ["owner", "editor", "viewer"] as const;
export type StartRole = (typeof START_ROLES)[number];

/**
 * A right a plugin declares and requires on operations or collab documents.
 * `name` starts with `<plugin>.` followed by dot-separated segments of
 * lowercase letters, digits and hyphens starting with a letter (such as
 * `"acme/ledger.entry.edit"`). `defaultRoles` lists the start roles (each at
 * most once) that grant it; with `[]`, no start role grants it.
 */
export type RightDefinition = {
	readonly name: string;
	readonly defaultRoles: readonly StartRole[];
};

export function defineRight(definition: RightDefinition): RightDefinition {
	return definition;
}

/**
 * Ownership metadata of an object checked by `OperationAuth.requireAccess`:
 * `workspace` is its workspace, and `holder` is the sole actor allowed to
 * access it, or `null` when any member granted the operation's right may.
 */
export type AccessedObject = {
	readonly workspace: WorkspaceId;
	readonly holder: Actor | null;
};

export type OperationAuth = {
	/**
	 * The object, once the actor may access it. Throws, failing the call with
	 * `object_not_found` for `undefined` and for an object of another
	 * workspace, and with `not_object_holder` for an object held by another
	 * actor. The error is the pipeline's own and not exported: an operation
	 * lets it pass. A denial it catches still fails the call once `execute`
	 * returns.
	 */
	requireAccess<Accessed extends AccessedObject>(
		object: Accessed | undefined,
	): Accessed;
};

export type OperationContext = {
	readonly actor: Actor;
	readonly workspace: WorkspaceId;
	readonly auth: OperationAuth;
	/**
	 * Executes parameterized SQL in a `READ COMMITTED` transaction with
	 * `search_path` set to the plugin's schema: read-only on direct calls to a
	 * `"query"`, read-write on direct calls to a `"mutation"`, and in a
	 * savepoint of the calling job's or event handler's read-write transaction
	 * when invoked via `ctx.invoke`.
	 */
	readonly sql: Sql;
	now(): Date;
	/** Fresh UUID string. */
	newId(): string;
	/** Random number in `[0, 1)`. */
	random(): number;
	/**
	 * Publishes the event with the mutation: handlers see it only after the
	 * commit, never after a rollback. Throws if a query calls it, if the
	 * calling plugin does not declare the event, or if the payload does not
	 * match the event's schema. These are defects of the plugin, their errors
	 * are not exported; uncaught, the call fails with `internal_error`.
	 */
	publish<Payload>(
		event: EventDefinition<Payload>,
		payload: Payload,
	): Promise<void>;
	/**
	 * Enqueues the job with the mutation: it runs only after the commit, never
	 * after a rollback. Throws if a query calls it, if the calling plugin does
	 * not declare the job, or if the payload does not match the job's schema.
	 * These are defects of the plugin, their errors are not exported;
	 * uncaught, the call fails with `internal_error`.
	 */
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
	/**
	 * The services of all active plugins that implement `contract`, ordered by
	 * plugin ID; empty while no active plugin offers one.
	 */
	services<Service>(
		contract: ServiceContract<Service>,
	): readonly ProvidedService<Service>[];
	/**
	 * The contributions the instance accepted at its start for an extension
	 * point of the calling plugin, by contributing plugin and then in the
	 * order it declared them. Throws if the calling plugin does not declare
	 * the extension point, also for a copy of the same name; the error is not
	 * exported, and the call fails with `internal_error`.
	 */
	contributionsTo<Contribution>(
		extensionPoint: ExtensionPoint<Contribution>,
	): Promise<readonly AcceptedContribution<Contribution>[]>;
	/**
	 * The secret of the calling plugin in the scope, `null` if none is stored
	 * there. Throws `UndeclaredCapabilityError` if the plugin does not declare
	 * the capability `secrets`, and `UnopenableSecretError` if another key
	 * than the instance's encrypted the secret.
	 */
	findSecret(scope: SecretScope, name: string): Promise<SecretValue | null>;
	/**
	 * Runs the binary without a shell and resolves with its exit code and
	 * output, also for an exit code other than zero. Throws
	 * `UndeclaredCapabilityError` if the plugin does not declare the binary,
	 * `InvalidExecTimeoutError` for a timeout outside 1 to
	 * `MAX_EXEC_TIMEOUT_MS`, both before a process starts;
	 * `BinaryNotFoundError` if the binary is not on the PATH of the instance,
	 * `ExecTimedOutError` and `ExecOutputTooLargeError` after the process was
	 * killed.
	 */
	exec(
		binary: string,
		args: readonly string[],
		options: ExecOptions,
	): Promise<ExecResult>;
};

/**
 * A workspace operation exposed over the UI, HTTP API, MCP and CLI. `name` is
 * a multi-word verb-and-object camelCase identifier (such as `"closeBooks"`)
 * whose MCP tool name `<publisher>__<plugin>_<name>` has at most 64
 * characters. `right` must be declared in `PluginDefinition.rights`. When
 * `target` is `"object"`, `execute` must call `ctx.auth.requireAccess` at
 * least once, or the call fails with `internal_error`.
 */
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

/**
 * Thrown by `ctx.invoke` in a job or event handler when the invoked operation
 * is unknown, denied, or fails; what that operation wrote has already rolled
 * back with its savepoint. Left uncaught, the calling attempt's database
 * writes roll back: in a job or cron job, `kind` `"invalid_input"`,
 * `"conflict"`, `"rejected"`, or `"not_found"` with a `code` other than
 * `"workspace_not_found"` dead-letters immediately without retry (while
 * `"forbidden"`, `"internal"`, and `"workspace_not_found"` retry with backoff
 * up to `maxAttempts`), whereas in an `EventSubscription` handler every
 * uncaught `InvokedOperationFailedError` retries with backoff up to 25 attempts
 * and the 30-day delivery deadline.
 */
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

/**
 * Domain error thrown by an operation's `execute` to abort the call (rolling
 * back a mutation) and answer the caller with problem code `<owner>.<code>`
 * and `detail` under the status of `kind`. Throws `InvalidErrorCodeError` on
 * construction unless `isOperationErrorCode(code)` holds.
 */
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
