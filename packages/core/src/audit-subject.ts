import type { ActorKind, OverrideKind, WorkspaceId } from "@workbench/sdk";
import type { RoleName } from "./role-name.ts";

export type AuditedApiTokenLimits = {
	readonly expiresAt: Date;
	readonly operations: readonly string[] | null;
	readonly workspaces: readonly string[] | null;
};

export type AuditedOverride = {
	readonly plugin: string;
	readonly kind: OverrideKind;
	readonly target: string;
};

export type AuditedPlugin = {
	readonly plugin: string;
	readonly version: string;
	readonly digest: string;
};

export type AuditedSource = {
	readonly publisher: string;
	readonly url: string;
};

export const AUDITED_PLUGIN_DATA = ["kept", "deleted"] as const;

export type AuditedPluginData = (typeof AUDITED_PLUGIN_DATA)[number];

/**
 * An actor as the audit records it. Its ID is a string, not an `ActorId`: the
 * audit keeps the ID a caller or a job row named, whether or not an actor has
 * it.
 */
export type AuditedActor = {
	readonly kind: ActorKind;
	readonly id: string;
};

export type AuditSubject = {
	readonly workspace: WorkspaceId | null;
	readonly member: AuditedActor | null;
	readonly role: RoleName | null;
	readonly rights: readonly string[] | null;
	readonly apiToken: string | null;
	readonly apiTokenLimits: AuditedApiTokenLimits | null;
	/** The setting, `<plugin>.<key>`, whose value or lock the operation changed. */
	readonly setting: string | null;
	readonly override: AuditedOverride | null;
	readonly plugin: AuditedPlugin | null;
	readonly source: AuditedSource | null;
	readonly pluginData: AuditedPluginData | null;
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
	plugin: null,
	source: null,
	pluginData: null,
};
