import { Root } from "@radix-ui/react-label";
import type { ComponentProps } from "react";
import { cn } from "../class-names.ts";

export function Label({ className, ...props }: ComponentProps<typeof Root>) {
	return (
		<Root
			data-slot="label"
			className={cn(
				"flex select-none items-center gap-2 font-medium text-sm leading-none",
				className,
			)}
			{...props}
		/>
	);
}
