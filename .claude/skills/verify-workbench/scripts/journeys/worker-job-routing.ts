/**
 * Which process runs a job: a real main process next to a real Worker-Prozess (PROCESS_ROLE=worker), with the
 * fixture plugin `acme/reports` whose manifest suggests the Job-Klasse `heavy` (README "Worker-Prozesse",
 * ADR-0076). Both processes get the same lists, WORKER_JOB_CLASSES=heavy, once without and once with
 * MAIN_PLUGINS=acme/reports; the job records the PID that ran it, and each process logs `job completed`
 * (LOG_LEVEL=debug) in its own log. Last, a start with the same plugin in WORKER_PLUGINS and MAIN_PLUGINS is
 * refused for both roles.
 *
 * Needs a fresh run (acme/reports not installed) and `build-reports-source.sh <run-id>` before. Runs at desktop
 * only: it installs a plugin and restarts processes, which cannot repeat per viewport. Leaves acme/reports
 * active, so doctor.sh reports its plugin check as FAIL afterwards.
 */
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { Harness, Journey, Page } from "../drive.ts";

const PLUGIN = "acme/reports";
const VERSION = "0.1.0";
const JOB = `${PLUGIN}.buildReport`;
const OPERATION = `${PLUGIN}.requestReport`;
const JOB_CLASS = "heavy";
const OPEN_JOB_WAIT_MS = 5_000;
const REFUSAL_TIMEOUT_MS = 30_000;
const PROCESS_LISTS = [
	"WORKER_JOB_CLASSES",
	"WORKER_PLUGINS",
	"MAIN_PLUGINS",
	"LOG_LEVEL",
] as const;

type ProcessLists = Partial<Record<(typeof PROCESS_LISTS)[number], string>>;

const WITHOUT_MAIN_PLUGINS: ProcessLists = {
	WORKER_JOB_CLASSES: JOB_CLASS,
	LOG_LEVEL: "debug",
};
const WITH_MAIN_PLUGINS: ProcessLists = {
	...WITHOUT_MAIN_PLUGINS,
	MAIN_PLUGINS: PLUGIN,
};

/** The caller's environment with exactly `lists` among the process lists. */
function environmentWith(lists: ProcessLists): NodeJS.ProcessEnv {
	const environment = { ...process.env };
	for (const name of PROCESS_LISTS) delete environment[name];
	return { ...environment, ...lists };
}

function runScript(
	script: string,
	args: readonly string[],
	lists: ProcessLists,
): void {
	const path = join(import.meta.dir, "..", script);
	const result = spawnSync(path, args, {
		encoding: "utf8",
		env: environmentWith(lists),
	});
	if (result.status !== 0)
		throw new Error(
			`${script} ${args.join(" ")} failed: ${result.stderr || result.stdout}`,
		);
}

function restartMain(runId: string, lists: ProcessLists): void {
	runScript("restart.sh", [runId], lists);
}

function startWorker(runId: string, lists: ProcessLists): void {
	runScript("worker.sh", [runId, "start"], lists);
}

function stopWorker(runId: string): void {
	runScript("worker.sh", [runId, "stop"], {});
}

function pidOf(file: string): number {
	return Number(readFileSync(file, "utf8").trim());
}

function completedJobIds(log: string): string[] {
	if (!existsSync(log)) return [];
	const text = readFileSync(log, "utf8");
	return text
		.split("\n")
		.filter((line) => line.includes('"message":"job completed"'))
		.flatMap((line) => {
			const match = /"jobId":"([^"]+)"/.exec(line);
			return match?.[1] === undefined ? [] : [match[1]];
		});
}

function expectEqual(label: string, actual: unknown, expected: unknown): void {
	if (JSON.stringify(actual) !== JSON.stringify(expected))
		throw new Error(
			`${label}: ${JSON.stringify(actual)} (expected ${JSON.stringify(expected)})`,
		);
}

/** Serves the built source on 127.0.0.1. */
function startSource(runDirectory: string) {
	const root = join(runDirectory, "reports-source", VERSION);
	const server = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		fetch(request) {
			const path = new URL(request.url).pathname;
			if (path === "/workbench-source.json")
				return new Response(
					readFileSync(join(root, "workbench-source.json"), "utf8").replaceAll(
						"http://127.0.0.1:9/",
						`http://127.0.0.1:${server.port}/`,
					),
					{ headers: { "content-type": "application/json" } },
				);
			if (!path.endsWith(`-${VERSION}.tar.gz`) || path.includes(".."))
				return new Response("not found", { status: 404 });
			return new Response(Bun.file(join(root, path.slice(1))));
		},
	});
	return {
		url: `http://127.0.0.1:${server.port}/workbench-source.json`,
		stop: () => server.stop(true),
	};
}

