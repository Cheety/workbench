import { useCallback, useEffect, useEffectEvent, useState } from "react";
import { latestRequest } from "./latest-request.ts";
import {
	type InstalledPlugins,
	listInstalledPlugins,
	listSources,
	type Source,
} from "./plugin-administration-api.ts";
import type { RealtimeChannels } from "./realtime-channels.ts";
import { reportDefect, type Session } from "./session.ts";

export type ListingState =
	| { readonly kind: "loading" }
	| { readonly kind: "failed" }
	| {
			readonly kind: "shown";
			readonly installed: InstalledPlugins;
			readonly sources: readonly Source[];
	  };

/**
 * Lists the installed plugins and the sources on mount and again
 * whenever the realtime channel reconnects, because changes made while it was
 * down reached no one. `onReconnected` runs before each such relisting.
 */
export function usePluginListing(
	session: Session,
	channels: Pick<RealtimeChannels, "watchReconnects">,
	onReconnected: () => void,
): { readonly listing: ListingState; readonly list: () => void } {
	const [listing, setListing] = useState<ListingState>({ kind: "loading" });
	const [listings] = useState(latestRequest);

	const list = useCallback(() => {
		const isLatest = listings.start();
		Promise.all([listInstalledPlugins(session), listSources(session)]).then(
			([installed, sources]) => {
				if (isLatest()) setListing({ kind: "shown", installed, sources });
			},
			(error: unknown) => {
				reportDefect(error, reportError);
				if (isLatest()) setListing({ kind: "failed" });
			},
		);
	}, [session, listings]);

	const relist = useEffectEvent(() => {
		onReconnected();
		list();
	});
	useEffect(() => {
		list();
		return channels.watchReconnects(() => relist());
	}, [list, channels]);

	return { listing, list };
}
