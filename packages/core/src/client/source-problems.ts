import type {
	addPrivateSourceErrors,
	CoreProblemCode,
	changeSourceTokenErrors,
	changeSourceUrlErrors,
	removeSourceErrors,
} from "../plugin-problems.ts";
import type { ShellMessages } from "./messages.ts";

/** Whether a source is fetched with a token. */
export type SourceAccess = "public" | "private";

const SOURCE_NOT_SERVED = "core.source_not_served";

export const SOURCE_FETCH_PROBLEMS = {
	"core.source_timed_out": "sourceTimedOut",
	"core.source_server_error": "sourceServerError",
	"core.source_too_large": "sourceTooLarge",
	[SOURCE_NOT_SERVED]: "sourceNotServed",
	"core.source_invalid": "sourceInvalid",
	"core.source_unreachable": "sourceUnreachable",
	"core.source_not_found": "sourceNotFound",
} as const satisfies Readonly<Record<string, keyof ShellMessages>>;

const TOO_MANY_SECRETS = "tooManySecrets" satisfies keyof ShellMessages;

const ADD_PROBLEMS: Readonly<
	Record<CoreProblemCode<typeof addPrivateSourceErrors>, keyof ShellMessages>
> = {
	...SOURCE_FETCH_PROBLEMS,
	"core.source_publisher_taken": "sourcePublisherTaken",
	"core.source_publisher_reserved": "sourcePublisherReserved",
	"core.too_many_secrets": TOO_MANY_SECRETS,
};

const CHANGE_PROBLEMS: Readonly<
	Record<
		| CoreProblemCode<typeof changeSourceUrlErrors>
		| CoreProblemCode<typeof removeSourceErrors>,
		keyof ShellMessages
	>
> = {
	...SOURCE_FETCH_PROBLEMS,
	"core.source_publisher_changed": "sourcePublisherChanged",
};

const TOKEN_CHANGE_PROBLEMS: Readonly<
	Record<CoreProblemCode<typeof changeSourceTokenErrors>, keyof ShellMessages>
> = {
	...SOURCE_FETCH_PROBLEMS,
	[SOURCE_NOT_SERVED]: "sourceTokenRejected",
	"core.source_publisher_changed": "sourcePublisherChanged",
	"core.source_url_changed": "sourceUrlChanged",
	"core.too_many_secrets": TOO_MANY_SECRETS,
};

/**
 * Why adding a source failed. A source that serves nothing is told apart by
 * `access`: without a token it may be private, with one the token may not
 * read it.
 */
export function addSourceProblemText(
	problemCode: string | null,
	access: SourceAccess,
	messages: ShellMessages,
): string {
	if (problemCode === SOURCE_NOT_SERVED)
		return access === "private"
			? messages.sourceNotServedWithToken
			: messages.sourceNotServedWithoutToken;
	return messages[lookUp(ADD_PROBLEMS, problemCode) ?? "sourceAddFailed"];
}

/** Why changing the URL of a source or removing it failed. */
export function changeSourcesProblemText(
	problemCode: string | null,
	messages: ShellMessages,
): string {
	return messages[lookUp(CHANGE_PROBLEMS, problemCode) ?? "sourceChangeFailed"];
}

/** Why changing the token of a source failed; the stored token stays. */
export function changeSourceTokenProblemText(
	problemCode: string | null,
	messages: ShellMessages,
): string {
	return messages[
		lookUp(TOKEN_CHANGE_PROBLEMS, problemCode) ?? "sourceTokenChangeFailed"
	];
}

function lookUp(
	problems: Readonly<Record<string, keyof ShellMessages>>,
	problemCode: string | null,
): keyof ShellMessages | undefined {
	return problemCode === null ? undefined : problems[problemCode];
}
