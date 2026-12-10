import { useEffect, useEffectEvent } from "react";
import type { RealtimeChannels } from "./realtime-channels.ts";

/**
 * Runs the `onReconnected` of the latest render each time the realtime
 * channels reconnect; without channels there is nothing to watch.
 */
export function useChannelReconnects(
	channels: Pick<RealtimeChannels, "watchReconnects"> | null,
	onReconnected: () => void,
): void {
	const reconnected = useEffectEvent(onReconnected);
	useEffect(() => channels?.watchReconnects(() => reconnected()), [channels]);
}
