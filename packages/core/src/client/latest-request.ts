/** Tells whether a request is still the one started last, so that an answer arriving late is dropped. */
export type LatestRequest = {
	/** Starts a request; the returned check is `true` while no later request started. */
	start(): () => boolean;
};

export function latestRequest(): LatestRequest {
	let latest = 0;
	return {
		start() {
			latest += 1;
			const request = latest;
			return () => request === latest;
		},
	};
}
