import { Button } from "@workbench/ui";
import { type RefObject, useId } from "react";
import { filled, type ShellMessages } from "./messages.ts";
import type { AvailablePlugin } from "./plugin-administration-api.ts";

export type OfferedPlugin = AvailablePlugin & { readonly digest: string };

export type InstallPluginDialogProps = {
	readonly dialog: RefObject<HTMLDialogElement | null>;
	readonly plugin: OfferedPlugin | null;
	readonly messages: ShellMessages;
	readonly onConfirm: (plugin: OfferedPlugin) => void;
};

/** Asks the instance admin to confirm publisher, version and digest of a plugin, and that it sees all data of the instance. */
export function InstallPluginDialog({
	dialog,
	plugin,
	messages,
	onConfirm,
}: InstallPluginDialogProps) {
	const headingId = useId();
	const noticeId = useId();
	return (
		<dialog
			ref={dialog}
			aria-labelledby={headingId}
			aria-describedby={noticeId}
			className="m-auto w-[min(36rem,95vw)] rounded-lg border bg-background p-4 text-foreground text-sm shadow-lg backdrop:bg-black/40"
		>
			{plugin === null ? null : (
				<form
					method="dialog"
					className="grid gap-3"
					onSubmit={() => onConfirm(plugin)}
				>
					<h2 id={headingId} className="font-semibold">
						{filled(messages.confirmInstallation, { plugin: plugin.plugin })}
					</h2>
					<dl className="grid grid-cols-[auto_1fr] gap-x-4 gap-y-1">
						<dt>{messages.pluginPublisher}</dt>
						<dd>{plugin.publisher}</dd>
						<dt>{messages.pluginName}</dt>
						<dd>{plugin.name}</dd>
						<dt>{messages.pluginVersion}</dt>
						<dd>{plugin.version}</dd>
						<dt>{messages.pluginDigest}</dt>
						<dd className="break-all font-mono">{plugin.digest}</dd>
					</dl>
					<p id={noticeId} className="font-semibold">
						{messages.pluginFullAccessNotice}
					</p>
					<div className="flex flex-wrap justify-end gap-2">
						<Button
							type="button"
							variant="outline"
							onClick={() => dialog.current?.close()}
						>
							{messages.cancelInstallation}
						</Button>
						<Button type="submit">{messages.confirmInstallPlugin}</Button>
					</div>
				</form>
			)}
		</dialog>
	);
}
