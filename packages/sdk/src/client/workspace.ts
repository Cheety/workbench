export type ChannelListener = {
	readonly onSubscribed: () => void;
	readonly onMessage: (payload: unknown) => void;
};

export type ShellWorkspace = {
	readonly id: string;
	readonly call: (operation: string, input: unknown) => Promise<unknown>;
	readonly subscribe: (
		channel: string,
		listener: ChannelListener,
	) => () => void;
};
