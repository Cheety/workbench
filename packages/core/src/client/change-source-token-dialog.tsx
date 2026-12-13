import { Button, Input, Label } from "@workbench/ui";
import { type FormEvent, type RefObject, useId, useRef, useState } from "react";
import { flushSync } from "react-dom";
import { filled, type ShellMessages } from "./messages.ts";
import type { Source } from "./plugin-administration-api.ts";
import { changeSourceTokenProblemText } from "./source-problems.ts";
import { FieldErrorIcon, PendingSpinner } from "./source-symbols.tsx";
import {
	isSourceToken,
	MAX_SOURCE_TOKEN_LENGTH,
	takeSourceToken,
} from "./source-token.ts";

/** How the instance answered a new token; a failure keeps the current one. */
export type SourceTokenAnswer =
	| { readonly kind: "changed" }
	| { readonly kind: "failed"; readonly problemCode: string | null };

/** One submitted token, told apart from later ones by identity. */
export type SourceTokenCheck = { readonly publisher: string };

/**
 * Where the dialog stands. No state holds the token: it lives only in the
 * submit handler and the request.
 */
export type SourceTokenDialogState =
	| { readonly kind: "entering" }
	| { readonly kind: "checking"; readonly check: SourceTokenCheck }
	| { readonly kind: "failed"; readonly problemCode: string | null }
	| { readonly kind: "invalid" };

export type SourceTokenDialogEvent =
	| { readonly kind: "checkStarted"; readonly check: SourceTokenCheck }
	| {
			readonly kind: "checkFailed";
			readonly check: SourceTokenCheck;
			readonly problemCode: string | null;
	  }
	| { readonly kind: "tokenRefused" }
	| { readonly kind: "dialogClosed" };

export const ENTERING_SOURCE_TOKEN: SourceTokenDialogState = {
	kind: "entering",
};

/**
 * Whether `check` is the very one the dialog is checking. The answer to a
 * check the user has left by closing the dialog counts no longer.
 */
export function isCurrentCheck(
	state: SourceTokenDialogState,
	check: SourceTokenCheck,
): boolean {
	return state.kind === "checking" && state.check === check;
}

/** The state of the dialog after `event`; a failed check counts only while current. */
export function sourceTokenDialogAfter(
	state: SourceTokenDialogState,
	event: SourceTokenDialogEvent,
): SourceTokenDialogState {
	switch (event.kind) {
		case "checkStarted":
			return { kind: "checking", check: event.check };
		case "checkFailed":
			return isCurrentCheck(state, event.check)
				? { kind: "failed", problemCode: event.problemCode }
				: state;
		case "tokenRefused":
			return { kind: "invalid" };
		case "dialogClosed":
			return ENTERING_SOURCE_TOKEN;
	}
}

/** The error the dialog shows beside the token field, if any. */
export function sourceTokenErrorText(
	state: SourceTokenDialogState,
	messages: ShellMessages,
): string | null {
	switch (state.kind) {
		case "entering":
		case "checking":
			return null;
		case "failed":
			return changeSourceTokenProblemText(state.problemCode, messages);
		case "invalid":
			return messages.sourceTokenInvalid;
	}
}

export type ChangeSourceTokenDialogProps = {
	readonly dialog: RefObject<HTMLDialogElement | null>;
	readonly source: Source | null;
	readonly messages: ShellMessages;
	/** Checks and stores `token` for the source of `publisher`; never rejects. */
	readonly onConfirm: (
		publisher: string,
		token: string,
	) => Promise<SourceTokenAnswer>;
};

export function ChangeSourceTokenDialog({
	dialog,
	source,
	messages,
	onConfirm,
}: ChangeSourceTokenDialogProps) {
	const headingId = useId();
	const explainedId = useId();
	const [state, setState] = useState(ENTERING_SOURCE_TOKEN);
	// Answers arrive after the form that sent them may be gone; they ask the
	// state of now, not the one their form rendered with.
	const latest = useRef(ENTERING_SOURCE_TOKEN);
	const dispatch = (event: SourceTokenDialogEvent) => {
		latest.current = sourceTokenDialogAfter(latest.current, event);
		setState(latest.current);
	};
	const isCurrent = (check: SourceTokenCheck) =>
		isCurrentCheck(latest.current, check);
	return (
		<dialog
			ref={dialog}
			aria-labelledby={headingId}
			aria-describedby={explainedId}
			onClose={() => dispatch({ kind: "dialogClosed" })}
			className="m-auto max-h-[calc(100dvh-2rem)] w-[min(36rem,95vw)] overflow-y-auto rounded-lg border bg-background p-4 text-foreground text-sm shadow-lg backdrop:bg-black/40"
		>
			{source === null ? null : (
				<SourceTokenForm
					key={source.publisher}
					dialog={dialog}
					source={source}
					messages={messages}
					state={state}
					dispatch={dispatch}
					isCurrent={isCurrent}
					headingId={headingId}
					explainedId={explainedId}
					onConfirm={onConfirm}
				/>
			)}
		</dialog>
	);
}

