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
} from "./audit.ts";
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
import {
	grantMembershipOperation,
	membershipManage,
	revokeMembershipOperation,
} from "./memberships.ts";
import {
	instanceAdminWorkspaceOperationOf,
	instanceOperationOf,
	type RegisteredOperation,
	readOperations,
	withoutIdempotencyKey,
} from "./operation-registry.ts";
import { CORE_OWNER } from "./owner.ts";
import { readRights } from "./rights.ts";
import { defineRoleOperation, roleDefine } from "./roles.ts";
import {
	createServiceAccountOperation,
	deactivateServiceAccountOperation,
	listServiceAccountsOperation,
	renameServiceAccountOperation,
	serviceAccountManage,
} from "./service-accounts.ts";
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
	listWorkspacesOperation,
	workspaceCreate,
	workspaceList,
} from "./workspaces.ts";

export class InvalidCoreOperationsError extends Error {
	constructor(problems: readonly string[]) {
		super(`the operations of the core are invalid: ${problems.join("; ")}`);
		this.name = "InvalidCoreOperationsError";
	}
}

const INSTANCE_ADMIN = { by: "instance_admin" } as const;

const EVERY_ACTOR = { by: "every_actor" } as const;

function readCoreOperations(): readonly RegisteredOperation[] {
	const rights = readRights(CORE_OWNER, [
		apiTokenManage,
		auditRead,
		instanceAuditRead,
		invitationManage,
		layoutArrange,
		layoutPublish,
		membershipManage,
		roleDefine,
		serviceAccountManage,
		userManage,
		workspaceCreate,
		workspaceList,
	]);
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
		],
		rights.value,
	);
	const problems = [...rights.problems, ...grantedByRole.problems];
	if (problems.length > 0) throw new InvalidCoreOperationsError(problems);
	return [
		...grantedByRole.value,
		instanceAdminWorkspaceOperationOf(CORE_OWNER, grantMembershipOperation),
		instanceAdminWorkspaceOperationOf(CORE_OWNER, revokeMembershipOperation),
		instanceOperationOf(CORE_OWNER, createWorkspaceOperation, INSTANCE_ADMIN),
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
		instanceOperationOf(CORE_OWNER, listWorkspacesOperation, EVERY_ACTOR),
		withoutIdempotencyKey(
			instanceOperationOf(CORE_OWNER, createApiTokenOperation, EVERY_ACTOR),
		),
		instanceOperationOf(CORE_OWNER, listApiTokensOperation, EVERY_ACTOR),
		instanceOperationOf(CORE_OWNER, revokeApiTokenOperation, EVERY_ACTOR),
	];
}

export const CORE_OPERATIONS: readonly RegisteredOperation[] =
	readCoreOperations();
