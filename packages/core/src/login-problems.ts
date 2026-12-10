import { REQUEST_PROBLEMS } from "./problem-details.ts";

/** The problem that answers a login whose credentials cannot be read. */
export const UNREADABLE_CREDENTIALS = REQUEST_PROBLEMS.invalid_input;

/** The problem that answers a refused login, by the reason of the refusal. */
export const REFUSED_LOGIN_PROBLEMS = {
	invalid_credentials: REQUEST_PROBLEMS.invalid_credentials,
	throttled: REQUEST_PROBLEMS.login_throttled,
	too_many_password_checks: REQUEST_PROBLEMS.too_many_password_checks,
};

/** The codes a login form has to expect once its request reached the login. */
export type LoginProblemCode =
	| (typeof UNREADABLE_CREDENTIALS)["code"]
	| (typeof REFUSED_LOGIN_PROBLEMS)[keyof typeof REFUSED_LOGIN_PROBLEMS]["code"];
