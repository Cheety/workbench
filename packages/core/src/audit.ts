import {
	ACTOR_KINDS,
	type Actor,
	type ActorId,
	defineCronJob,
	defineOperation,
	defineRight,
	OVERRIDE_KINDS,
	type Sql,
	type WorkspaceId,
} from "@workbench/sdk";
import type { SQL } from "bun";
import { z } from "zod";
import { actorIdSchema } from "./actor-id.ts";
import {
	AUDITED_PLUGIN_DATA,
	type AuditedOverride,
	type AuditedPlugin,
	type AuditedPluginData,
	type AuditedSource,
	type AuditSubject,
} from "./audit-subject.ts";
import { MINUTE_MS } from "./durations.ts";
import {
	invalidCursorErrors,
	newestFirstKeyset,
	newestFirstPageRequest,
	PAST_THE_NEWEST,
	pageOf,
} from "./keyset-pages.ts";
import { defineInstanceOperation } from "./operation-registry.ts";
import { type RoleName, roleNameSchema } from "./role-name.ts";

const ACCESS_DENIAL_REASONS = [
	"workspace_not_found",
	"missing_right",
	"object_not_found",
	"not_object_holder",
	"not_instance_admin",
	"operation_outside_token_scope",
	"workspace_outside_token_scope",
	"instance_outside_token_scope",
	"deactivated_service_account",
	"deactivated_user",
] as const;

const EXECUTION_DENIAL_REASONS = [
	"instance_admin_service_account",
	"token_scope_exceeded",
	"instance_admin_user",
] as const;

export const DENIAL_REASONS = [
	...ACCESS_DENIAL_REASONS,
	...EXECUTION_DENIAL_REASONS,
] as const;

export type AccessDenialReason = (typeof ACCESS_DENIAL_REASONS)[number];

export type DenialReason = (typeof DENIAL_REASONS)[number];

export const LOGIN_FAILURES = [
	"unknown_user",
	"wrong_password",
	"throttled",
	"invalid_oidc_response",
	"user_name_taken",
	"no_user_name",
	"invalid_invitation",
	"deactivated_user",
] as const;

export type LoginFailure = (typeof LOGIN_FAILURES)[number];

const LOGIN_SUCCESSES = ["logged_in", "user_created"] as const;

export type FailedLogin = {
	readonly result: "login_failed";
	readonly user: ActorId | null;
	readonly reason: LoginFailure;
};

export type LoginOutcome =
	| {
			readonly result: (typeof LOGIN_SUCCESSES)[number];
			readonly user: ActorId;
	  }
	| FailedLogin;

export type NewLoginAuditEntry = {
	readonly id: string;
	readonly occurredAt: Date;
	readonly outcome: LoginOutcome;
};

export type AuditOutcome =
	| { readonly result: "succeeded"; readonly subject: AuditSubject }
	| {
			readonly result: "denied";
			readonly reason: DenialReason;
			readonly member: Actor | null;
	  };

export type NewAuditEntry = {
	readonly id: string;
	readonly occurredAt: Date;
	readonly actor: Actor;
	readonly apiTokenId: string | null;
	readonly operation: string;
	readonly workspace: WorkspaceId | null;
	readonly outcome: AuditOutcome;
};

const auditedActor = z.object({ kind: z.enum(ACTOR_KINDS), id: actorIdSchema });

const auditedOverride = z.object({
	plugin: z.string(),
	kind: z.enum(OVERRIDE_KINDS),
	target: z.string(),
});

const auditedPlugin = z.object({
	plugin: z.string(),
	version: z.string(),
	digest: z.string(),
});

const auditedSource = z.object({ publisher: z.string(), url: z.string() });

const auditedApiTokenLimits = z.object({
	expiresAt: z.iso.datetime(),
	operations: z.array(z.string()).nullable(),
	workspaces: z.array(z.string()).nullable(),
});

function auditEntryOn<Workspace extends z.ZodType<string | null>>(
	workspace: Workspace,
) {
	const fields = {
		id: z.string(),
		occurredAt: z.iso.datetime(),
		actor: auditedActor,
		apiTokenId: z.string().nullable(),
		operation: z.string(),
		workspace,
	};
	return z.discriminatedUnion("result", [
		z.object({
			...fields,
			result: z.literal("succeeded"),
			member: auditedActor.nullable(),
			role: roleNameSchema.nullable(),
			rights: z.array(z.string()).optional(),
			subjectApiTokenId: z.string().optional(),
			subjectApiTokenLimits: auditedApiTokenLimits.optional(),
			setting: z.string().optional(),
			override: auditedOverride.optional(),
			plugin: auditedPlugin.optional(),
			source: auditedSource.optional(),
			pluginData: z.enum(AUDITED_PLUGIN_DATA).optional(),
		}),
		z.object({
			...fields,
			result: z.literal("denied"),
			reason: z.enum(DENIAL_REASONS),
			member: auditedActor.optional(),
		}),
	]);
}

