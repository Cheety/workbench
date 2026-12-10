export const UNKNOWN_FAILURE_REASON = "unknown";

export type ThrownError = {
	readonly name: string;
	readonly message: string;
	readonly stack?: string;
};

export function describeThrown(thrown: unknown): ThrownError {
	if (thrown instanceof Error) {
		const { name, message, stack } = thrown;
		return stack === undefined ? { name, message } : { name, message, stack };
	}
	return {
		name: UNKNOWN_FAILURE_REASON,
		message:
			typeof thrown === "string" ? thrown : "the thrown value is not an Error",
	};
}

export function summarize(error: ThrownError): string {
	return `${error.name}: ${error.message}`;
}

export function systemFailureReason(error: unknown): string {
	if (!(error instanceof Error) || !("code" in error))
		return UNKNOWN_FAILURE_REASON;
	return typeof error.code === "string" ? error.code : UNKNOWN_FAILURE_REASON;
}

export type SystemFailure =
	| { readonly reason: string }
	| { readonly reason: string; readonly error: ThrownError };

/**
 * What a log entry says about a failed system call. A system error is named
 * by its code alone, because its message may carry paths and addresses. A
 * failure without a code is no system error but a defect, so it is described
 * whole, with message and stack.
 */
export function describeSystemFailure(error: unknown): SystemFailure {
	const reason = systemFailureReason(error);
	return reason === UNKNOWN_FAILURE_REASON
		? { reason, error: describeThrown(error) }
		: { reason };
}
