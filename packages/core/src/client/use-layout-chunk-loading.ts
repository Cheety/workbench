import { useEffect, useState } from "react";
import type { LoadedChunk, PluginChunks } from "./plugin-chunks.ts";

/**
 * Loads the chunk of a layout once per mount and forgets a failed load when
 * the layout unmounts, so that the next mount requests the chunk again.
 */
export function useLayoutChunkLoading(
	chunks: PluginChunks,
	chunk: string,
): Promise<LoadedChunk> {
	const [loading] = useState(() => chunks.load(chunk));
	// The layout suspends to the shell, which discards its state until the
	// first commit, so forgetting a failure on mount would request the chunk
	// in a loop; it forgets the failure once the layout is gone instead.
	useEffect(() => () => chunks.forgetFailure(chunk), [chunks, chunk]);
	return loading;
}
