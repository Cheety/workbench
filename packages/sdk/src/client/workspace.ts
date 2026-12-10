import type { CollabDoc } from "../collab.ts";
import type { ObjectRef } from "../object.ts";
import type { OperationName } from "../operation-name.ts";
import type { ObjectPresence, PresenceState } from "../realtime.ts";
import type { WorkspaceId } from "../workspace-id.ts";

export type { CollabDoc } from "../collab.ts";
export type { ObjectRef } from "../object.ts";
export type { ObjectPresence, PresenceState } from "../realtime.ts";

export type ChannelSubscriber = {
	readonly onSubscribed: () => void;
	readonly onMessage: (payload: unknown) => void;
};

export type PresenceSession = {
	readonly update: (state: PresenceState) => void;
	readonly leave: () => void;
};

export type PresenceObserver = (present: readonly ObjectPresence[]) => void;

export type DocumentStatus =
	| "opened"
	| "read_only"
	| "refused"
	| "ended"
	| "full";

export type DocumentSession = {
	readonly doc: CollabDoc;
	readonly close: () => void;
};

export type ShellWorkspace = {
	readonly id: WorkspaceId;
	readonly call: (operation: OperationName, input: unknown) => Promise<unknown>;
	readonly subscribe: (
		channel: string,
		listener: ChannelSubscriber,
	) => () => void;
	readonly enter: (
		object: ObjectRef,
		initial: PresenceState,
		onPresence: PresenceObserver,
	) => PresenceSession;
	readonly openDocument: (
		object: ObjectRef,
		onStatus: (status: DocumentStatus) => void,
	) => DocumentSession;
};