const workspaceAuditEntry = auditEntryOn(z.string());

const operationAuditEntry = auditEntryOn(z.string().nullable());

const loggedInUser = z.object({ kind: z.literal("user"), id: actorIdSchema });

function loginAuditEntryOf<
	LoggedIn extends z.ZodType<z.infer<typeof loggedInUser> | null>,
>(actor: LoggedIn) {
	return {
		id: z.string(),
		occurredAt: z.iso.datetime(),
		actor,
		apiTokenId: z.null(),
		workspace: z.null(),
	};
}

const instanceAuditEntry = z.union([
	operationAuditEntry,
	z.discriminatedUnion("result", [
		z.object({
			...loginAuditEntryOf(loggedInUser),
			result: z.enum(LOGIN_SUCCESSES),
		}),
		z.object({
			...loginAuditEntryOf(loggedInUser.nullable()),
			result: z.literal("login_failed"),
			reason: z.enum(LOGIN_FAILURES),
		}),
	]),
]);

const auditEntryRow = z.object({
	id: z.string(),
	occurred_at: z.date(),
	actor_kind: z.enum(ACTOR_KINDS).nullable(),
	actor_id: actorIdSchema.nullable(),
	api_token_id: z.string().nullable(),
	operation: z.string().nullable(),
	workspace_id: z.string().nullable(),
	result: z.enum(["succeeded", "denied", ...LOGIN_SUCCESSES, "login_failed"]),
	login_failure: z.enum(LOGIN_FAILURES).nullable(),
	reason: z.enum(DENIAL_REASONS).nullable(),
	member_kind: z.enum(ACTOR_KINDS).nullable(),
	member_id: actorIdSchema.nullable(),
	role_name: roleNameSchema.nullable(),
	rights: z.array(z.string()).nullable(),
	subject_api_token_id: z.string().nullable(),
	subject_api_token_expires_at: z.date().nullable(),
	subject_api_token_operations: z.array(z.string()).nullable(),
	subject_api_token_workspaces: z.array(z.string()).nullable(),
	setting: z.string().nullable(),
	override_plugin: z.string().nullable(),
	override_kind: z.enum(OVERRIDE_KINDS).nullable(),
	override_target: z.string().nullable(),
	subject_plugin: z.string().nullable(),
	subject_plugin_version: z.string().nullable(),
	subject_plugin_digest: z.string().nullable(),
	subject_source_publisher: z.string().nullable(),
	subject_source_url: z.string().nullable(),
	subject_plugin_data: z.enum(AUDITED_PLUGIN_DATA).nullable(),
});

type AuditEntryRow = z.infer<typeof auditEntryRow>;

class InconsistentAuditEntryError extends Error {
	constructor(id: string, problem: string) {
		super(`the audit entry ${id} ${problem}`);
		this.name = "InconsistentAuditEntryError";
	}
}

function overrideOf(row: AuditEntryRow): {
	readonly override?: AuditedOverride;
} {
	const { override_plugin: plugin, override_kind: kind } = row;
	const { override_target: target } = row;
	if (plugin === null && kind === null && target === null) return {};
	if (plugin === null || kind === null || target === null)
		throw new InconsistentAuditEntryError(row.id, "names half an override");
	return { override: { plugin, kind, target } };
}

function pluginOf(row: AuditEntryRow): { readonly plugin?: AuditedPlugin } {
	const { subject_plugin: plugin, subject_plugin_version: version } = row;
	const { subject_plugin_digest: digest } = row;
	if (plugin === null && version === null && digest === null) return {};
	if (plugin === null || version === null || digest === null)
		throw new InconsistentAuditEntryError(row.id, "names half a plugin");
	return { plugin: { plugin, version, digest } };
}

function sourceOf(row: AuditEntryRow): { readonly source?: AuditedSource } {
	const { subject_source_publisher: publisher, subject_source_url: url } = row;
	if (publisher === null && url === null) return {};
	if (publisher === null || url === null)
		throw new InconsistentAuditEntryError(row.id, "names half a source");
	return { source: { publisher, url } };
}

function memberOf(row: AuditEntryRow): Actor | null {
	if (row.member_kind === null && row.member_id === null) return null;
	if (row.member_kind === null || row.member_id === null)
		throw new InconsistentAuditEntryError(row.id, "names half a member");
	return { kind: row.member_kind, id: row.member_id };
}

