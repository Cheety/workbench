import { PASSWORD_CHECK_LIMITS, type PasswordChecks } from "../sessions.ts";

// Argon2id at its smallest cost: a real hash the users table accepts and
// `Bun.password.verify` checks, but in well under a millisecond. With the
// 64 MiB of production, every user a test creates or logs in cost a third of
// a second under load and pushed tests past their 5 s limit.
const CHEAP_ARGON2ID = {
	algorithm: "argon2id",
	memoryCost: 8,
	timeCost: 1,
} as const;

export function hashPasswordCheaply(password: string): Promise<string> {
	return Bun.password.hash(password, CHEAP_ARGON2ID);
}

export const CHEAP_PASSWORD_CHECKS: PasswordChecks = {
	verify: (password, hash) => Bun.password.verify(password, hash),
	hash: hashPasswordCheaply,
	hashOfNoUser: () => hashPasswordCheaply("no user has this name"),
	limits: PASSWORD_CHECK_LIMITS,
};
