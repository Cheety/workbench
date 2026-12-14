import type { ReactNode } from "react";

/** Marks a private source; the text beside it says so, hence hidden. */
export function LockIcon() {
	return (
		<Icon className="size-4 shrink-0">
			<rect x="4" y="11" width="16" height="10" rx="2" />
			<path d="M8 11V7a4 4 0 0 1 8 0v4" />
		</Icon>
	);
}

/** Marks a public source; the text beside it says so, hence hidden. */
export function GlobeIcon() {
	return (
		<Icon className="size-4 shrink-0">
			<circle cx="12" cy="12" r="9" />
			<path d="M3 12h18M12 3a14 14 0 0 1 0 18M12 3a14 14 0 0 0 0 18" />
		</Icon>
	);
}

/** Marks an error so it is not told by colour alone. */
export function FieldErrorIcon() {
	return (
		<Icon className="mt-0.5 size-4 shrink-0">
			<circle cx="12" cy="12" r="9" />
			<path d="M12 7v6M12 16.5v.5" />
		</Icon>
	);
}

/** Marks a state the text beside it names as fine, hence hidden. */
export function CheckIcon() {
	return (
		<Icon className="mt-0.5 size-4 shrink-0">
			<path d="M5 12.5l4.5 4.5L19 7.5" />
		</Icon>
	);
}

/** Marks a hint the text beside it names, hence hidden; no warning sign. */
export function InfoIcon() {
	return (
		<Icon className="mt-0.5 size-4 shrink-0">
			<circle cx="12" cy="12" r="9" />
			<path d="M12 11v5.5M12 7.5v.5" />
		</Icon>
	);
}

/** Turns while a request runs; stands still for reduced motion. */
export function PendingSpinner() {
	return (
		<Icon className="size-4 shrink-0 motion-safe:animate-spin">
			<path d="M21 12a9 9 0 1 1-9-9" />
		</Icon>
	);
}

function Icon({
	className,
	children,
}: {
	readonly className: string;
	readonly children: ReactNode;
}) {
	return (
		<svg
			aria-hidden="true"
			focusable="false"
			viewBox="0 0 24 24"
			fill="none"
			stroke="currentColor"
			strokeWidth={2}
			strokeLinecap="round"
			strokeLinejoin="round"
			className={className}
		>
			{children}
		</svg>
	);
}
