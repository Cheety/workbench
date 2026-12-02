import type { Region, RegionPlace } from "@workbench/sdk/client";
import { useMessages } from "@workbench/ui";
import { createContext, type ReactNode, useContext } from "react";
import type { RegionContribution } from "./client-plugins.ts";
import { regionName, SHELL_MESSAGES, type ShellMessages } from "./messages.ts";

const RegionContributionsContext = createContext<readonly RegionContribution[]>(
	[],
);

export function RegionContributionsProvider({
	contributions,
	children,
}: {
	readonly contributions: readonly RegionContribution[];
	readonly children: ReactNode;
}) {
	return (
		<RegionContributionsContext value={contributions}>
			{children}
		</RegionContributionsContext>
	);
}

const PLACE_STYLES: Readonly<Record<RegionPlace, string>> = {
	header: "border-b",
	toolbar: "border-b",
	footer: "border-t",
};

/**
 * The contributions of the active plugins to one place of a region, in the
 * order of `RegionContributionsProvider`; nothing while no plugin contributes
 * there, so a region without contributions keeps all its room for its views.
 */
export function RegionContributionBar({
	region,
	place,
}: {
	readonly region: Region;
	readonly place: RegionPlace;
}) {
	const messages = useMessages(SHELL_MESSAGES);
	const contributions = useContext(RegionContributionsContext).filter(
		(contribution) =>
			contribution.region === region && contribution.place === place,
	);
	if (contributions.length === 0) return null;
	return (
		<fieldset
			aria-label={placeLabel(place, messages).replace("{region}", () =>
				regionName(region, messages),
			)}
			className={`flex min-w-0 flex-wrap items-center gap-2 px-2 py-1 ${PLACE_STYLES[place]}`}
		>
			{contributions.map(({ id, component: Contribution }) => (
				<Contribution key={id} />
			))}
		</fieldset>
	);
}

function placeLabel(place: RegionPlace, messages: ShellMessages): string {
	const labels: Record<RegionPlace, string> = {
		header: messages.regionHeader,
		toolbar: messages.regionToolbar,
		footer: messages.regionFooter,
	};
	return labels[place];
}
