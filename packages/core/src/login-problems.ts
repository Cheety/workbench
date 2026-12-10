/** The code of the problem that answers a login whose credentials cannot be read. */
export const UNREADABLE_CREDENTIALS_CODE = "invalid_input";

/** The code of the problem that answers a refused login, by the reason of the refusal. */
export const REFUSED_LOGIN_CODES = {
	invalid_credentials: "invalid_credentials",
	throttled: "login_throttled",
	too_many_password_checks: "too_many_password_checks",
} as const;

/** The codes a login form has to expect once its request reached the login. */
export type LoginProblemCode =
	| typeof UNREADABLE_CREDENTIALS_CODE
	| (typeof REFUSED_LOGIN_CODES)[keyof typeof REFUSED_LOGIN_CODES];
