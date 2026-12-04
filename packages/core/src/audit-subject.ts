import type { Actor, OverrideKind } from "@workbench/sdk";
import type { RoleName } from "./role-name.ts";

export type AuditedApiTokenLimits = {
	readonly expiresAt: Date;
	readonly operations: readonly string[] | null;
	readonly workspaces: readonly string[] | null;
};

/** The override an instance admin approved or revoked. */
export type AuditedOverride = {
	readonly plugin: string;
	readonly kind: OverrideKind;
	readonly target: string;
};

export type AuditSubject = {
	readonly workspace: string | null;
	readonly member: Actor | null;
	readonly role: RoleName | null;
	readonly rights: readonly string[] | null;
	readonly apiToken: string | null;
	readonly apiTokenLimits: AuditedApiTokenLimits | null;
	/** The setting, `<plugin>.<key>`, whose value or lock the operation changed. */
	readonly setting: string | null;
	readonly override: AuditedOverride | null;
};

export const NO_AUDIT_SUBJECT: AuditSubject = {
	workspace: null,
	member: null,
	role: null,
	rights: null,
	apiToken: null,
	apiTokenLimits: null,
	setting: null,
	override: null,
};