function SourceTokenForm({
	dialog,
	source,
	messages,
	state,
	dispatch,
	isCurrent,
	headingId,
	explainedId,
	onConfirm,
}: {
	readonly dialog: RefObject<HTMLDialogElement | null>;
	readonly source: Source;
	readonly messages: ShellMessages;
	readonly state: SourceTokenDialogState;
	readonly dispatch: (event: SourceTokenDialogEvent) => void;
	readonly isCurrent: (check: SourceTokenCheck) => boolean;
	readonly headingId: string;
	readonly explainedId: string;
	readonly onConfirm: ChangeSourceTokenDialogProps["onConfirm"];
}) {
	const tokenId = useId();
	const hintId = useId();
	const errorId = useId();
	const tokenInput = useRef<HTMLInputElement>(null);
	const { publisher, hasToken } = source;
	const isChecking = state.kind === "checking";
	const error = sourceTokenErrorText(state, messages);

	const refocus = (event: SourceTokenDialogEvent) => {
		flushSync(() => dispatch(event));
		tokenInput.current?.focus();
	};

	const confirm = (event: FormEvent<HTMLFormElement>) => {
		event.preventDefault();
		if (isChecking) return;
		const token = takeSourceToken(tokenInput.current);
		if (token === null || !isSourceToken(token)) {
			refocus({ kind: "tokenRefused" });
			return;
		}
		const check: SourceTokenCheck = { publisher };
		dispatch({ kind: "checkStarted", check });
		void onConfirm(publisher, token).then((answer) => {
			if (answer.kind === "changed") {
				if (isCurrent(check)) dialog.current?.close();
				return;
			}
			refocus({ kind: "checkFailed", check, problemCode: answer.problemCode });
		});
	};

	return (
		<form className="grid gap-3" onSubmit={confirm} aria-busy={isChecking}>
			<h2 id={headingId} className="font-semibold">
				{filled(
					hasToken
						? messages.changeSourceTokenTitle
						: messages.setSourceTokenTitle,
					{ publisher },
				)}
			</h2>
			<p id={explainedId}>
				{hasToken
					? messages.changeSourceTokenExplained
					: messages.setSourceTokenExplained}
			</p>
			<div className="grid gap-1">
				<Label htmlFor={tokenId}>{messages.newSourceToken}</Label>
				<Input
					ref={tokenInput}
					id={tokenId}
					name="token"
					type="password"
					required
					autoFocus
					autoComplete="new-password"
					spellCheck={false}
					autoCapitalize="off"
					maxLength={MAX_SOURCE_TOKEN_LENGTH}
					readOnly={isChecking}
					aria-disabled={isChecking}
					aria-invalid={error !== null}
					aria-describedby={error === null ? hintId : `${errorId} ${hintId}`}
					className="read-only:opacity-50"
				/>
				<div role="alert" id={errorId}>
					{error === null ? null : (
						<p className="flex gap-1.5 text-destructive">
							<FieldErrorIcon />
							<span>{error}</span>
						</p>
					)}
				</div>
				<p id={hintId} className="text-muted-foreground">
					{messages.sourceTokenNeverShown}
				</p>
			</div>
			<p role="status" className="text-muted-foreground">
				{isChecking ? messages.sourceTokenCheckingStatus : ""}
			</p>
			<div className="flex flex-col-reverse gap-2 sm:flex-row sm:justify-end">
				<Button
					type="button"
					variant="outline"
					onClick={() => dialog.current?.close()}
				>
					{messages.cancelSourceToken}
				</Button>
				<Button
					type="submit"
					aria-disabled={isChecking}
					className="aria-disabled:opacity-50"
				>
					{isChecking ? (
						<>
							<PendingSpinner />
							{messages.sourceTokenChecking}
						</>
					) : (
						messages.confirmSourceToken
					)}
				</Button>
			</div>
		</form>
	);
}
