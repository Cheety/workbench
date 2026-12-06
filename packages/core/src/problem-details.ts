import type { FailureKind } from "./operation-pipeline.ts";
import type { ValidationIssue } from "./schema-validation.ts";

export type ProblemKind =
	| FailureKind
	| "unauthenticated"
	| "method_not_allowed"
	| "too_large"
	| "unsupported_media_type"
	| "too_many_requests"
	| "bad_gateway"
	| "not_ready";

export type Problem = {
	readonly code: string;
	readonly kind: ProblemKind;
	readonly detail: string;
	readonly issues: readonly ValidationIssue[];
};

export type ProblemDetails = {
	readonly type: string;
	readonly title: string;
	readonly status: number;
	readonly detail: string;
	readonly code: string;
	readonly correlationId: string;
	readonly issues: readonly ValidationIssue[];
};

export const PROBLEM_CONTENT_TYPE = "application/problem+json";

export const MAX_BODY_BYTES = 1024 * 1024;

export type UnreadyStartupStatus = "starting" | "failed";

type RequestProblemCode =
	| "route_not_found"
	| "method_not_allowed"
	| "unauthenticated"
	| "invalid_credentials"
	| "invalid_csrf_token"
	| "foreign_origin"
	| "websocket_required"
	| "login_throttled"
	| "too_many_password_checks"
	| "invalid_oidc_response"
	| "oidc_user_name_taken"
	| "oidc_user_name_missing"
	| "user_deactivated"
	| "oidc_provider_failed"
	| "invalid_invitation"
	| "user_name_taken"
	| "redemption_throttled"
	| "unsupported_media_type"
	| "malformed_path"
	| "invalid_workspace_id"
	| "invalid_input"
	| "body_too_large"
	| "instance_not_ready"
	| "internal_error";

type RequestProblem<C extends RequestProblemCode> = Problem & {
	readonly code: C;
};

type RequestProblemCatalogue = {
	readonly [C in Exclude<
		RequestProblemCode,
		"instance_not_ready"
	>]: RequestProblem<C>;
} & {
	readonly instance_not_ready: Readonly<
		Record<UnreadyStartupStatus, RequestProblem<"instance_not_ready">>
	>;
};

function requestProblem<C extends RequestProblemCode>(
	code: C,
	kind: ProblemKind,
	detail: string,
): RequestProblem<C> {
	return { code, kind, detail, issues: [] };
}

