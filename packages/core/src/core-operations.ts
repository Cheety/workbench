import {
	apiTokenManage,
	createApiTokenOperation,
	createServiceAccountApiTokenOperation,
	listApiTokensOperation,
	listServiceAccountApiTokensOperation,
	revokeApiTokenOperation,
	revokeServiceAccountApiTokenOperation,
} from "./api-token-operations.ts";
import {
	auditRead,
	instanceAuditRead,
	listAuditEntries,
	listInstanceAuditEntries,
} from "./audit-operations.ts";
import {
	createInvitationOperation,
	invitationManage,
	listInvitationsOperation,
	revokeInvitationOperation,
} from "./invitations.ts";
import {
	findLayoutOperation,
	layoutArrange,
	saveLayoutOperation,
} from "./layouts.ts";
import { linkEdit, linkOperationsOf, linkRead } from "./links.ts";
import {
	grantMembershipOperation,
	membershipManage,
	revokeMembershipOperation,
} from "./memberships.ts";
import { objectSearch, searchObjectsOperation } from "./object-register.ts";
import {
	auditedBy,
	instanceAdminWorkspaceOperationOf,
	instanceOperationOf,
	type RegisteredOperation,
	readOperations,
	withoutIdempotencyKey,
} from "./operation-registry.ts";
import {
	type DeclaredOverrides,
	overrideAdminister,
	overrideOperationsOf,
	overrideRead,
} from "./overrides.ts";
import { CORE_OWNER } from "./owner.ts";
import {
	type AttemptedPlugins,
	instanceRestart,
	pluginAdministrationOperationsOf,
	pluginManage,
	restartInstanceOperation,
} from "./plugin-administration.ts";
import { downgradePluginOperationOf } from "./plugin-downgrades.ts";
import { installPluginOperationOf } from "./plugin-installation.ts";
import {
	type ActiveRegistrations,
	listPluginRegistrationsOf,
	registrationRead,
} from "./plugin-registrations.ts";
import { pluginSourceOperations } from "./plugin-sources.ts";
import { pluginUninstallationOperationsOf } from "./plugin-uninstallation.ts";
import {
	checkForUpdatesOperation,
	updatePluginOperationOf,
} from "./plugin-updates.ts";
import { readRights } from "./rights.ts";
import { defineRoleOperation, roleDefine } from "./roles.ts";
import {
	listPersonalSecretsOperation,
	personalSecretManage,
	removePersonalSecretOperation,
	setPersonalSecretOperation,
} from "./secrets.ts";
import {
	createServiceAccountOperation,
	deactivateServiceAccountOperation,
	listServiceAccountsOperation,
	renameServiceAccountOperation,
	serviceAccountManage,
} from "./service-accounts.ts";
import {
	settingAdminister,
	settingAuditSubject,
	settingChoose,
	settingConfigure,
	settingOperationsOf,
	settingRead,
} from "./setting-operations.ts";
import type { DeclaredSettings } from "./settings.ts";
import {
	clearShortcutOperation,
	listShortcutsOperation,
	setShortcutOperation,
	shortcutChoose,
} from "./shortcuts.ts";
import {
	deactivateUserOperation,
	deleteUserOperation,
	listUsersOperation,
	userManage,
} from "./users.ts";
import {
	adoptWorkspaceLayoutOperation,
	getWorkspaceLayoutOperation,
	layoutPublish,
	listWorkspaceLayoutsOperation,
	publishLayoutOperation,
} from "./workspace-layouts.ts";
import {
	createWorkspaceOperation,
	deleteWorkspaceOperation,
	listWorkspacesOperation,
	restoreWorkspaceOperation,
	workspaceCreate,
	workspaceDelete,
	workspaceList,
	workspaceRestore,
} from "./workspaces.ts";

class InvalidCoreOperationsError extends Error {
	constructor(problems: readonly string[]) {
		super(`the operations of the core are invalid: ${problems.join("; ")}`);
		this.name = "InvalidCoreOperationsError";
	}
}

const INSTANCE_ADMIN = { by: "instance_admin" } as const;

const EVERY_ACTOR = { by: "every_actor" } as const;

export type CoreOperationsInput = {
	readonly settings: DeclaredSettings;
	readonly linkTypes: ReadonlySet<string>;
	readonly overrides: DeclaredOverrides;
	readonly registrations: ActiveRegistrations;
	readonly attempted: AttemptedPlugins;
	readonly workbenchVersion: string;
};

/**
 * The operations of the core, with those on the settings, link types and
 * overrides of the active plugins. Throws InvalidCoreOperationsError if a declaration of
 * the core itself is invalid.
 */
