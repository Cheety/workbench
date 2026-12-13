import { PASSWORD_CHECK_LIMITS, type PasswordChecks } from "../sessions.ts";

// Argon2id at its smallest cost: a real hash that the `$argon2id$` check of
// core.users accepts and `Bun.password.verify` checks, in well under a
// millisecond instead of the third of a second the 64 MiB of production take
// per hash under load.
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
