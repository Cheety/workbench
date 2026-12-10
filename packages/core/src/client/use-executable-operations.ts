import { useCallback, useEffect, useState } from "react";
import { listExecutableOperations } from "./commands-api.ts";
import { latestRequest } from "./latest-request.ts";
import { reportDefect } from "./session.ts";

const NO_OPERATIONS: ReadonlySet<string> = new Set();

type ExecutableOperations = {
	readonly workspace: string | null;
	readonly operations: ReadonlySet<string>;
};

/**
 * Asks the instance which operations the user may execute in the shown
 * workspace, on mount, whenever the workspace changes and on `refresh()`.
 * Until the answer for the shown workspace arrives, `isKnown` is false and
 * `operations` is empty; without a workspace there is nothing to ask.
 */
export function useExecutableOperations(workspace: string | null): {
	readonly operations: ReadonlySet<string>;
	readonly isKnown: boolean;
	readonly refresh: () => void;
} {
	const [executable, setExecutable] = useState<ExecutableOperations>({
		workspace: null,
		operations: NO_OPERATIONS,
	});
	const [requests] = useState(latestRequest);

	const refresh = useCallback(() => {
		const isLatest = requests.start();
		if (workspace === null) return;
		listExecutableOperations(workspace).then(
			(operations) => {
				if (isLatest()) setExecutable({ workspace, operations });
			},
			(error: unknown) => {
				reportDefect(error, reportError);
				if (isLatest()) setExecutable({ workspace, operations: NO_OPERATIONS });
			},
		);
	}, [workspace, requests]);
	useEffect(refresh, [refresh]);

	return {
		operations:
			executable.workspace === workspace
				? executable.operations
				: NO_OPERATIONS,
		isKnown: workspace === null || executable.workspace === workspace,
		refresh,
	};
}
