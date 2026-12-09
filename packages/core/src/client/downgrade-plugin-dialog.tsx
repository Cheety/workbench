import { Button } from "@workbench/ui";
import { type RefObject, useId } from "react";
import { filled, type ShellMessages } from "./messages.ts";
import type { OfferedDowngrade } from "./plugin-administration-api.ts";

export type DowngradePluginDialogProps = {
	readonly dialog: RefObject<HTMLDialogElement | null>;
	readonly downgrade: OfferedDowngrade | null;
	readonly messages: ShellMessages;
	readonly onConfirm: (downgrade: OfferedDowngrade) => void;
};

const TAKEN_AT = new Intl.DateTimeFormat(undefined, {
	dateStyle: "medium",
	timeStyle: "short",
});

export function DowngradePluginDialog({
	dialog,
	downgrade,
	messages,
	onConfirm,
}: DowngradePluginDialogProps) {
	const headingId = useId();
	const noticeId = useId();
	return (
		<dialog
			ref={dialog}
			aria-labelledby={headingId}
			aria-describedby={noticeId}
			className="m-auto w-[min(36rem,95vw)] rounded-lg border bg-background p-4 text-foreground text-sm shadow-lg backdrop:bg-black/40"
		>
			{downgrade === null ? null : (
				<form
					method="dialog"
					className="grid gap-3"
					onSubmit={() => onConfirm(downgrade)}
				>
					<h2 id={headingId} className="font-semibold">
						{filled(messages.confirmDowngrade, {
							plugin: downgrade.plugin,
							version: downgrade.downgrade.version,
						})}
					</h2>
					<dl className="grid grid-cols-[auto_1fr] gap-x-4 gap-y-1">
						<dt>{messages.pluginInstalledVersion}</dt>
						<dd>{downgrade.version}</dd>
						<dt>{messages.pluginVersion}</dt>
						<dd>{downgrade.downgrade.version}</dd>
						<dt>{messages.pluginSnapshotTakenAt}</dt>
						<dd>
							<time dateTime={downgrade.downgrade.takenAt}>
								{TAKEN_AT.format(new Date(downgrade.downgrade.takenAt))}
							</time>
						</dd>
					</dl>
					<p id={noticeId} className="font-semibold">
						{messages.pluginDowngradeDataLossNotice}
					</p>
					<div className="flex flex-wrap justify-end gap-2">
						<Button
							type="button"
							variant="outline"
							onClick={() => dialog.current?.close()}
						>
							{messages.cancelDowngrade}
						</Button>
						<Button type="submit">{messages.confirmDowngradePlugin}</Button>
					</div>
				</form>
			)}
		</dialog>
	);
}
