export type LatestRequest = {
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