export function coreOperations({
	settings,
	linkTypes,
	overrides,
	registrations,
	attempted,
	workbenchVersion,
}: CoreOperationsInput): readonly RegisteredOperation[] {
	const plugin = pluginAdministrationOperationsOf(attempted, workbenchVersion);
	const uninstallation = pluginUninstallationOperationsOf(attempted);
	const setting = settingOperationsOf(settings);
	const link = linkOperationsOf(linkTypes);
	const override = overrideOperationsOf(overrides);
	const rights = readRights(CORE_OWNER, [
		apiTokenManage,
		auditRead,
		instanceAuditRead,
		instanceRestart,
		invitationManage,
		layoutArrange,
		layoutPublish,
		linkEdit,
		linkRead,
		membershipManage,
		objectSearch,
		overrideAdminister,
		overrideRead,
		registrationRead,
		roleDefine,
		personalSecretManage,
		pluginManage,
		serviceAccountManage,
		settingAdminister,
		settingChoose,
		settingConfigure,
		settingRead,
		shortcutChoose,
		userManage,
		workspaceCreate,
		workspaceDelete,
		workspaceList,
		workspaceRestore,
	]);
	const declarations = { rights: rights.value, capabilities: [] };
	const grantedByRole = readOperations(
		CORE_OWNER,
		[
			listAuditEntries,
			findLayoutOperation,
			saveLayoutOperation,
			publishLayoutOperation,
			listWorkspaceLayoutsOperation,
			getWorkspaceLayoutOperation,
			adoptWorkspaceLayoutOperation,
			setting.listSettings,
			searchObjectsOperation,
			link.linkObjects,
			link.listLinks,
			link.listBacklinks,
		],
		declarations,
	);
	const settingChanges = readOperations(
		CORE_OWNER,
		[setting.setWorkspaceSetting, setting.clearWorkspaceSetting],
		declarations,
	);
	const problems = [
		...rights.problems,
		...grantedByRole.problems,
		...settingChanges.problems,
	];
	if (problems.length > 0) throw new InvalidCoreOperationsError(problems);
	return [
		...grantedByRole.value,
		...settingChanges.value.map((operation) =>
			auditedBy(operation, settingAuditSubject),
		),
		instanceAdminWorkspaceOperationOf(CORE_OWNER, grantMembershipOperation),
		instanceAdminWorkspaceOperationOf(CORE_OWNER, revokeMembershipOperation),
		instanceOperationOf(CORE_OWNER, createWorkspaceOperation, INSTANCE_ADMIN),
		instanceOperationOf(CORE_OWNER, deleteWorkspaceOperation, INSTANCE_ADMIN),
		instanceOperationOf(CORE_OWNER, restoreWorkspaceOperation, INSTANCE_ADMIN),
		instanceOperationOf(CORE_OWNER, defineRoleOperation, INSTANCE_ADMIN),
		instanceOperationOf(CORE_OWNER, listInstanceAuditEntries, INSTANCE_ADMIN),
		withoutIdempotencyKey(
			instanceOperationOf(
				CORE_OWNER,
				createInvitationOperation,
				INSTANCE_ADMIN,
			),
		),
		instanceOperationOf(CORE_OWNER, revokeInvitationOperation, INSTANCE_ADMIN),
		instanceOperationOf(CORE_OWNER, listInvitationsOperation, INSTANCE_ADMIN),
		instanceOperationOf(
			CORE_OWNER,
			createServiceAccountOperation,
			INSTANCE_ADMIN,
		),
		instanceOperationOf(
			CORE_OWNER,
			renameServiceAccountOperation,
			INSTANCE_ADMIN,
		),
		instanceOperationOf(
			CORE_OWNER,
			deactivateServiceAccountOperation,
			INSTANCE_ADMIN,
		),
		withoutIdempotencyKey(
			instanceOperationOf(
				CORE_OWNER,
				createServiceAccountApiTokenOperation,
				INSTANCE_ADMIN,
			),
		),
		instanceOperationOf(
			CORE_OWNER,
			listServiceAccountApiTokensOperation,
			INSTANCE_ADMIN,
		),
		instanceOperationOf(
			CORE_OWNER,
			revokeServiceAccountApiTokenOperation,
			INSTANCE_ADMIN,
		),
		instanceOperationOf(
			CORE_OWNER,
			listServiceAccountsOperation,
			INSTANCE_ADMIN,
		),
		instanceOperationOf(CORE_OWNER, deactivateUserOperation, INSTANCE_ADMIN),
		instanceOperationOf(CORE_OWNER, deleteUserOperation, INSTANCE_ADMIN),
		instanceOperationOf(CORE_OWNER, listUsersOperation, INSTANCE_ADMIN),
		instanceOperationOf(
			CORE_OWNER,
			setting.listInstanceSettings,
			INSTANCE_ADMIN,
		),
		instanceOperationOf(CORE_OWNER, setting.setInstanceSetting, INSTANCE_ADMIN),
		instanceOperationOf(
			CORE_OWNER,
			setting.clearInstanceSetting,
			INSTANCE_ADMIN,
		),
		instanceOperationOf(CORE_OWNER, setting.lockSetting, INSTANCE_ADMIN),
		instanceOperationOf(CORE_OWNER, setting.unlockSetting, INSTANCE_ADMIN),
		instanceOperationOf(CORE_OWNER, override.approveOverride, INSTANCE_ADMIN),
		instanceOperationOf(CORE_OWNER, override.revokeOverride, INSTANCE_ADMIN),
		instanceOperationOf(CORE_OWNER, override.listOverrides, EVERY_ACTOR),
		instanceOperationOf(
			CORE_OWNER,
			plugin.listInstalledPlugins,
			INSTANCE_ADMIN,
		),
		instanceOperationOf(CORE_OWNER, plugin.activatePlugin, INSTANCE_ADMIN),
		instanceOperationOf(CORE_OWNER, plugin.deactivatePlugin, INSTANCE_ADMIN),
		instanceOperationOf(CORE_OWNER, plugin.getRestartStatus, INSTANCE_ADMIN),
		instanceOperationOf(CORE_OWNER, restartInstanceOperation, INSTANCE_ADMIN),
		instanceOperationOf(
			CORE_OWNER,
			pluginSourceOperations.listSources,
			INSTANCE_ADMIN,
		),
		instanceOperationOf(
			CORE_OWNER,
			pluginSourceOperations.addSource,
			INSTANCE_ADMIN,
		),
		withoutIdempotencyKey(
			instanceOperationOf(
				CORE_OWNER,
				pluginSourceOperations.addPrivateSource,
				INSTANCE_ADMIN,
			),
		),
		instanceOperationOf(
			CORE_OWNER,
			pluginSourceOperations.changeSourceUrl,
			INSTANCE_ADMIN,
		),
		withoutIdempotencyKey(
			instanceOperationOf(
				CORE_OWNER,
				pluginSourceOperations.changeSourceToken,
				INSTANCE_ADMIN,
			),
		),
		instanceOperationOf(
			CORE_OWNER,
			pluginSourceOperations.removeSource,
			INSTANCE_ADMIN,
		),
		instanceOperationOf(
			CORE_OWNER,
			installPluginOperationOf(workbenchVersion),
			INSTANCE_ADMIN,
		),
		instanceOperationOf(CORE_OWNER, checkForUpdatesOperation, INSTANCE_ADMIN),
		instanceOperationOf(
			CORE_OWNER,
			updatePluginOperationOf(attempted, workbenchVersion),
			INSTANCE_ADMIN,
		),
		instanceOperationOf(
			CORE_OWNER,
			downgradePluginOperationOf(attempted, workbenchVersion),
			INSTANCE_ADMIN,
		),
		instanceOperationOf(
			CORE_OWNER,
			uninstallation.previewPluginUninstallation,
			INSTANCE_ADMIN,
		),
		instanceOperationOf(
			CORE_OWNER,
			uninstallation.uninstallPlugin,
			INSTANCE_ADMIN,
		),
		instanceOperationOf(
			CORE_OWNER,
			listPluginRegistrationsOf(registrations),
			EVERY_ACTOR,
		),
		instanceOperationOf(CORE_OWNER, setting.listPersonalSettings, EVERY_ACTOR),
		instanceOperationOf(CORE_OWNER, setting.setUserSetting, EVERY_ACTOR),
		instanceOperationOf(CORE_OWNER, setting.clearUserSetting, EVERY_ACTOR),
		instanceOperationOf(CORE_OWNER, listShortcutsOperation, EVERY_ACTOR),
		instanceOperationOf(CORE_OWNER, setShortcutOperation, EVERY_ACTOR),
		instanceOperationOf(CORE_OWNER, clearShortcutOperation, EVERY_ACTOR),
		instanceOperationOf(CORE_OWNER, listPersonalSecretsOperation, EVERY_ACTOR),
		withoutIdempotencyKey(
			instanceOperationOf(CORE_OWNER, setPersonalSecretOperation, EVERY_ACTOR),
		),
		instanceOperationOf(CORE_OWNER, removePersonalSecretOperation, EVERY_ACTOR),
		instanceOperationOf(CORE_OWNER, listWorkspacesOperation, EVERY_ACTOR),
		withoutIdempotencyKey(
			instanceOperationOf(CORE_OWNER, createApiTokenOperation, EVERY_ACTOR),
		),
		instanceOperationOf(CORE_OWNER, listApiTokensOperation, EVERY_ACTOR),
		instanceOperationOf(CORE_OWNER, revokeApiTokenOperation, EVERY_ACTOR),
	];
}
