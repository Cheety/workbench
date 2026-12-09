import type { ShellView } from "@workbench/sdk/client";
import { LocaleProvider } from "@workbench/ui";
import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { isRecord } from "../../is-record.ts";
import type {
	ArrangedRegions,
	SavedRegions,
} from "../docking/docking-layout.ts";
import { DockingProvider, useDockingLayout } from "../docking/region-dock.tsx";

const VIEWS: readonly ShellView[] = [
	{
		id: "acme/sample.overview",
		title: "Overview",
		component: () => <p>Overview of the plugin</p>,
		regions: ["main"],
	},
];

const reports = document.documentElement.dataset;
reports.layoutReports = "0";

function report(arranged: ArrangedRegions): void {
	reports.layoutReports = String(Number(reports.layoutReports) + 1);
	reports.reportedLayout = JSON.stringify(arranged);
}

function savedOf(search: string): SavedRegions | null {
	const saved = new URLSearchParams(search).get("saved");
	if (saved === null) return null;
	const parsed: unknown = JSON.parse(saved);
	if (!isRecord(parsed)) throw new Error("the saved layout is no record");
	return parsed;
}

const SAVED = savedOf(window.location.search);

function DockedMain() {
	const { docking, layout } = useDockingLayout({
		views: VIEWS,
		saved: SAVED,
		onChange: report,
	});
	return (
		<DockingProvider docking={docking}>
			<layout.Region region="main" />
		</DockingProvider>
	);
}

const root = document.getElementById("root");
if (root === null) throw new Error("the page has no root");
createRoot(root).render(
	<StrictMode>
		<LocaleProvider locale="en">
			<DockedMain />
		</LocaleProvider>
	</StrictMode>,
);
