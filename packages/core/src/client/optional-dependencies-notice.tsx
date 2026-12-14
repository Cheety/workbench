import { useId } from "react";
import { filled, type ShellMessages } from "./messages.ts";
import type { OptionalDependency } from "./plugin-administration-api.ts";
import { CheckIcon, InfoIcon } from "./source-symbols.tsx";

const STATE_TEXTS: Readonly<
	Record<OptionalDependency["state"], keyof ShellMessages>
> = {
	active: "optionalDependencyActive",
	inactive: "optionalDependencyInactive",
	not_installed: "optionalDependencyNotInstalled",
	version_mismatch: "optionalDependencyVersionMismatch",
};

export type OptionalDependenciesNoticeProps = {
	readonly plugin: string;
	readonly optionalDependencies: readonly OptionalDependency[];
	readonly messages: ShellMessages;
};

/**
 * Names the optional dependencies of a plugin just activated. A missing one
 * costs features, not the activation, so it reads as a hint, never in the
 * colour of an error.
 */
export function OptionalDependenciesNotice({
	plugin,
	optionalDependencies,
	messages,
}: OptionalDependenciesNoticeProps) {
	const headingId = useId();
	if (optionalDependencies.length === 0) return null;
	const isMissingAny = optionalDependencies.some(
		({ state }) => state !== "active",
	);
	return (
		<section
			aria-labelledby={headingId}
			className="mt-2 grid gap-2 rounded-lg border bg-muted px-4 py-3"
		>
			<h2 id={headingId} className="font-semibold">
				{messages.optionalDependencies}
			</h2>
			<p>{filled(messages.optionalDependenciesIntro, { plugin })}</p>
			<ul className="grid gap-2">
				{optionalDependencies.map((dependency) => (
					<OptionalDependencyItem
						key={dependency.plugin}
						dependency={dependency}
						messages={messages}
					/>
				))}
			</ul>
			{isMissingAny ? (
				<p className="text-muted-foreground">
					{messages.optionalDependenciesMissingHint}
				</p>
			) : null}
		</section>
	);
}

function OptionalDependencyItem({
	dependency: { plugin, range, state },
	messages,
}: {
	readonly dependency: OptionalDependency;
	readonly messages: ShellMessages;
}) {
	const isActive = state === "active";
	return (
		<li className="grid grid-cols-[1rem_minmax(0,1fr)] gap-x-2">
			{isActive ? <CheckIcon /> : <InfoIcon />}
			<div className="grid min-w-0 gap-0.5">
				<p className="flex flex-wrap items-baseline gap-x-2 gap-y-1">
					<span className="min-w-0 font-medium wrap-anywhere">{plugin}</span>
					<span className="font-mono text-muted-foreground text-xs wrap-anywhere">
						{range}
					</span>
					<span className="rounded-full border border-input px-2 text-muted-foreground text-xs">
						{messages.optionalDependencyMarker}
					</span>
				</p>
				<p className={isActive ? "text-foreground" : "text-muted-foreground"}>
					{messages[STATE_TEXTS[state]]}
				</p>
			</div>
		</li>
	);
}
