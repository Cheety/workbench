import type { ComponentProps } from "react";
import { cn } from "../class-names.ts";

/** The first focusable element of a page; it stays hidden until it has the focus. */
export function SkipLink({ className, ...props }: ComponentProps<"a">) {
	return (
		<a
			data-slot="skip-link"
			className={cn(
				"sr-only rounded-md bg-primary px-4 py-2 text-primary-foreground focus:not-sr-only focus:fixed focus:top-2 focus:left-2 focus:z-50",
				className,
			)}
			{...props}
		/>
	);
}
