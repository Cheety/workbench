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
	/**
	 * Enters `object` with the own cursor and selection. `onPresence` receives
	 * every client present in the object; it receives an empty list whenever the
	 * shell no longer knows the current presence (connection lost, entry refused
	 * or ended), until the core sends it anew.
	 */
	readonly enter: (
		object: ObjectRef,
		initial: PresenceState,
		onPresence: PresenceListener,
	) => PresenceSession;
};
