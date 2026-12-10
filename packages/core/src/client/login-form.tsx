import {
	Button,
	Card,
	CardContent,
	CardDescription,
	CardHeader,
	CardTitle,
	Input,
	Label,
	useMessages,
} from "@workbench/ui";
import { type FormEvent, useId, useState } from "react";
import { SHELL_MESSAGES } from "./messages.ts";
import {
	logIn,
	type RefusedLogin,
	reportDefect,
	type Session,
} from "./session.ts";

const REFUSAL_MESSAGES = {
	invalid_input: "invalidLoginInput",
	invalid_credentials: "invalidCredentials",
	throttled: "loginThrottled",
	failed: "loginFailed",
} as const satisfies Record<RefusedLogin, keyof typeof SHELL_MESSAGES.en>;

type LoginAttempt =
	| { readonly kind: "idle" }
	| { readonly kind: "pending" }
	| { readonly kind: "refused"; readonly reason: RefusedLogin };

const NO_ATTEMPT: LoginAttempt = { kind: "idle" };

const PENDING_ATTEMPT: LoginAttempt = { kind: "pending" };

export function LoginForm({
	onLoggedIn,
}: {
	readonly onLoggedIn: (session: Session) => void;
}) {
	const messages = useMessages(SHELL_MESSAGES);
	const [attempt, setAttempt] = useState(NO_ATTEMPT);
	const nameId = useId();
	const passwordId = useId();

	const submit = async (event: FormEvent<HTMLFormElement>) => {
		event.preventDefault();
		const form = new FormData(event.currentTarget);
		setAttempt(PENDING_ATTEMPT);
		const result = await logIn(
			String(form.get("name") ?? ""),
			String(form.get("password") ?? ""),
		).catch((error: unknown) => {
			reportDefect(error, reportError);
			return { loggedIn: false, reason: "failed" } as const;
		});
		if (!result.loggedIn) {
			setAttempt({ kind: "refused", reason: result.reason });
			return;
		}
		setAttempt(NO_ATTEMPT);
		onLoggedIn(result.session);
	};

	return (
		<main className="flex min-h-screen items-center justify-center p-4">
			<Card className="w-full max-w-sm">
				<CardHeader>
					<CardTitle>{messages.loginTitle}</CardTitle>
					<CardDescription>{messages.loginDescription}</CardDescription>
				</CardHeader>
				<CardContent>
					<form className="grid gap-4" onSubmit={(event) => void submit(event)}>
						<div className="grid gap-2">
							<Label htmlFor={nameId}>{messages.name}</Label>
							<Input id={nameId} name="name" autoComplete="username" required />
						</div>
						<div className="grid gap-2">
							<Label htmlFor={passwordId}>{messages.password}</Label>
							<Input
								id={passwordId}
								name="password"
								type="password"
								autoComplete="current-password"
								required
							/>
						</div>
						<p role="alert" className="min-h-5 text-destructive text-sm">
							{attempt.kind === "refused"
								? messages[REFUSAL_MESSAGES[attempt.reason]]
								: ""}
						</p>
						<Button type="submit" disabled={attempt.kind === "pending"}>
							{attempt.kind === "pending" ? messages.loggingIn : messages.logIn}
						</Button>
					</form>
				</CardContent>
			</Card>
		</main>
	);
}