type ListedOutcome =
	| {
			readonly result: "succeeded";
			readonly member: Actor | null;
			readonly role: RoleName | null;
			readonly rights?: string[];
			readonly subjectApiTokenId?: string;
			readonly subjectApiTokenLimits?: z.infer<typeof auditedApiTokenLimits>;
			readonly setting?: string;
			readonly override?: AuditedOverride;
			readonly plugin?: AuditedPlugin;
			readonly source?: AuditedSource;
			readonly pluginData?: AuditedPluginData;
	  }
	| {
			readonly result: "denied";
			readonly reason: DenialReason;
			readonly member?: Actor;
	  };

function outcomeOf(row: AuditEntryRow): ListedOutcome {
	const member = memberOf(row);
	switch (row.result) {
		case "succeeded":
			if (row.reason !== null)
				throw new InconsistentAuditEntryError(
					row.id,
					"succeeded with a reason",
				);
			return {
				result: "succeeded",
				member,
				role: row.role_name,
				...(row.rights === null ? {} : { rights: row.rights }),
				...(row.subject_api_token_id === null
					? {}
					: { subjectApiTokenId: row.subject_api_token_id }),
				...(row.subject_api_token_expires_at === null
					? {}
					: {
							subjectApiTokenLimits: {
								expiresAt: row.subject_api_token_expires_at.toISOString(),
								operations: row.subject_api_token_operations,
								workspaces: row.subject_api_token_workspaces,
							},
						}),
				...(row.setting === null ? {} : { setting: row.setting }),
				...overrideOf(row),
				...pluginOf(row),
				...sourceOf(row),
				...(row.subject_plugin_data === null
					? {}
					: { pluginData: row.subject_plugin_data }),
			};
		case "logged_in":
		case "login_failed":
		case "user_created":
			throw new InconsistentAuditEntryError(
				row.id,
				"is a login, not a call of an operation",
			);
		case "denied":
			if (row.reason === null)
				throw new InconsistentAuditEntryError(
					row.id,
					"was denied without a reason",
				);
			if (
				row.role_name !== null ||
				row.rights !== null ||
				row.subject_api_token_id !== null ||
				row.subject_api_token_expires_at !== null ||
				row.setting !== null ||
				row.override_plugin !== null ||
				row.subject_plugin !== null ||
				row.subject_source_publisher !== null ||
				row.subject_plugin_data !== null
			)
				throw new InconsistentAuditEntryError(
					row.id,
					"was denied with a subject",
				);
			return {
				result: "denied",
				reason: row.reason,
				...(member === null ? {} : { member }),
			};
	}
}

type OperationAuditEntry = z.infer<typeof operationAuditEntry>;

type InstanceAuditEntry = z.infer<typeof instanceAuditEntry>;

type LoggedInUser = z.infer<typeof loggedInUser>;

function actorOf(row: AuditEntryRow): Actor | null {
	if (row.actor_kind === null && row.actor_id === null) return null;
	if (row.actor_kind === null || row.actor_id === null)
		throw new InconsistentAuditEntryError(row.id, "names half an actor");
	return { kind: row.actor_kind, id: row.actor_id };
}

function userOf(row: AuditEntryRow): LoggedInUser | null {
	const actor = actorOf(row);
	if (actor === null) return null;
	if (actor.kind !== "user")
		throw new InconsistentAuditEntryError(
			row.id,
			"names a login of an actor that is not a user",
		);
	return { kind: actor.kind, id: actor.id };
}

function operationAuditEntryOf(row: AuditEntryRow): OperationAuditEntry {
	const actor = actorOf(row);
	if (actor === null || row.operation === null)
		throw new InconsistentAuditEntryError(
			row.id,
			"names no actor or no operation",
		);
	return {
		id: row.id,
		occurredAt: row.occurred_at.toISOString(),
		actor,
		apiTokenId: row.api_token_id,
		operation: row.operation,
		workspace: row.workspace_id,
		...outcomeOf(row),
	};
}

function instanceAuditEntryOf(row: AuditEntryRow): InstanceAuditEntry {
	const login = {
		id: row.id,
		occurredAt: row.occurred_at.toISOString(),
		apiTokenId: null,
		workspace: null,
	};
	switch (row.result) {
		case "succeeded":
		case "denied":
			return operationAuditEntryOf(row);
		case "logged_in":
		case "user_created": {
			const user = userOf(row);
			if (user === null)
				throw new InconsistentAuditEntryError(row.id, "names no user");
			return {
				...login,
				actor: user,
				result: row.result,
			};
		}
		case "login_failed":
			if (row.login_failure === null)
				throw new InconsistentAuditEntryError(
					row.id,
					"names a failed login without a reason",
				);
			return {
				...login,
				actor: userOf(row),
				result: "login_failed",
				reason: row.login_failure,
			};
	}
}

