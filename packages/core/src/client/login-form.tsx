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
import { logIn, type RefusedLogin, type Session } from "./session.ts";

const REFUSAL_MESSAGES = {
	invalid_input: "invalidLoginInput",
	invalid_credentials: "invalidCredentials",
	throttled: "loginThrottled",
	failed: "loginFailed",
} as const satisfies Record<RefusedLogin, keyof typeof SHELL_MESSAGES.en>;

export function LoginForm({
	onLoggedIn,
}: {
	readonly onLoggedIn: (session: Session) => void;
}) {
	const messages = useMessages(SHELL_MESSAGES);
	const [refusal, setRefusal] = useState<RefusedLogin | null>(null);
	const [isPending, setPending] = useState(false);
	const nameId = useId();
	const passwordId = useId();

	const submit = async (event: FormEvent<HTMLFormElement>) => {
		event.preventDefault();
		const form = new FormData(event.currentTarget);
		setPending(true);
		const result = await logIn(
			String(form.get("name") ?? ""),
			String(form.get("password") ?? ""),
		).catch(() => ({ loggedIn: false, reason: "failed" }) as const);
		setPending(false);
		if (result.loggedIn) onLoggedIn(result.session);
		else setRefusal(result.reason);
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
							{refusal === null ? "" : messages[REFUSAL_MESSAGES[refusal]]}
						</p>
						<Button type="submit" disabled={isPending}>
							{isPending ? messages.loggingIn : messages.logIn}
						</Button>
					</form>
				</CardContent>
			</Card>
		</main>
	);
}
