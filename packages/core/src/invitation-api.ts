import { z } from "zod";
import { type ApiRequest, limitedText } from "./api-request.ts";
import { Secret } from "./config.ts";
import { parseJsonText } from "./json-text.ts";
import {
	type Problem,
	problemResponse,
	REQUEST_PROBLEMS,
} from "./problem-details.ts";
import {
	isJson,
	openedSessionCookie,
	SESSION_PATH,
	type SessionAnswering,
	sessionResponse,
	withRetryAfter,
} from "./session-api.ts";
import type { InvitationRedemptionResult } from "./sessions.ts";
import { newPasswordSchema, userNameSchema } from "./users.ts";

export const INVITATION_PATH = `${SESSION_PATH}/invitation`;

const INVITATION_METHOD = "POST";

const MAX_INVITATION_TOKEN_LENGTH = 200;

const INVITATION_METHOD_NOT_ALLOWED: Problem = {
	...REQUEST_PROBLEMS.method_not_allowed,
	detail: "the redemption of an invitation only accepts POST",
};

type RefusedRedemption = Extract<
	InvitationRedemptionResult,
	{ readonly loggedIn: false }
>;

const REFUSED_REDEMPTIONS: Record<RefusedRedemption["reason"], Problem> = {
	invalid_invitation: REQUEST_PROBLEMS.invalid_invitation,
	user_name_taken: REQUEST_PROBLEMS.user_name_taken,
	redemption_throttled: REQUEST_PROBLEMS.redemption_throttled,
	too_many_password_checks: REQUEST_PROBLEMS.too_many_password_checks,
};

export const invitedUserSchema = z.object({
	token: z.string().min(1).max(MAX_INVITATION_TOKEN_LENGTH),
	name: userNameSchema,
	password: newPasswordSchema,
});

export async function answerInvitationRequest(
	{ sessions, isInstanceAdmin }: SessionAnswering,
	{ request, correlationId, logger }: Omit<ApiRequest, "path">,
): Promise<Response> {
	if (request.method !== INVITATION_METHOD) {
		const response = problemResponse(
			INVITATION_METHOD_NOT_ALLOWED,
			correlationId,
		);
		response.headers.set("Allow", INVITATION_METHOD);
		return response;
	}
	if (!isJson(request))
		return problemResponse(
			REQUEST_PROBLEMS.unsupported_media_type,
			correlationId,
		);
	const body = await limitedText(request);
	switch (body.kind) {
		case "too_large":
			return problemResponse(REQUEST_PROBLEMS.body_too_large, correlationId);
		case "not_utf8":
			return problemResponse(REQUEST_PROBLEMS.invalid_input, correlationId);
		case "read":
			break;
	}
	const json = parseJsonText(body.text);
	const given = invitedUserSchema.safeParse(
		json.parsed ? json.value : undefined,
	);
	if (!given.success)
		return problemResponse(REQUEST_PROBLEMS.invalid_input, correlationId);
	const result = await sessions.redeemInvitation(
		{
			token: new Secret(given.data.token),
			name: given.data.name,
			password: new Secret(given.data.password),
		},
		logger,
	);
	if (!result.loggedIn) return refusedRedemption(result, correlationId);
	const response = sessionResponse(result, isInstanceAdmin);
	response.headers.set("Set-Cookie", openedSessionCookie(result.sessionToken));
	return response;
}

function refusedRedemption(
	result: RefusedRedemption,
	correlationId: string,
): Response {
	const response = problemResponse(
		REFUSED_REDEMPTIONS[result.reason],
		correlationId,
	);
	return "retryAfterMs" in result
		? withRetryAfter(response, result.retryAfterMs)
		: response;
}
