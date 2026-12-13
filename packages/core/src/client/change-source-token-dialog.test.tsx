import { describe, expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import {
	ChangeSourceTokenDialog,
	ENTERING_SOURCE_TOKEN,
	type SourceTokenCheck,
	type SourceTokenDialogEvent,
	type SourceTokenDialogState,
	sourceTokenDialogAfter,
	sourceTokenErrorText,
} from "./change-source-token-dialog.tsx";
import { SHELL_MESSAGES } from "./messages.ts";
import type { Source } from "./plugin-administration-api.ts";

const ACME: Source = {
	publisher: "acme",
	url: "https://forge.acme.example/plugins/workbench-source.json",
	hasToken: true,
	plugins: [],
};

function markupOf(source: Source): string {
	return renderToStaticMarkup(
		<ChangeSourceTokenDialog
			dialog={{ current: null }}
			source={source}
			messages={SHELL_MESSAGES.en}
			onConfirm={async () => ({ kind: "changed" })}
		/>,
	);
}

function textOf(source: Source): string {
	return markupOf(source)
		.replaceAll(/<[^>]+>/g, " ")
		.replaceAll(/\s+/g, " ");
}

describe("the dialog that changes the token of a source", () => {
	test("changes the token of a private source", () => {
		expect(textOf(ACME)).toContain("Change the token of the source acme");
	});

	test("sets a token for a public source", () => {
		expect(textOf({ ...ACME, hasToken: false })).toContain(
			"Set a token for the source acme",
		);
	});

	test("asks for the token in a password field that no saved password fills in", () => {
		const tokenField = /<input[^>]*name="token"[^>]*>/.exec(
			markupOf(ACME),
		)?.[0];

		expect([
			tokenField?.includes('type="password"'),
			tokenField?.includes('autoComplete="new-password"'),
		]).toEqual([true, true]);
	});

	test("shows why the source rejected the new token", () => {
		const check: SourceTokenCheck = { publisher: "acme" };
		const checking = sourceTokenDialogAfter(ENTERING_SOURCE_TOKEN, {
			kind: "checkStarted",
			check,
		});

		const failed = sourceTokenDialogAfter(checking, {
			kind: "checkFailed",
			check,
			problemCode: "core.source_not_served",
		});

		expect(sourceTokenErrorText(failed, SHELL_MESSAGES.en)).toBe(
			SHELL_MESSAGES.en.sourceTokenRejected,
		);
	});

	test("ignores the answer to a check the user closed the dialog on", () => {
		const check: SourceTokenCheck = { publisher: "acme" };
		const events: readonly SourceTokenDialogEvent[] = [
			{ kind: "checkStarted", check },
			{ kind: "dialogClosed" },
			{ kind: "checkFailed", check, problemCode: null },
		];

		const closed = events.reduce<SourceTokenDialogState>(
			sourceTokenDialogAfter,
			ENTERING_SOURCE_TOKEN,
		);

		expect(closed).toEqual(ENTERING_SOURCE_TOKEN);
	});
});
