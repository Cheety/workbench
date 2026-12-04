import { DAY_MS } from "./day.ts";
export function expiryAfter(createdAt: Date, validDays: number): Date {
	return new Date(createdAt.getTime() + validDays * DAY_MS);
}
