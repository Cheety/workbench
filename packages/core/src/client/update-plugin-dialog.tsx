import { Button } from "@workbench/ui";
import { type RefObject, useId } from "react";
import { filled, type ShellMessages } from "./messages.ts";
import type { OfferedUpdate } from "./plugin-administration-api.ts";

export type UpdatePluginDialogProps = {
	readonly dialog: RefObject<HTMLDialogElement | null>;
	readonly update: OfferedUpdate | null;
	readonly messages: ShellMessages;
	readonly onConfirm: (update: OfferedUpdate) => void;
};

export function UpdatePluginDialog({
	dialog,
	update,
	messages,
	onConfirm,
}: UpdatePluginDialogProps) {
	const headingId = useId();
	const noticeId = useId();
	return (
		<dialog
			ref={dialog}
			aria-labelledby={headingId}
			aria-describedby={noticeId}
			className="m-auto w-[min(36rem,95vw)] rounded-lg border bg-background p-4 text-foreground text-sm shadow-lg backdrop:bg-black/40"
		>
			{update === null ? null : (
				<form
					method="dialog"
					className="grid gap-3"
					onSubmit={() => onConfirm(update)}
				>
					<h2 id={headingId} className="font-semibold">
						{filled(messages.confirmUpdate, { plugin: update.plugin })}
					</h2>
					<dl className="grid grid-cols-[auto_1fr] gap-x-4 gap-y-1">
						<dt>{messages.pluginInstalledVersion}</dt>
						<dd>{update.version}</dd>
						<dt>{messages.pluginVersion}</dt>
						<dd>{update.availableUpdate.version}</dd>
						<dt>{messages.pluginDigest}</dt>
						<dd className="break-all font-mono">
							{update.availableUpdate.digest}
						</dd>
					</dl>
					<p>{messages.pluginUpdateSnapshotNotice}</p>
					<p id={noticeId} className="font-semibold">
						{messages.pluginFullAccessNotice}
					</p>
					<div className="flex flex-wrap justify-end gap-2">
						<Button
							type="button"
							variant="outline"
							onClick={() => dialog.current?.close()}
						>
							{messages.cancelUpdate}
						</Button>
						<Button type="submit">{messages.confirmUpdatePlugin}</Button>
					</div>
				</form>
			)}
		</dialog>
	);
}
