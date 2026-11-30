import { type ClassValue, clsx } from "clsx";
import { twMerge } from "tailwind-merge";

/** Joins Tailwind classes; a later class wins over an earlier one of the same utility. */
export function cn(...inputs: ClassValue[]): string {
	return twMerge(clsx(inputs));
}
