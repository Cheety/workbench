export const MINUTE_MS = 60_000;

export const DAY_MS = 86_400_000;

export function expiryAfter(createdAt: Date, validDays: number): Date {
	return new Date(createdAt.getTime() + validDays * DAY_MS);
}
