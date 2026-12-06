import type { ObjectRef } from "../object.ts";
import type { ObjectPresence, PresenceState } from "../realtime.ts";

export type { ObjectRef } from "../object.ts";
export type { ObjectPresence, PresenceState } from "../realtime.ts";

export type ChannelListener = {
	readonly onSubscribed: () => void;
	readonly onMessage: (payload: unknown) => void;
};

export type PresenceSession = {
	readonly update: (state: PresenceState) => void;
	readonly leave: () => void;
};

export type PresenceListener = (present: readonly ObjectPresence[]) => void;

export type ShellWorkspace = {
	readonly id: string;
	readonly call: (operation: string, input: unknown) => Promise<unknown>;
	readonly subscribe: (
		channel: string,
		listener: ChannelListener,
	) => () => void;
	readonly enter: (
		object: ObjectRef,
		initial: PresenceState,
		onPresence: PresenceListener,
	) => PresenceSession;
};