export async function recordLoginAuditEntry(
	sql: SQL,
	entry: NewLoginAuditEntry,
): Promise<void> {
	const { outcome } = entry;
	switch (outcome.result) {
		case "logged_in":
		case "user_created":
			await sql`
				INSERT INTO core.audit_entries (id, occurred_at, actor_kind, actor_id, result)
				VALUES (${entry.id}, ${entry.occurredAt}, 'user', ${outcome.user}, ${outcome.result})`;
			return;
		case "login_failed": {
			const actorKind = outcome.user === null ? null : "user";
			await sql`
				WITH folded AS (
					INSERT INTO core.login_failure_audits (user_id, login_failure, minute_started_at)
					VALUES (${outcome.user}, ${outcome.reason}, date_trunc('minute', ${entry.occurredAt}::timestamptz, 'UTC'))
					ON CONFLICT (user_id, login_failure, minute_started_at) DO NOTHING
					RETURNING 1
				)
				INSERT INTO core.audit_entries (id, occurred_at, actor_kind, actor_id, result, login_failure)
				SELECT ${entry.id}, ${entry.occurredAt}, ${actorKind}, ${outcome.user}, 'login_failed', ${outcome.reason}
				FROM folded`;
			return;
		}
	}
}

const MOST_REMOVED_PER_RUN = 10_000;

export const removeElapsedLoginFailureAudits = defineCronJob({
	name: "removeElapsedLoginFailureAudits",
	schedule: "*/5 * * * *",
	maxAttempts: 3,
	run: async (_job, ctx) => {
		const elapsedBy = new Date(ctx.now().getTime() - MINUTE_MS);
		await ctx.sql`
			DELETE FROM core.login_failure_audits audited
			USING (
				SELECT user_id, login_failure, minute_started_at
				FROM core.login_failure_audits
				WHERE minute_started_at <= ${elapsedBy}
				ORDER BY minute_started_at
				LIMIT ${MOST_REMOVED_PER_RUN}
				FOR UPDATE SKIP LOCKED
			) elapsed
			WHERE audited.user_id IS NOT DISTINCT FROM elapsed.user_id
				AND audited.login_failure = elapsed.login_failure
				AND audited.minute_started_at = elapsed.minute_started_at`;
	},
});

const NO_API_TOKEN_LIMITS = {
	expiresAt: null,
	operations: null,
	workspaces: null,
} as const;

function jsonListOf(listed: readonly string[] | null): string | null {
	return listed === null ? null : JSON.stringify(listed);
}

export async function recordAuditEntry(
	transaction: Sql,
	entry: NewAuditEntry,
): Promise<void> {
	switch (entry.outcome.result) {
		case "succeeded": {
			const {
				member,
				role,
				rights,
				apiToken,
				apiTokenLimits,
				setting,
				override,
				plugin,
				source,
				pluginData,
			} = entry.outcome.subject;
			const rightsJson = jsonListOf(rights);
			const limits = apiTokenLimits ?? NO_API_TOKEN_LIMITS;
			const memberKind = member === null ? null : member.kind;
			const memberId = member === null ? null : member.id;
			await transaction`
				INSERT INTO core.audit_entries (id, occurred_at, actor_kind, actor_id, api_token_id, operation, workspace_id, result, reason, member_kind, member_id, role_name, rights, subject_api_token_id, subject_api_token_expires_at, subject_api_token_operations, subject_api_token_workspaces, setting, override_plugin, override_kind, override_target, subject_plugin, subject_plugin_version, subject_plugin_digest, subject_source_publisher, subject_source_url, subject_plugin_data)
				VALUES (${entry.id}, ${entry.occurredAt}, ${entry.actor.kind}, ${entry.actor.id}, ${entry.apiTokenId}, ${entry.operation}, ${entry.workspace}, 'succeeded', NULL, ${memberKind}, ${memberId}, ${role}, ${rightsJson}::text::jsonb, ${apiToken}, ${limits.expiresAt}, ${jsonListOf(limits.operations)}::text::jsonb, ${jsonListOf(limits.workspaces)}::text::jsonb, ${setting}, ${override?.plugin ?? null}, ${override?.kind ?? null}, ${override?.target ?? null}, ${plugin?.plugin ?? null}, ${plugin?.version ?? null}, ${plugin?.digest ?? null}, ${source?.publisher ?? null}, ${source?.url ?? null}, ${pluginData})`;
			return;
		}
		case "denied": {
			const { reason, member } = entry.outcome;
			await transaction`
				INSERT INTO core.audit_entries (id, occurred_at, actor_kind, actor_id, api_token_id, operation, workspace_id, result, reason, member_kind, member_id)
				VALUES (${entry.id}, ${entry.occurredAt}, ${entry.actor.kind}, ${entry.actor.id}, ${entry.apiTokenId}, ${entry.operation}, ${entry.workspace}, 'denied', ${reason}, ${member?.kind ?? null}, ${member?.id ?? null})
				ON CONFLICT (workspace_id, actor_kind, actor_id, operation, reason, (date_trunc('minute', occurred_at AT TIME ZONE 'UTC')))
					WHERE result = 'denied'
					DO NOTHING`;
			return;
		}
	}
}

