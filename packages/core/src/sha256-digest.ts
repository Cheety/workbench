import { z } from "zod";

/** The SHA-256 digest of an artifact as sha256Of writes it: 64 lower-case hex digits. */
export const sha256Digest = z
	.string()
	.regex(/^[0-9a-f]{64}$/)
	.brand<"Sha256Digest">();

export type Sha256Digest = z.infer<typeof sha256Digest>;
