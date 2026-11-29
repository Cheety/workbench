const DAY_MS = 24 * 60 * 60 * 1000;

export function expiryAfter(createdAt: Date, validDays: number): Date {
	return new Date(createdAt.getTime() + validDays * DAY_MS);
}
