/** What a subscription to a channel tells the view that holds it. */
export type ChannelListener = {
	/**
	 * The subscription holds: the view loads the state now, every later
	 * message is newer. Comes again after the shell had to subscribe anew,
	 * such as after a lost connection.
	 */
	readonly onSubscribed: () => void;
	/** A message on the channel, usually the reason to load again. */
	readonly onMessage: (payload: unknown) => void;
};

/** The workspace the shell shows, as the views of plugins reach it. */
export type ShellWorkspace = {
	readonly id: string;
	/**
	 * Calls the operation `<plugin>.<name>` on the workspace as the user of
	 * the shell and resolves with its output; rejects if it fails.
	 */
	readonly call: (operation: string, input: unknown) => Promise<unknown>;
	/**
	 * Subscribes to the channel `<plugin>.<name>` of the workspace for as long
	 * as the view needs it; returns the function that ends it. The core
	 * admits it only while the user is a member of the workspace.
	 */
	readonly subscribe: (
		channel: string,
		listener: ChannelListener,
	) => () => void;
};
