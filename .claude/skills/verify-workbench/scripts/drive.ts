#!/usr/bin/env bun
/**
 * Drive one journey of the feature map in a real browser at mobile (390), tablet (768) and desktop (1440)
 * (or any other ui-kit viewport named in --viewports, such as reflow at 320 px),
 * with screenshots after every step, an ARIA snapshot per step, a Playwright video per viewport and a
 * result.json with every proof that held or failed.
 *
 *   bun drive.ts <run-id> <journey> [--viewports mobile,tablet,desktop]
 *
 * <journey> is a file name in journeys/ without extension. Exit code 1 if any proof failed.
 * Evidence goes to $VERIFY_EVIDENCE_DIR (default ~/.local/state/verify-workbench/evidence)/<run-id>/<journey>/<viewport>/
 * and outlives cleanup.sh. Capture, browser launch and viewports come from the ui-kit.
 */
import {
	copyFileSync,
	existsSync,
	mkdirSync,
	readdirSync,
	readFileSync,
	renameSync,
	writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { SQL } from "bun";
import {
	launch,
	REQUIRED_VIEWPORTS,
	VIEWPORTS,
	type ViewportName,
	waitUntilReady,
} from "/home/s3m/.t3/orchestrator/tools/ui-kit/lib.ts";

type Browser = Awaited<ReturnType<typeof launch>>;
type Context = Awaited<ReturnType<Browser["newContext"]>>;
export type Page = Awaited<ReturnType<Context["newPage"]>>;
export type Locator = ReturnType<Page["locator"]>;

export type RunState = {
	readonly RUN_ID: string;
	readonly RUN_DIR: string;
	readonly URL: string;
	readonly DATABASE_URL: string;
	readonly ADMIN_NAME: string;
	readonly ADMIN_ID: string;
	readonly WORKSPACE_ID: string;
	readonly SERVER_LOG: string;
	readonly PASSWORD_FILE: string;
};

export type Proof = {
	readonly description: string;
	readonly ok: boolean;
	readonly error?: string;
};

/** What a journey gets: the page and the evidence helpers for one viewport. */
export type Harness = {
	readonly page: Page;
	readonly context: Context;
	readonly viewport: ViewportName;
	readonly state: RunState;
	readonly adminPassword: string;
	/** Screenshot `NN-<name>.png` and ARIA snapshot `NN-<name>.aria.txt` of the whole page. */
	capture(name: string): Promise<void>;
	/** The same for `tab`, a second page of the same context (a tab kept open while `page` does something else). */
	captureTab(tab: Page, name: string): Promise<void>;
	/**
	 * Hold or fail: runs `assertion` until it stops throwing (at most 10 s) and records the result.
	 * A failed proof captures the page and ends the journey for this viewport.
	 */
	proves(description: string, assertion: () => Promise<void>): Promise<void>;
	/** Record something noticed that is no proof either way (layout quirk, limit of the harness); it lands in result.json. */
	observe(text: string): void;
	/** Read-only SQL against the run's database. */
	query(statement: string): Promise<readonly Record<string, unknown>[]>;
};

export type Journey = {
	readonly title: string;
	/** `admin`: start with a fresh admin session (signed in through the form per viewport, so a journey that signs out cannot break the next one); `none`: start anonymous. */
	readonly session: "admin" | "none";
	run(harness: Harness): Promise<void>;
};

const PROOF_TIMEOUT_MS = 10_000;
const PROOF_INTERVAL_MS = 250;
const VIDEO_SIZE_FALLBACK = { width: 1440, height: 900 };
const TOUCH_VIEWPORTS: readonly ViewportName[] = [
	"mobile",
	"tablet",
	"tablet-landscape",
];
const STATE_LINE = /^([A-Z_]+)=(.*)$/;

function readState(runId: string): RunState {
	const values = new Map<string, string>();
	const text = readFileSync(`/tmp/verify-workbench/${runId}/state.env`, "utf8");
	for (const line of text.split("\n")) {
		const match = STATE_LINE.exec(line);
		if (match?.[1] !== undefined && match[2] !== undefined)
			values.set(match[1], match[2]);
	}
	const need = (key: string): string => {
		const value = values.get(key);
		if (value === undefined)
			throw new Error(`state.env of run ${runId} has no ${key}`);
		return value;
	};
	return {
		RUN_ID: need("RUN_ID"),
		RUN_DIR: need("RUN_DIR"),
		URL: need("URL"),
		DATABASE_URL: need("DATABASE_URL"),
		ADMIN_NAME: need("ADMIN_NAME"),
		ADMIN_ID: need("ADMIN_ID"),
		WORKSPACE_ID: need("WORKSPACE_ID"),
		SERVER_LOG: need("SERVER_LOG"),
		PASSWORD_FILE: need("PASSWORD_FILE"),
	};
}

type ViewportResult = {
	readonly proofs: readonly Proof[];
	readonly observations: readonly string[];
};

function pad(index: number): string {
	return String(index).padStart(2, "0");
}

function describeError(error: unknown): string {
	return error instanceof Error
		? error.message.split("\n").slice(0, 6).join("\n")
		: String(error);
}

type ViewportRun = {
	readonly browser: Browser;
	readonly journey: Journey;
	readonly viewport: ViewportName;
	readonly state: RunState;
	readonly directory: string;
};

/** Signs the admin in through the real form in a throwaway context and returns the resulting cookies. */
async function adminSession(browser: Browser, state: RunState) {
	const context = await browser.newContext({ locale: "de-DE" });
	try {
		const page = await context.newPage();
		await page.goto(state.URL);
		await page.getByLabel("Name").fill(state.ADMIN_NAME);
		await page
			.getByLabel("Passwort")
			.fill(readFileSync(state.PASSWORD_FILE, "utf8").trim());
		await page.getByRole("button", { name: "Anmelden" }).click();
		await page
			.getByRole("navigation", { name: "Navigation" })
			.waitFor({ timeout: PROOF_TIMEOUT_MS });
		return await context.storageState();
	} finally {
		await context.close();
	}
}

async function runViewport({
	browser,
	journey,
	viewport,
	state,
	directory,
}: ViewportRun): Promise<ViewportResult> {
	mkdirSync(directory, { recursive: true });
	const videoDirectory = join(directory, ".video");
	const size = VIEWPORTS[viewport] ?? VIDEO_SIZE_FALLBACK;
	const context = await browser.newContext({
		viewport: size,
		deviceScaleFactor: TOUCH_VIEWPORTS.includes(viewport) ? 2 : 1,
		isMobile: viewport === "mobile",
		hasTouch: TOUCH_VIEWPORTS.includes(viewport),
		locale: "de-DE",
		reducedMotion: "reduce",
		recordVideo: { dir: videoDirectory, size },
		...(journey.session === "admin"
			? { storageState: await adminSession(browser, state) }
			: {}),
	});
	const page = await context.newPage();
	const adminPassword = readFileSync(state.PASSWORD_FILE, "utf8").trim();
	const database = new SQL(state.DATABASE_URL);
	const proofs: Proof[] = [];
	const observations: string[] = [];
	let captures = 0;

	const captureOf = async (shown: Page, name: string): Promise<void> => {
		captures += 1;
		const base = join(directory, `${pad(captures)}-${name}`);
		await waitUntilReady(shown, {
			name,
			target: shown.url(),
			allowError: true,
		});
		await shown.screenshot({ path: `${base}.png` });
		writeFileSync(
			`${base}.aria.txt`,
			`${await shown.locator("body").ariaSnapshot()}\n`,
		);
	};
	const capture = (name: string): Promise<void> => captureOf(page, name);

	const harness: Harness = {
		page,
		context,
		viewport,
		state,
		adminPassword,
		capture,
		captureTab: captureOf,
		observe: (text) => {
			observations.push(text);
		},
		query: async (statement) => {
			const rows: readonly Record<string, unknown>[] =
				await database.unsafe(statement);
			return rows;
		},
		proves: async (description, assertion) => {
			const deadline = Date.now() + PROOF_TIMEOUT_MS;
			for (;;) {
				try {
					await assertion();
					proofs.push({ description, ok: true });
					return;
				} catch (error) {
					if (Date.now() >= deadline) {
						proofs.push({
							description,
							ok: false,
							error: describeError(error),
						});
						await capture("failed").catch(() => undefined);
						throw new Error(`proof failed: ${description}`, { cause: error });
					}
					await page.waitForTimeout(PROOF_INTERVAL_MS);
				}
			}
		},
	};

	try {
		await journey.run(harness);
	} catch (error) {
		if (!proofs.some((proof) => !proof.ok)) {
			proofs.push({
				description: "journey ran to its end",
				ok: false,
				error: describeError(error),
			});
			await capture("failed").catch(() => undefined);
		}
	} finally {
		await database.close();
		await context.close();
	}
	// The first page's video is the journey; a second tab a journey opened gets its own file next to it.
	const journeyVideo = await page
		.video()
		?.path()
		.catch(() => undefined);
	let tabs = 0;
	for (const file of readdirSync(videoDirectory).filter((name) =>
		name.endsWith(".webm"),
	)) {
		const isJourney =
			journeyVideo === undefined || join(videoDirectory, file) === journeyVideo;
		if (!isJourney) tabs += 1;
		renameSync(
			join(videoDirectory, file),
			join(directory, isJourney ? "journey.webm" : `tab-${tabs + 1}.webm`),
		);
	}
	return { proofs, observations };
}

function isViewportName(name: string): name is ViewportName {
	return Object.hasOwn(VIEWPORTS, name);
}

async function main(): Promise<number> {
	const { values, positionals } = (await import("node:util")).parseArgs({
		args: Bun.argv.slice(2),
		options: { viewports: { type: "string" } },
		allowPositionals: true,
	});
	const [runId, journeyName] = positionals;
	if (runId === undefined || journeyName === undefined) {
		process.stderr.write(
			"usage: drive.ts <run-id> <journey> [--viewports mobile,tablet,desktop,reflow]\n",
		);
		return 2;
	}
	const requested = values.viewports?.split(",") ?? REQUIRED_VIEWPORTS;
	const named = requested.filter(isViewportName);
	if (named.length < requested.length) {
		process.stderr.write(
			`unknown viewport in ${requested.join(",")} (known: ${Object.keys(VIEWPORTS).join(", ")})\n`,
		);
		return 2;
	}
	// Required viewports first, then extra ones such as `reflow` (320 px) in the given order.
	const viewports = [
		...REQUIRED_VIEWPORTS.filter((name) => named.includes(name)),
		...named.filter((name) => !REQUIRED_VIEWPORTS.includes(name)),
	];
	const state = readState(runId);
	const journey: Journey = (await import(`./journeys/${journeyName}.ts`))
		.default;
	const evidenceRoot =
		process.env.VERIFY_EVIDENCE_DIR ??
		join(homedir(), ".local/state/verify-workbench/evidence");
	const base = join(evidenceRoot, runId, journeyName);

	const browser = await launch();
	let failed = false;
	try {
		for (const viewport of viewports) {
			const directory = join(base, viewport);
			const { proofs, observations } = await runViewport({
				browser,
				journey,
				viewport,
				state,
				directory,
			});
			const passed = proofs.every((proof) => proof.ok);
			failed = failed || !passed;
			writeFileSync(
				join(directory, "result.json"),
				`${JSON.stringify({ journey: journeyName, title: journey.title, viewport, passed, proofs, observations }, null, "\t")}\n`,
			);
			process.stdout.write(
				`${passed ? "PASS" : "FAIL"} ${journeyName} ${viewport} (${proofs.length} proofs) -> ${directory}\n`,
			);
			for (const text of observations) process.stdout.write(`  note ${text}\n`);
			for (const proof of proofs) {
				process.stdout.write(
					`  ${proof.ok ? "ok  " : "FAIL"} ${proof.description}${proof.error ? `\n       ${proof.error}` : ""}\n`,
				);
			}
		}
	} finally {
		await browser.close();
		mkdirSync(base, { recursive: true });
		copyFileSync(state.SERVER_LOG, join(base, "server.log"));
		const workerLog = join(state.RUN_DIR, "worker.log");
		if (existsSync(workerLog))
			copyFileSync(workerLog, join(base, "worker.log"));
	}
	return failed ? 1 : 0;
}

if (import.meta.main) process.exit(await main());
