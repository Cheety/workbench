import type { Actor, ActorId, Sql, WorkspaceId } from "@workbench/sdk";
import type { SQL } from "bun";
import type { AuditSubject } from "./audit-subject.ts";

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

export const LOGIN_SUCCESSES = ["logged_in", "user_created"] as const;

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
