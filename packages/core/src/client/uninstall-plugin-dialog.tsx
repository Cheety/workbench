import { Button } from "@workbench/ui";
import { type RefObject, useId, useState } from "react";
import { filled, type ShellMessages } from "./messages.ts";
import type {
	DataChoice,
	UninstallationPreview,
} from "./plugin-administration-api.ts";

export type UninstallPluginDialogProps = {
	readonly dialog: RefObject<HTMLDialogElement | null>;
	readonly preview: UninstallationPreview | null;
	readonly messages: ShellMessages;
	readonly onConfirm: (plugin: string, data: DataChoice) => void;
};

export function UninstallPluginDialog({
	dialog,
	preview,
	messages,
	onConfirm,
}: UninstallPluginDialogProps) {
	const headingId = useId();
	return (
		<dialog
			ref={dialog}
			aria-labelledby={headingId}
			className="m-auto w-[min(36rem,95vw)] rounded-lg border bg-background p-4 text-foreground text-sm shadow-lg backdrop:bg-black/40"
		>
			{preview === null ? null : (
				<UninstallationForm
					key={preview.plugin}
					headingId={headingId}
					preview={preview}
					messages={messages}
					onCancel={() => dialog.current?.close()}
					onConfirm={onConfirm}
				/>
			)}
		</dialog>
	);
}

function UninstallationForm({
	headingId,
	preview,
	messages,
	onCancel,
	onConfirm,
}: {
	readonly headingId: string;
	readonly preview: UninstallationPreview;
	readonly messages: ShellMessages;
	readonly onCancel: () => void;
	readonly onConfirm: (plugin: string, data: DataChoice) => void;
}) {
	const [data, setData] = useState<DataChoice>("keep");
	const isRequired = preview.requiredBy.length > 0;
	return (
		<form
			method="dialog"
			className="grid gap-3"
			onSubmit={() => onConfirm(preview.plugin, data)}
		>
			<h2 id={headingId} className="font-semibold">
				{filled(messages.confirmUninstallation, { plugin: preview.plugin })}
			</h2>
			<dl className="grid grid-cols-[auto_1fr] gap-x-4 gap-y-1">
				<dt>{messages.pluginVersion}</dt>
				<dd>{preview.version}</dd>
				<dt>{messages.pluginDigest}</dt>
				<dd className="break-all font-mono">{preview.digest}</dd>
			</dl>
			{isRequired ? (
				<p className="font-semibold">
					{filled(messages.pluginRequiredBy, {
						plugin: preview.plugin,
						plugins: preview.requiredBy.join(", "),
					})}
				</p>
			) : (
				<fieldset className="grid gap-2">
					<legend className="font-semibold">{messages.pluginData}</legend>
					<DataOption
						choice="keep"
						checked={data === "keep"}
						label={messages.keepPluginData}
						hint={filled(messages.keepPluginDataHint, {
							plugin: preview.plugin,
						})}
						onChoose={setData}
					/>
					<DataOption
						choice="delete"
						checked={data === "delete"}
						label={messages.deletePluginData}
						hint={filled(messages.deletePluginDataHint, {
							links: String(preview.foreignLinks),
						})}
						onChoose={setData}
					/>
				</fieldset>
			)}
			<div className="flex flex-wrap justify-end gap-2">
				<Button type="button" variant="outline" onClick={onCancel}>
					{messages.cancelUninstallation}
				</Button>
				{isRequired ? null : (
					<Button type="submit">{messages.confirmUninstallPlugin}</Button>
				)}
			</div>
		</form>
	);
}

function DataOption({
	choice,
	checked,
	label,
	hint,
	onChoose,
}: {
	readonly choice: DataChoice;
	readonly checked: boolean;
	readonly label: string;
	readonly hint: string;
	readonly onChoose: (choice: DataChoice) => void;
}) {
	const hintId = useId();
	return (
		<label className="grid grid-cols-[auto_1fr] items-start gap-x-2">
			<input
				type="radio"
				name="data"
				value={choice}
				checked={checked}
				aria-describedby={hintId}
				onChange={() => onChoose(choice)}
				className="mt-1"
			/>
			<span>{label}</span>
			<span id={hintId} className="col-start-2 text-muted-foreground">
				{hint}
			</span>
		</label>
	);
}
