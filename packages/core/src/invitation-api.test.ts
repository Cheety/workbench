import { describe, expect, test } from "bun:test";
import { answerInvitationRequest, INVITATION_PATH } from "./invitation-api.ts";
import type { InvitationRedemptionResult, Sessions } from "./sessions.ts";
import { recordingLogger } from "./testing/recording-logger.ts";

class UnexpectedSessionsCallError extends Error {
	constructor() {
		super("the redemption reached a part of the sessions it does not use");
		this.name = "UnexpectedSessionsCallError";
	}
}

function sessionsRedeemingWith(result: InvitationRedemptionResult): Sessions {
	const unexpected = () => Promise.reject(new UnexpectedSessionsCallError());
	return {
		logIn: unexpected,
		logInWithOidcIdentity: unexpected,
		refuseOidcResponse: unexpected,
		redeemInvitation: async () => result,
		authenticate: unexpected,
		logOut: unexpected,
	};
}

function redemptionAnsweredBy(
	result: InvitationRedemptionResult,
): Promise<Response> {
	return answerInvitationRequest(sessionsRedeemingWith(result), {
		request: new Request(`https://workbench.example${INVITATION_PATH}`, {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({
				token: "wbi_given",
				name: "carol",
				password: "correct horse battery staple",
			}),
		}),
		correlationId: "request-1",
		logger: recordingLogger().logger,
	});
}

describe("the answer to a refused redemption", () => {
	test.each([
		{
			reason: "too_many_password_checks",
			status: 503,
			code: "too_many_password_checks",
		},
		{
			reason: "redemption_throttled",
			status: 429,
			code: "redemption_throttled",
		},
	] as const)(
		"names $code with Retry-After for $reason",
		async ({ reason, status, code }) => {
			const response = await redemptionAnsweredBy({
				loggedIn: false,
				reason,
				retryAfterMs: 1500,
			});

			expect(response.status).toBe(status);
			expect(response.headers.get("Retry-After")).toBe("2");
			expect(await response.json()).toMatchObject({ code });
		},
	);
});
