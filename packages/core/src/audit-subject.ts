import type { Actor } from "@workbench/sdk";
import type { RoleName } from "./role-name.ts";

export type AuditedApiTokenLimits = {
	readonly expiresAt: Date;
	readonly operations: readonly string[] | null;
	readonly workspaces: readonly string[] | null;
};

export type AuditSubject = {
	readonly workspace: string | null;
	readonly member: Actor | null;
	readonly role: RoleName | null;
	readonly rights: readonly string[] | null;
	readonly apiToken: string | null;
	readonly apiTokenLimits: AuditedApiTokenLimits | null;
};

export const NO_AUDIT_SUBJECT: AuditSubject = {
	workspace: null,
	member: null,
	role: null,
	rights: null,
	apiToken: null,
	apiTokenLimits: null,
};
