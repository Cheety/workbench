import { z } from "zod";
import { Secret } from "./config.ts";
import type { ApiRequest } from "./http-api.ts";
import { parseJsonText } from "./json-text.ts";
import {
	type Problem,
	problemResponse,
	REQUEST_PROBLEMS,
} from "./problem-details.ts";
import { limitedText } from "./request-body.ts";
import {
	isJson,
	openedSessionCookie,
	SESSION_PATH,
	sessionResponse,
	withRetryAfter,
} from "./session-api.ts";
import type {
	InvitationRedemptionRefusal,
	InvitationRedemptionResult,
	Sessions,
} from "./sessions.ts";
import { newPasswordSchema, userNameSchema } from "./users.ts";

export const INVITATION_PATH = `${SESSION_PATH}/invitation`;

const INVITATION_METHOD = "POST";

const MAX_INVITATION_TOKEN_LENGTH = 200;

const INVITATION_METHOD_NOT_ALLOWED: Problem = {
	...REQUEST_PROBLEMS.method_not_allowed,
	detail: "the redemption of an invitation only accepts POST",
};

const REFUSED_REDEMPTIONS: Record<InvitationRedemptionRefusal, Problem> = {
	invalid_invitation: REQUEST_PROBLEMS.invalid_invitation,
	user_name_taken: REQUEST_PROBLEMS.user_name_taken,
};

export const invitedUserSchema = z.object({
	token: z.string().min(1).max(MAX_INVITATION_TOKEN_LENGTH),
	name: userNameSchema,
	password: newPasswordSchema,
});

export async function answerInvitationRequest(
	sessions: Sessions,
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
	if (body === undefined)
		return problemResponse(REQUEST_PROBLEMS.body_too_large, correlationId);
	const json = parseJsonText(body);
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
	const response = sessionResponse(result);
	response.headers.set("Set-Cookie", openedSessionCookie(result.sessionToken));
	return response;
}

function refusedRedemption(
	result: Extract<InvitationRedemptionResult, { readonly loggedIn: false }>,
	correlationId: string,
): Response {
	switch (result.reason) {
		case "invalid_invitation":
		case "user_name_taken":
			return problemResponse(REFUSED_REDEMPTIONS[result.reason], correlationId);
		case "redemption_throttled":
		case "too_many_password_checks":
			return withRetryAfter(
				problemResponse(
					REQUEST_PROBLEMS[
						result.reason === "redemption_throttled"
							? "redemption_throttled"
							: "too_many_password_checks"
					],
					correlationId,
				),
				result.retryAfterMs,
			);
	}
}
