import type { ActorId } from "@workbench/sdk";
import type { SQL } from "bun";
import { z } from "zod";
import { actorIdSchema } from "./actor-id.ts";
import { type StoredUser, userNameSchema } from "./users.ts";

const MAX_SUBJECT_LENGTH = 255;

export const oidcSubjectSchema = z.string().min(1).max(MAX_SUBJECT_LENGTH);

export type OidcIdentity = {
	readonly issuer: string;
	readonly subject: string;
};

export type OidcProfile = {
	readonly preferredUsername: string | null;
	readonly email: string | null;
};

export type NewOidcUser = {
	readonly identity: OidcIdentity;
	readonly name: string;
	readonly id: ActorId;
	readonly createdAt: Date;
};

export type OidcUser = Pick<StoredUser, "id" | "name">;

export type LinkedOidcUser = Pick<StoredUser, "id" | "name" | "isDeactivated">;

export type OidcUserCreation =
	| { readonly outcome: "created" | "linked_already"; readonly user: OidcUser }
	| { readonly outcome: "user_name_taken" };

export type NewOidcIdentityLink = {
	readonly identity: OidcIdentity;
	readonly user: ActorId;
	readonly createdAt: Date;
};

export type OidcIdentityLinkFailure =
	| "unknown_user"
	| "identity_linked_already"
	| "user_linked_already";

export type OidcIdentityLinkResult =
	| { readonly linked: true }
	| { readonly linked: false; readonly reason: OidcIdentityLinkFailure };

const linkedUser = z
	.object({
		id: actorIdSchema,
		name: z.string(),
		deactivated_at: z.date().nullable(),
	})
	.transform(
		({ id, name, deactivated_at }): LinkedOidcUser => ({
			id,
			name,
			isDeactivated: deactivated_at !== null,
		}),
	);

const createdUser = z.object({
	id: actorIdSchema,
	name: z.string(),
	linked: z.boolean(),
});

const conflictingLink = z.object({ subject: z.string(), user_id: z.string() });

export async function linkOidcIdentity(
	sql: SQL,
	link: NewOidcIdentityLink,
): Promise<OidcIdentityLinkResult> {
	const { identity, user, createdAt } = link;
	const [inserted] = await sql`
		INSERT INTO core.oidc_identities (issuer, subject, user_id, created_at)
		SELECT ${identity.issuer}, ${identity.subject}, users.id, ${createdAt}
		FROM core.users users WHERE users.id = ${user}
		ON CONFLICT DO NOTHING
		RETURNING 1`;
	if (inserted !== undefined) return { linked: true };
	const [existing] = await sql`
		SELECT subject, user_id FROM core.oidc_identities
		WHERE issuer = ${identity.issuer}
			AND (subject = ${identity.subject} OR user_id = ${user})
		ORDER BY subject = ${identity.subject} DESC
		LIMIT 1`;
	if (existing === undefined) return { linked: false, reason: "unknown_user" };
	const conflict = conflictingLink.parse(existing);
	if (conflict.subject === identity.subject && conflict.user_id === user)
		return { linked: true };
	return {
		linked: false,
		reason:
			conflict.subject === identity.subject
				? "identity_linked_already"
				: "user_linked_already",
	};
}

export function findUserNameOfOidcIdentity(
	identity: OidcIdentity,
	profile: OidcProfile,
): string | undefined {
	for (const claim of [
		profile.preferredUsername,
		profile.email,
		identity.subject,
	]) {
		const name = userNameSchema.safeParse(claim);
		if (name.success) return name.data;
	}
	return undefined;
}

export async function createUserForOidcIdentity(
	transaction: SQL,
	user: NewOidcUser,
): Promise<OidcUserCreation> {
	const { identity, name, id, createdAt } = user;
	const [row] = await transaction`
		WITH created AS (
			INSERT INTO core.users (id, name, password_hash, created_at)
			VALUES (${id}, ${name}, NULL, ${createdAt})
			ON CONFLICT (name) DO NOTHING
			RETURNING id, name
		), linked AS (
			INSERT INTO core.oidc_identities (issuer, subject, user_id, created_at)
			SELECT ${identity.issuer}, ${identity.subject}, created.id, ${createdAt}
			FROM created
			ON CONFLICT (issuer, subject) DO NOTHING
			RETURNING user_id
		)
		SELECT created.id, created.name, linked.user_id IS NOT NULL AS linked
		FROM created LEFT JOIN linked ON true`;
	if (row !== undefined) {
		const created = createdUser.parse(row);
		if (created.linked)
			return {
				outcome: "created",
				user: { id: created.id, name: created.name },
			};
		await transaction`DELETE FROM core.users WHERE id = ${created.id}`;
	}
	const linked = await findUserByOidcIdentity(transaction, identity);
	return linked === undefined
		? { outcome: "user_name_taken" }
		: { outcome: "linked_already", user: linked };
}

export async function findUserByOidcIdentity(
	sql: SQL,
	identity: OidcIdentity,
): Promise<LinkedOidcUser | undefined> {
	const [row] = await sql`
		SELECT users.id, users.name, users.deactivated_at
		FROM core.oidc_identities identities
		JOIN core.users users ON users.id = identities.user_id
		WHERE identities.issuer = ${identity.issuer}
			AND identities.subject = ${identity.subject}`;
	return row === undefined ? undefined : linkedUser.parse(row);
}
