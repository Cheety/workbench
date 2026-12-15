import type { Logger } from "./logger.ts";
import { MAX_BODY_BYTES } from "./problem-details.ts";

export type ApiRequest = {
	readonly request: Request;
	readonly path: string;
	readonly correlationId: string;
	readonly logger: Logger;
};

type BodyText =
	| { readonly kind: "read"; readonly text: string }
	| { readonly kind: "too_large" }
	| { readonly kind: "not_utf8" };

export async function limitedText(request: Request): Promise<BodyText> {
	if (request.body === null) return { kind: "read", text: "" };
	const chunks: Uint8Array[] = [];
	let size = 0;
	for await (const chunk of request.body) {
		size += chunk.byteLength;
		if (size > MAX_BODY_BYTES) return { kind: "too_large" };
		chunks.push(chunk);
	}
	try {
		const text = new TextDecoder("utf-8", { fatal: true }).decode(
			Buffer.concat(chunks),
		);
		return { kind: "read", text };
	} catch (error) {
		// A fatal decoder reports bytes that are no UTF-8 as a TypeError.
		if (error instanceof TypeError) return { kind: "not_utf8" };
		throw error;
	}
}