const auditEntries = newestFirstKeyset(
	"the audit",
	auditEntryRow,
	(row) => row.occurred_at,
);

export const auditRead = defineRight({
	name: "core.audit.read",
	defaultRoles: ["owner"],
});

export const instanceAuditRead = defineRight({
	name: "core.instance-audit.read",
	defaultRoles: [],
});

export const listAuditEntries = defineOperation({
	name: "listAuditEntries",
	kind: "query",
	target: "workspace",
	right: auditRead.name,
	input: newestFirstPageRequest,
	output: z.object({
		entries: z.array(workspaceAuditEntry),
		nextCursor: z.string().nullable(),
	}),
	errors: invalidCursorErrors,
	execute: async (request, ctx) => {
		const page = await pageOf(auditEntries, request, (after, upTo) =>
			after === null
				? ctx.sql`
					SELECT id, occurred_at, actor_kind, actor_id, api_token_id, operation, workspace_id, result, reason, login_failure, member_kind, member_id, role_name, rights, subject_api_token_id, subject_api_token_expires_at, subject_api_token_operations, subject_api_token_workspaces, setting, override_plugin, override_kind, override_target, subject_plugin, subject_plugin_version, subject_plugin_digest, subject_source_publisher, subject_source_url, subject_plugin_data
					FROM core.audit_entries
					WHERE workspace_id = ${ctx.workspace}
					ORDER BY occurred_at DESC, id DESC
					LIMIT ${upTo}`
				: ctx.sql`
					SELECT id, occurred_at, actor_kind, actor_id, api_token_id, operation, workspace_id, result, reason, login_failure, member_kind, member_id, role_name, rights, subject_api_token_id, subject_api_token_expires_at, subject_api_token_operations, subject_api_token_workspaces, setting, override_plugin, override_kind, override_target, subject_plugin, subject_plugin_version, subject_plugin_digest, subject_source_publisher, subject_source_url, subject_plugin_data
					FROM core.audit_entries
					WHERE workspace_id = ${ctx.workspace}
						AND (occurred_at, id) < (${after.at}, ${after.id})
					ORDER BY occurred_at DESC, id DESC
					LIMIT ${upTo}`,
		);
		return {
			entries: page.rows.map((row) => ({
				...operationAuditEntryOf(row),
				workspace: ctx.workspace,
			})),
			nextCursor: page.nextCursor,
		};
	},
});

export const listInstanceAuditEntries = defineInstanceOperation({
	name: "listInstanceAuditEntries",
	kind: "query",
	right: instanceAuditRead.name,
	input: newestFirstPageRequest,
	output: z.object({
		entries: z.array(instanceAuditEntry),
		nextCursor: z.string().nullable(),
	}),
	errors: invalidCursorErrors,
	execute: async (request, ctx) => {
		const page = await pageOf(auditEntries, request, (after, upTo) => {
			const { at, id } = after ?? PAST_THE_NEWEST;
			return ctx.sql`
				SELECT id, occurred_at, actor_kind, actor_id, api_token_id, operation, workspace_id, result, reason, login_failure, member_kind, member_id, role_name, rights, subject_api_token_id, subject_api_token_expires_at, subject_api_token_operations, subject_api_token_workspaces, setting, override_plugin, override_kind, override_target, subject_plugin, subject_plugin_version, subject_plugin_digest, subject_source_publisher, subject_source_url, subject_plugin_data
				FROM core.audit_entries
				WHERE (occurred_at, id) < (${at}, ${id})
				ORDER BY occurred_at DESC, id DESC
				LIMIT ${upTo}`;
		});
		return {
			entries: page.rows.map(instanceAuditEntryOf),
			nextCursor: page.nextCursor,
		};
	},
});
