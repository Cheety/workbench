import { useCallback, useMemo } from "react";
import { useHeld } from "./held-value.ts";
import { Loadable, useLoadable } from "./loadable.ts";
import {
	type InstalledPlugins,
	listInstalledPlugins,
	listSources,
	type Source,
} from "./plugin-administration-api.ts";
import type { RealtimeChannels } from "./realtime-channels.ts";
import type { Session } from "./session.ts";
import { useChannelReconnects } from "./use-channel-reconnects.ts";

export type ListingState =
	| { readonly kind: "loading" }
	| { readonly kind: "failed" }
	| {
			readonly kind: "shown";
			readonly installed: InstalledPlugins;
			readonly sources: readonly Source[];
	  };

/**
 * Lists the installed plugins and the sources on mount, on `list()` and again
 * whenever the realtime channel reconnects, because changes made while it was
 * down reached no one. `onReconnected` runs before each such relisting.
 */
export function usePluginListing(
	session: Session,
	channels: Pick<RealtimeChannels, "watchReconnects">,
	onReconnected: () => void,
): { readonly listing: ListingState; readonly list: () => void } {
	const listed = useHeld(
		[session],
		(session) =>
			new Loadable(async () => {
				const [installed, sources] = await Promise.all([
					listInstalledPlugins(session),
					listSources(session),
				]);
				return { installed, sources };
			}, reportError),
	);
	const state = useLoadable(listed);
	const listing = useMemo(
		(): ListingState =>
			state.kind === "loaded" ? { kind: "shown", ...state.value } : state,
		[state],
	);
	const list = useCallback(() => {
		void listed.invalidate();
	}, [listed]);
	useChannelReconnects(channels, () => {
		onReconnected();
		list();
	});
	return { listing, list };
}
