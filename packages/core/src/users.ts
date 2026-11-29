import type { Sql } from "@workbench/sdk";
import type { SQL } from "bun";
import { z } from "zod";
import type { Secret } from "./config.ts";

const MAX_USER_NAME_LENGTH = 200;

const NUL = "\u0000";

export const userNameSchema = z
	.string()
	.trim()
	.min(1)
	.max(MAX_USER_NAME_LENGTH)
	.refine((name) => !name.includes(NUL), {
		message: "must not contain a NUL character",
	});

const PASSWORD_LENGTH = { min: 15, max: 256 } as const;

const passwordText = z.string().max(PASSWORD_LENGTH.max);

export const loginPasswordSchema = passwordText.min(1);

export const newPasswordSchema = passwordText.min(PASSWORD_LENGTH.min);

export const PASSWORD_RULE = `the password must have ${PASSWORD_LENGTH.min} to ${PASSWORD_LENGTH.max} characters`;

const PASSWORD_ALGORITHM = "argon2id";

export class InvalidPasswordError extends Error {
	constructor() {
		super(PASSWORD_RULE);
		this.name = "InvalidPasswordError";
	}
}

export class UserNameTakenError extends Error {
	constructor() {
		super("another user has the name already");
		this.name = "UserNameTakenError";
	}
}

export type NewUser = {
	readonly name: string;
	readonly password: Secret;
};

export type UserSources = {
	readonly now: () => Date;
	readonly newId: () => string;
};

export function checkPassword(password: Secret): void {
	if (!newPasswordSchema.safeParse(password.reveal()).success)
		throw new InvalidPasswordError();
}

export function hashPassword(password: string): Promise<string> {
	return Bun.password.hash(password, { algorithm: PASSWORD_ALGORITHM });
}

export type NewHashedUser = {
	readonly id: string;
	readonly name: string;
	readonly passwordHash: string;
	readonly createdAt: Date;
};

export type HashedUserCreation = "created" | "user_name_taken";

export async function insertHashedUser(
	sql: SQL,
	user: NewHashedUser,
): Promise<HashedUserCreation> {
	const created = await sql`
		INSERT INTO core.users (id, name, password_hash, created_at)
		VALUES (${user.id}, ${user.name}, ${user.passwordHash}, ${user.createdAt})
		ON CONFLICT (name) DO NOTHING
		RETURNING id`;
	return created.length === 0 ? "user_name_taken" : "created";
}

export async function createUser(
	sql: SQL,
	user: NewUser,
	sources: UserSources,
): Promise<string> {
	checkPassword(user.password);
	const id = sources.newId();
	const creation = await insertHashedUser(sql, {
		id,
		name: user.name,
		passwordHash: await hashPassword(user.password.reveal()),
		createdAt: sources.now(),
	});
	if (creation === "user_name_taken") throw new UserNameTakenError();
	return id;
}

export type StoredUser = {
	readonly id: string;
	readonly name: string;
	readonly passwordHash: string | null;
};

const storedUserRow = z
	.object({
		id: z.string(),
		name: z.string(),
		password_hash: z.string().nullable(),
	})
	.transform(
		({ id, name, password_hash }): StoredUser => ({
			id,
			name,
			passwordHash: password_hash,
		}),
	);

const userId = z.guid();

export async function isUser(sql: Sql, id: string): Promise<boolean> {
	if (!userId.safeParse(id).success) return false;
	const found = await sql`SELECT id FROM core.users WHERE id = ${id}`;
	return found.length > 0;
}

export async function findUserByName(
	sql: SQL,
	name: string,
): Promise<StoredUser | undefined> {
	const [row] = await sql`
		SELECT id, name, password_hash FROM core.users WHERE name = ${name}`;
	return row === undefined ? undefined : storedUserRow.parse(row);
}