export const REQUEST_PROBLEMS = {
	route_not_found: requestProblem(
		"route_not_found",
		"not_found",
		"no route matches the method and path of the request",
	),
	method_not_allowed: requestProblem(
		"method_not_allowed",
		"method_not_allowed",
		"the operation path only accepts POST",
	),
	unauthenticated: requestProblem(
		"unauthenticated",
		"unauthenticated",
		"the request needs a valid API token as a bearer token",
	),
	invalid_credentials: requestProblem(
		"invalid_credentials",
		"unauthenticated",
		"the name or the password is wrong",
	),
	invalid_csrf_token: requestProblem(
		"invalid_csrf_token",
		"forbidden",
		"a request with a session cookie needs the CSRF token of its session in the X-CSRF-Token header",
	),
	foreign_origin: requestProblem(
		"foreign_origin",
		"forbidden",
		"a WebSocket with a session cookie must come from a page of the instance itself",
	),
	websocket_required: requestProblem(
		"websocket_required",
		"invalid_input",
		"the realtime path only accepts a WebSocket upgrade",
	),
	login_throttled: requestProblem(
		"login_throttled",
		"too_many_requests",
		"too many failed logins with this name, try again after the time in Retry-After",
	),
	too_many_password_checks: requestProblem(
		"too_many_password_checks",
		"not_ready",
		"the instance is checking too many passwords at once, try again after the time in Retry-After",
	),
	invalid_oidc_response: requestProblem(
		"invalid_oidc_response",
		"invalid_input",
		"the answer of the OIDC provider does not belong to the login of this browser or cannot be trusted",
	),
	oidc_user_name_taken: requestProblem(
		"oidc_user_name_taken",
		"conflict",
		"another user of the instance has the name from the identity at the OIDC provider already",
	),
	oidc_user_name_missing: requestProblem(
		"oidc_user_name_missing",
		"rejected",
		"the identity at the OIDC provider names no valid user name",
	),
	user_deactivated: requestProblem(
		"user_deactivated",
		"forbidden",
		"the instance admin has deactivated the user of this identity",
	),
	oidc_provider_failed: requestProblem(
		"oidc_provider_failed",
		"bad_gateway",
		"the OIDC provider could not be reached or refused the login",
	),
	invalid_invitation: requestProblem(
		"invalid_invitation",
		"unauthenticated",
		"the invitation is unknown, redeemed, revoked or expired",
	),
	user_name_taken: requestProblem(
		"user_name_taken",
		"conflict",
		"another user of the instance has the name already",
	),
	redemption_throttled: requestProblem(
		"redemption_throttled",
		"too_many_requests",
		"too many redemptions of this invitation, try again after the time in Retry-After",
	),
	unsupported_media_type: requestProblem(
		"unsupported_media_type",
		"unsupported_media_type",
		"the request body must be application/json",
	),
	malformed_path: requestProblem(
		"malformed_path",
		"invalid_input",
		"the path of the request is not valid percent-encoding",
	),
	invalid_workspace_id: requestProblem(
		"invalid_workspace_id",
		"invalid_input",
		"the workspace in the path is not a UUID",
	),
	invalid_input: requestProblem(
		"invalid_input",
		"invalid_input",
		"the request body is not JSON",
	),
	body_too_large: requestProblem(
		"body_too_large",
		"too_large",
		`the request body exceeds ${MAX_BODY_BYTES} bytes`,
	),
	instance_not_ready: {
		starting: requestProblem(
			"instance_not_ready",
			"not_ready",
			"the instance is still starting",
		),
		failed: requestProblem(
			"instance_not_ready",
			"not_ready",
			"the instance failed to start",
		),
	},
	internal_error: requestProblem(
		"internal_error",
		"internal",
		"the request failed for an internal reason",
	),
} as const satisfies RequestProblemCatalogue;

const PROBLEM_TYPE_PREFIX = "urn:workbench:problem:";

const STATUS_OF: Record<
	ProblemKind,
	{ readonly status: number; readonly title: string }
> = {
	invalid_input: { status: 400, title: "Bad Request" },
	unauthenticated: { status: 401, title: "Unauthorized" },
	forbidden: { status: 403, title: "Forbidden" },
	not_found: { status: 404, title: "Not Found" },
	method_not_allowed: { status: 405, title: "Method Not Allowed" },
	conflict: { status: 409, title: "Conflict" },
	too_large: { status: 413, title: "Content Too Large" },
	unsupported_media_type: { status: 415, title: "Unsupported Media Type" },
	rejected: { status: 422, title: "Unprocessable Content" },
	too_many_requests: { status: 429, title: "Too Many Requests" },
	internal: { status: 500, title: "Internal Server Error" },
	bad_gateway: { status: 502, title: "Bad Gateway" },
	not_ready: { status: 503, title: "Service Unavailable" },
};

export function statusOf(kind: ProblemKind): number {
	return STATUS_OF[kind].status;
}

export function toProblemDetails(
	problem: Problem,
	correlationId: string,
): ProblemDetails {
	return {
		type: `${PROBLEM_TYPE_PREFIX}${problem.code}`,
		...STATUS_OF[problem.kind],
		detail: problem.detail,
		code: problem.code,
		correlationId,
		issues: problem.issues,
	};
}

export function problemResponse(
	problem: Problem,
	correlationId: string,
): Response {
	const details = toProblemDetails(problem, correlationId);
	return Response.json(details, {
		status: details.status,
		headers: { "Content-Type": PROBLEM_CONTENT_TYPE },
	});
}