async function openAdministration(page: Page, url: string): Promise<void> {
	await page.goto(`${url}?page=plugins`);
	await page
		.getByRole("table", { name: "Installierte Plugins" })
		.waitFor({ timeout: 15_000 });
}

async function jobIds(h: Harness): Promise<Set<string>> {
	const rows = await h.query(
		`SELECT id::text AS id FROM core.jobs WHERE name = '${JOB}'`,
	);
	return new Set(rows.map((row) => String(row.id)));
}

/** Calls the plugin's mutation through the HTTP API in the signed-in session; returns the new job's ID. */
async function requestReport(h: Harness): Promise<string> {
	const { page, state } = h;
	const before = await jobIds(h);
	const session = await page.request.get(`${state.URL}api/session`);
	const body: unknown = await session.json();
	if (
		typeof body !== "object" ||
		body === null ||
		!("csrfToken" in body) ||
		typeof body.csrfToken !== "string"
	)
		throw new Error("GET /api/session has no csrfToken");
	const { csrfToken } = body;
	const response = await page.request.post(
		`${state.URL}api/workspaces/${state.WORKSPACE_ID}/operations/${OPERATION}`,
		{ data: {}, headers: { "X-CSRF-Token": csrfToken } },
	);
	if (response.status() !== 200)
		throw new Error(
			`${OPERATION}: ${response.status()} ${await response.text()}`,
		);
	const added = [...(await jobIds(h))].filter((id) => !before.has(id));
	if (added.length !== 1)
		throw new Error(`expected one new ${JOB} job, found ${added.length}`);
	const [id] = added;
	if (id === undefined) throw new Error("no job id");
	return id;
}

async function builtByPid(h: Harness, jobId: string): Promise<number | null> {
	const [row] = await h.query(
		`SELECT built_by_pid FROM plugin_acme__reports.reports WHERE job_id = '${jobId}'`,
	);
	return row === undefined ? null : Number(row.built_by_pid);
}

async function jobState(h: Harness, jobId: string): Promise<string> {
	const [row] = await h.query(
		`SELECT state FROM core.jobs WHERE id = '${jobId}'`,
	);
	return String(row?.state);
}

type Processes = { readonly mainPid: number; readonly workerPid: number };

async function provesRanIn(
	h: Harness,
	jobId: string,
	where: "main" | "worker",
	{ mainPid, workerPid }: Processes,
): Promise<void> {
	const expectedPid = where === "main" ? mainPid : workerPid;
	const [ranLog, otherLog] =
		where === "main"
			? [h.state.SERVER_LOG, join(h.state.RUN_DIR, "worker.log")]
			: [join(h.state.RUN_DIR, "worker.log"), h.state.SERVER_LOG];
	await h.proves(
		`job ${jobId} ran in the ${where} process (pid ${expectedPid}): its row names that pid, core.jobs says completed`,
		async () => {
			expectEqual("built_by_pid", await builtByPid(h, jobId), expectedPid);
			expectEqual("state", await jobState(h, jobId), "completed");
		},
	);
	await h.proves(
		`job ${jobId}: 'job completed' in the ${where} log only`,
		async () => {
			expectEqual("in own log", completedJobIds(ranLog).includes(jobId), true);
			expectEqual(
				"in the other log",
				completedJobIds(otherLog).includes(jobId),
				false,
			);
		},
	);
}

/** Starts main.ts in the foreground with contested lists and returns how it ended. */
function startRefused(h: Harness, role: "main" | "worker") {
	const lists: ProcessLists = {
		WORKER_JOB_CLASSES: JOB_CLASS,
		WORKER_PLUGINS: PLUGIN,
		MAIN_PLUGINS: PLUGIN,
	};
	return spawnSync("bun", ["packages/core/src/main.ts"], {
		cwd: join(import.meta.dir, "..", "..", "..", "..", ".."),
		encoding: "utf8",
		timeout: REFUSAL_TIMEOUT_MS,
		env: {
			...environmentWith(lists),
			PROCESS_ROLE: role,
			DATABASE_URL: h.state.DATABASE_URL,
			SECRETS_KEY: "dmVyaWZ5LXNlY3JldHMta2V5LW9mLXdvcmtiZW5jaCE=",
			PORT: "0",
			CLIENT_DIRECTORY: join(h.state.RUN_DIR, "client"),
			BUILT_IN_SOURCES_DIRECTORY: join(h.state.RUN_DIR, "sources"),
			PLUGIN_CACHE_DIRECTORY: join(h.state.RUN_DIR, "refused-plugin-cache"),
		},
	});
}

