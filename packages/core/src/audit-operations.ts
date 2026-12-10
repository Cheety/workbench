import {
	ACTOR_KINDS,
	type Actor,
	defineOperation,
	defineRight,
	OVERRIDE_KINDS,
} from "@workbench/sdk";
import { z } from "zod";
import { actorIdSchema } from "./actor-id.ts";
import {
	DENIAL_REASONS,
	type DenialReason,
	LOGIN_FAILURES,
	LOGIN_SUCCESSES,
} from "./audit.ts";
import {
	AUDITED_PLUGIN_DATA,
	type AuditedOverride,
	type AuditedPlugin,
	type AuditedPluginData,
	type AuditedSource,
} from "./audit-subject.ts";
import {
	invalidCursorErrors,
	newestFirstKeyset,
	newestFirstPageRequest,
	PAST_THE_NEWEST,
	pageOf,
} from "./keyset-pages.ts";
import { defineInstanceOperation } from "./operation-registry.ts";
import { type RoleName, roleNameSchema } from "./role-name.ts";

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
