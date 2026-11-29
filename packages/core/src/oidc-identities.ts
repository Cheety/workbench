import type { SQL } from "bun";
import { z } from "zod";
import type { StoredUser } from "./users.ts";

const MAX_SUBJECT_LENGTH = 255;

export const oidcSubjectSchema = z.string().min(1).max(MAX_SUBJECT_LENGTH);

export type OidcIdentity = {
	readonly issuer: string;
	readonly subject: string;
};

export type NewOidcIdentityLink = {
	readonly identity: OidcIdentity;
	readonly user: string;
	readonly createdAt: Date;
};

export type OidcIdentityLinkFailure =
	| "unknown_user"
	| "identity_linked_already"
	| "user_linked_already";

export type OidcIdentityLinkResult =
	| { readonly linked: true }
	| { readonly linked: false; readonly reason: OidcIdentityLinkFailure };

const linkedUser = z.object({ id: z.string(), name: z.string() });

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

export async function findUserByOidcIdentity(
	sql: SQL,
	identity: OidcIdentity,
): Promise<Pick<StoredUser, "id" | "name"> | undefined> {
	const [row] = await sql`
		SELECT users.id, users.name
		FROM core.oidc_identities identities
		JOIN core.users users ON users.id = identities.user_id
		WHERE identities.issuer = ${identity.issuer}
			AND identities.subject = ${identity.subject}`;
	return row === undefined ? undefined : linkedUser.parse(row);
}
