export type JsonValue =
	| string
	| number
	| boolean
	| null
	| readonly JsonValue[]
	| { readonly [key: string]: JsonValue };

export type Realtime = {
	publish(channel: string, payload: JsonValue): Promise<void>;
};