const journey: Journey = {
	title:
		"Job eines Plugins aus MAIN_PLUGINS im Hauptprozess, Startfehler bei Konflikt",
	session: "admin",
	async run(h) {
		if (h.viewport !== "desktop") {
			h.observe(
				"worker-job-routing runs at desktop only: it installs a plugin and restarts processes once per run; mobile and tablet are not verified by this journey",
			);
			return;
		}
		const { page, state } = h;
		const runId = state.RUN_ID;
		const workerPidFile = join(state.RUN_DIR, "worker.pid");
		const serverPidFile = join(state.RUN_DIR, "server.pid");
		const source = startSource(state.RUN_DIR);
		try {
			await h.proves(`${PLUGIN} is not installed yet (fresh run)`, async () => {
				const rows = await h.query(
					"SELECT 1 FROM core.plugins WHERE publisher = 'acme' AND name = 'reports'",
				);
				expectEqual("rows", rows.length, 0);
			});

			// 1. Install and activate the fixture through the plugin administration.
			await openAdministration(page, state.URL);
			await page
				.getByRole("textbox", { name: "URL einer workbench-source.json" })
				.fill(source.url);
			await page.getByRole("button", { name: "Quelle hinzufügen" }).click();
			await page
				.getByRole("button", { name: `${PLUGIN} ${VERSION} installieren` })
				.click();
			await h.capture("install-dialog");
			await page
				.getByRole("button", { name: "Mit vollem Zugriff installieren" })
				.click();
			await page.getByRole("button", { name: `${PLUGIN} aktivieren` }).click();
			await h.proves(`${PLUGIN} is active after the restart`, async () => {
				await page
					.getByRole("row", {
						name: /acme reports 0\.1\.0 Aktiv nach dem Neustart/,
					})
					.waitFor({ timeout: 1000 });
			});
			await h.capture("installed");

			// 2. WORKER_JOB_CLASSES=heavy, no MAIN_PLUGINS: the worker runs the job.
			restartMain(runId, WITHOUT_MAIN_PLUGINS);
			startWorker(runId, WITHOUT_MAIN_PLUGINS);
			await h.proves(
				`${PLUGIN} suggests the Job-Klasse ${JOB_CLASS}`,
				async () => {
					const log = readFileSync(join(state.RUN_DIR, "worker.log"), "utf8");
					expectEqual(
						"worker jobShare names heavy",
						log.includes(`"jobClasses":["${JOB_CLASS}"]`),
						true,
					);
				},
			);
			const withoutMain: Processes = {
				mainPid: pidOf(serverPidFile),
				workerPid: pidOf(workerPidFile),
			};
			const inWorker = await requestReport(h);
			await provesRanIn(h, inWorker, "worker", withoutMain);

			// 3. Same lists, worker stopped: the main process leaves the job open.
			stopWorker(runId);
			const leftOpen = await requestReport(h);
			await Bun.sleep(OPEN_JOB_WAIT_MS);
			await h.proves(
				`without a worker, job ${leftOpen} stays open for ${OPEN_JOB_WAIT_MS / 1000} s (no MAIN_PLUGINS)`,
				async () => {
					expectEqual("built_by_pid", await builtByPid(h, leftOpen), null);
					expectEqual("state", await jobState(h, leftOpen), "pending");
				},
			);

			// 4. MAIN_PLUGINS=acme/reports for both: the main process takes the open job and every new one.
			restartMain(runId, WITH_MAIN_PLUGINS);
			startWorker(runId, WITH_MAIN_PLUGINS);
			const withMain: Processes = {
				mainPid: pidOf(serverPidFile),
				workerPid: pidOf(workerPidFile),
			};
			await provesRanIn(h, leftOpen, "main", withMain);
			const inMain = await requestReport(h);
			await provesRanIn(h, inMain, "main", withMain);

			// 5. Same lists, worker stopped: the main process still runs it.
			stopWorker(runId);
			const withoutWorker = await requestReport(h);
			await provesRanIn(h, withoutWorker, "main", withMain);
			await h.capture("after-jobs");

			// 6. Same plugin in WORKER_PLUGINS and MAIN_PLUGINS: neither role starts.
			for (const role of ["main", "worker"] as const) {
				const result = startRefused(h, role);
				const output = `${result.stdout}${result.stderr}`.trim();
				h.observe(`refused ${role} start, exit ${result.status}: ${output}`);
				await h.proves(
					`PROCESS_ROLE=${role} with ${PLUGIN} in WORKER_PLUGINS and MAIN_PLUGINS ends with exit code 1 and 'invalid configuration, not starting'`,
					async () => {
						expectEqual("exit code", result.status, 1);
						expectEqual(
							"log entry",
							result.stderr.includes(
								'"message":"invalid configuration, not starting"',
							),
							true,
						);
						expectEqual(
							"names MAIN_PLUGINS",
							result.stderr.includes(
								'"variable":"MAIN_PLUGINS","problem":"must not name a plugin that WORKER_PLUGINS names"',
							),
							true,
						);
						expectEqual(
							"started nothing",
							/"message":"(server started|worker started|instance started)"/.test(
								output,
							),
							false,
						);
					},
				);
			}
		} finally {
			source.stop();
			stopWorker(runId);
		}
	},
};

export default journey;
