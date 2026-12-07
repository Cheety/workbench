import { describe, expect, test } from "bun:test";
import { BuiltInSourceBuildError } from "./built-in-source-build.ts";
import { ClientBuildError } from "./client-build.ts";
import {
	type DevelopmentMode,
	startDevelopmentMode,
	stopInstanceProcess,
} from "./development-mode.ts";
import type { SetTimer } from "./hook-timeout.ts";
import { manualTimer } from "./testing/manual-timer.ts";
import { recordingLogger } from "./testing/recording-logger.ts";

const SETTLE_MS = 100;

const PACKAGES_DIRECTORY = "/workbench/packages";

const CLIENT_DIRECTORY = "/workbench/packages/core/dist/client";

const BUILT_IN_SOURCES_DIRECTORY = "/workbench/packages/core/dist/sources";

type HeldBuild = {
	readonly started: Promise<void>;
	readonly release: () => void;
};

type Workbench = {
	readonly steps: string[];
	readonly change: (path: string) => void;
	readonly settle: () => void;
	readonly advance: (ms: number) => void;
	readonly holdNextBuild: () => HeldBuild;
	readonly failBuildsWith: (problems: readonly string[]) => void;
	readonly crashNextBuildWith: (error: Error) => void;
	readonly crashNextInstanceStartWith: (error: Error) => void;
	readonly logEntries: readonly Record<string, unknown>[];
	readonly mode: DevelopmentMode;
};

async function startWorkbench(): Promise<Workbench> {
	const steps: string[] = [];
	const timers = new Map<
		number,
		{ readonly expire: () => void; readonly deadlineMs: number }
	>();
	let nextTimer = 0;
	let nowMs = 0;
	const setTimer: SetTimer = (expire, delayMs) => {
		expect(delayMs).toBe(SETTLE_MS);
		const id = nextTimer++;
		timers.set(id, { expire, deadlineMs: nowMs + delayMs });
		return () => timers.delete(id);
	};
	let onChange: (path: string) => void = () => {};
	let held:
		| { readonly start: () => void; readonly released: Promise<void> }
		| undefined;
	let failure: readonly string[] | undefined;
	let buildCrash: Error | undefined;
	let instanceStartCrash: Error | undefined;
	const { logger, entries } = recordingLogger();
	const mode = await startDevelopmentMode({
		packagesDirectory: PACKAGES_DIRECTORY,
		clientDirectory: CLIENT_DIRECTORY,
		builtInSourcesDirectory: BUILT_IN_SOURCES_DIRECTORY,
		watchPackages: (listener) => {
			onChange = listener;
			return () => {};
		},
		buildClient: async () => {
			steps.push("client built");
			const hold = held;
			held = undefined;
			hold?.start();
			await hold?.released;
			const crash = buildCrash;
			buildCrash = undefined;
			if (crash !== undefined) throw crash;
			if (failure !== undefined) throw new ClientBuildError(failure);
		},
		buildBuiltInSource: async () => {},
		startInstance: () => {
			const crash = instanceStartCrash;
			instanceStartCrash = undefined;
			if (crash !== undefined) throw crash;
			steps.push("instance started");
			return {
				stop: async () => {
					steps.push("instance stopped");
				},
			};
		},
		settle: { ms: SETTLE_MS, setTimer },
		logger,
	});
	return {
		steps,
		change: (path) => onChange(path),
		settle: () => {
			const expiring = [...timers.values()];
			timers.clear();
			for (const { expire } of expiring) expire();
		},
		advance: (ms) => {
			nowMs += ms;
			for (const [id, { expire, deadlineMs }] of timers)
				if (deadlineMs <= nowMs) {
					timers.delete(id);
					expire();
				}
		},
		holdNextBuild: () => {
			const started = Promise.withResolvers<void>();
			const released = Promise.withResolvers<void>();
			held = { start: started.resolve, released: released.promise };
			return { started: started.promise, release: released.resolve };
		},
		failBuildsWith: (problems) => {
			failure = problems;
		},
		crashNextBuildWith: (error) => {
			buildCrash = error;
		},
		crashNextInstanceStartWith: (error) => {
			instanceStartCrash = error;
		},
		logEntries: entries,
		mode,
	};
}

describe("starting the development mode", () => {
	test("builds the client before it starts the instance", async () => {
		const workbench = await startWorkbench();

		expect(workbench.steps).toEqual(["client built", "instance started"]);
	});

	test("starts the instance even when the client does not build, and logs why", async () => {
		const steps: string[] = [];
		const { logger, entries } = recordingLogger();

		await startDevelopmentMode({
			packagesDirectory: PACKAGES_DIRECTORY,
			clientDirectory: CLIENT_DIRECTORY,
			builtInSourcesDirectory: BUILT_IN_SOURCES_DIRECTORY,
			watchPackages: () => () => {},
			buildClient: async () => {
				throw new ClientBuildError(["index.tsx: unexpected end of file"]);
			},
			buildBuiltInSource: async () => {},
			startInstance: () => {
				steps.push("instance started");
				return { stop: async () => {} };
			},
			settle: { ms: SETTLE_MS, setTimer: () => () => {} },
			logger,
		});

		expect(steps).toEqual(["instance started"]);
		expect(entries).toContainEqual(
			expect.objectContaining({
				level: "error",
				message: "client build failed",
				problems: ["index.tsx: unexpected end of file"],
			}),
		);
	});

	test("builds the built-in source before it starts the instance", async () => {
		const steps: string[] = [];
		const { logger, entries } = recordingLogger();
		const builtInSourceBuild = Promise.withResolvers<void>();
		const builtInSourceBuildStarted = Promise.withResolvers<void>();
		const starting = startDevelopmentMode({
			packagesDirectory: PACKAGES_DIRECTORY,
			clientDirectory: CLIENT_DIRECTORY,
			builtInSourcesDirectory: BUILT_IN_SOURCES_DIRECTORY,
			watchPackages: () => () => {},
			buildClient: async () => {},
			buildBuiltInSource: async () => {
				builtInSourceBuildStarted.resolve();
				await builtInSourceBuild.promise;
				steps.push("built-in source built");
			},
			startInstance: () => {
				steps.push("instance started");
				return { stop: async () => {} };
			},
			settle: { ms: SETTLE_MS, setTimer: () => () => {} },
			logger,
		});
		await builtInSourceBuildStarted.promise;
		builtInSourceBuild.resolve();

		await starting;

		expect(steps).toEqual(["built-in source built", "instance started"]);
		expect(entries).toContainEqual(
			expect.objectContaining({
				level: "info",
				message: "built-in source built",
			}),
		);
	});

	test("starts the instance even when the built-in source does not build, and logs why", async () => {
		const steps: string[] = [];
		const { logger, entries } = recordingLogger();

		await startDevelopmentMode({
			packagesDirectory: PACKAGES_DIRECTORY,
			clientDirectory: CLIENT_DIRECTORY,
			builtInSourcesDirectory: BUILT_IN_SOURCES_DIRECTORY,
			watchPackages: () => () => {},
			buildClient: async () => {},
			buildBuiltInSource: async () => {
				throw new BuiltInSourceBuildError([
					"plugin-notes: the catalog is invalid",
				]);
			},
			startInstance: () => {
				steps.push("instance started");
				return { stop: async () => {} };
			},
			settle: { ms: SETTLE_MS, setTimer: () => () => {} },
			logger,
		});

		expect(steps).toEqual(["instance started"]);
		expect(entries).toContainEqual(
			expect.objectContaining({
				level: "error",
				message: "built-in source build failed",
				problems: ["plugin-notes: the catalog is invalid"],
			}),
		);
	});

	test("restarts the instance after it has started when a source file changes during the first build", async () => {
		const steps: string[] = [];
		const { logger, entries } = recordingLogger();
		const firstBuild = Promise.withResolvers<void>();
		let builds = 0;
		let onChange: (path: string) => void = () => {};
		let settle: () => void = () => {};
		const starting = startDevelopmentMode({
			packagesDirectory: PACKAGES_DIRECTORY,
			clientDirectory: CLIENT_DIRECTORY,
			builtInSourcesDirectory: BUILT_IN_SOURCES_DIRECTORY,
			watchPackages: (listener) => {
				onChange = listener;
				return () => {};
			},
			buildClient: async () => {
				builds++;
				steps.push("client built");
				if (builds === 1) await firstBuild.promise;
			},
			buildBuiltInSource: async () => {},
			startInstance: () => {
				steps.push("instance started");
				return {
					stop: async () => {
						steps.push("instance stopped");
					},
				};
			},
			settle: {
				ms: SETTLE_MS,
				setTimer: (expire) => {
					settle = expire;
					return () => {};
				},
			},
			logger,
		});
		onChange("plugin-reference/src/plugin.ts");
		settle();
		firstBuild.resolve();
		const mode = await starting;

		await mode.stop();

		expect(steps).toEqual([
			"client built",
			"instance started",
			"client built",
			"instance stopped",
			"instance started",
			"instance stopped",
		]);
		expect(entries).not.toContainEqual(
			expect.objectContaining({ message: "restart failed" }),
		);
	});
});

describe("a change to a source file", () => {
	test("rebuilds the client and restarts the instance once the changes settle", async () => {
		const workbench = await startWorkbench();
		workbench.change("plugin-reference/src/client/index.tsx");
		workbench.change("plugin-reference/src/plugin.ts");
		workbench.change("plugin-reference/src/client/index.tsx");
		workbench.settle();

		await workbench.mode.stop();

		expect(workbench.steps).toEqual([
			"client built",
			"instance started",
			"client built",
			"instance stopped",
			"instance started",
			"instance stopped",
		]);
		expect(workbench.logEntries).toContainEqual(
			expect.objectContaining({
				message: "sources changed, restarting",
				files: [
					"plugin-reference/src/client/index.tsx",
					"plugin-reference/src/plugin.ts",
				],
			}),
		);
	});

	test("rebuilds the built-in source before it restarts the instance", async () => {
		const steps: string[] = [];
		const { logger } = recordingLogger();
		const rebuild = Promise.withResolvers<void>();
		const rebuildStarted = Promise.withResolvers<void>();
		let builtInSourceBuilds = 0;
		let onChange: (path: string) => void = () => {};
		let settle: () => void = () => {};
		const mode = await startDevelopmentMode({
			packagesDirectory: PACKAGES_DIRECTORY,
			clientDirectory: CLIENT_DIRECTORY,
			builtInSourcesDirectory: BUILT_IN_SOURCES_DIRECTORY,
			watchPackages: (listener) => {
				onChange = listener;
				return () => {};
			},
			buildClient: async () => {},
			buildBuiltInSource: async () => {
				builtInSourceBuilds++;
				if (builtInSourceBuilds === 2) {
					rebuildStarted.resolve();
					await rebuild.promise;
				}
				steps.push("built-in source built");
			},
			startInstance: () => {
				steps.push("instance started");
				return {
					stop: async () => {
						steps.push("instance stopped");
					},
				};
			},
			settle: {
				ms: SETTLE_MS,
				setTimer: (expire) => {
					settle = expire;
					return () => {};
				},
			},
			logger,
		});
		onChange("plugin-reference/src/plugin.ts");
		settle();
		await rebuildStarted.promise;
		rebuild.resolve();

		await mode.stop();

		expect(steps).toEqual([
			"built-in source built",
			"instance started",
			"built-in source built",
			"instance stopped",
			"instance started",
			"instance stopped",
		]);
	});

	test("waits until no change follows within the settle time", async () => {
		const workbench = await startWorkbench();
		workbench.change("plugin-reference/src/plugin.ts");
		workbench.advance(SETTLE_MS / 2);
		workbench.change("plugin-reference/src/contract/index.ts");
		workbench.advance(SETTLE_MS / 2);
		await new Promise(setImmediate);
		workbench.change("plugin-reference/src/client/index.tsx");
		workbench.advance(SETTLE_MS);

		await workbench.mode.stop();

		expect(workbench.steps).toEqual([
			"client built",
			"instance started",
			"client built",
			"instance stopped",
			"instance started",
			"instance stopped",
		]);
		expect(workbench.logEntries).toContainEqual(
			expect.objectContaining({
				message: "sources changed, restarting",
				files: [
					"plugin-reference/src/plugin.ts",
					"plugin-reference/src/contract/index.ts",
					"plugin-reference/src/client/index.tsx",
				],
			}),
		);
	});

	test("during a restart leads to one more restart after it", async () => {
		const workbench = await startWorkbench();
		const build = workbench.holdNextBuild();
		workbench.change("plugin-reference/src/plugin.ts");
		workbench.settle();
		await build.started;
		workbench.change("plugin-reference/src/client/index.tsx");
		workbench.settle();
		build.release();

		await workbench.mode.stop();

		expect(workbench.steps).toEqual([
			"client built",
			"instance started",
			"client built",
			"instance stopped",
			"instance started",
			"client built",
			"instance stopped",
			"instance started",
			"instance stopped",
		]);
	});

	test("beside the client directory with the same name prefix restarts the instance", async () => {
		const workbench = await startWorkbench();
		workbench.change("core/dist/client-old/index.ts");
		workbench.settle();

		await workbench.mode.stop();

		expect(workbench.steps).toEqual([
			"client built",
			"instance started",
			"client built",
			"instance stopped",
			"instance started",
			"instance stopped",
		]);
	});

	test("restarts the instance even when the client does not build", async () => {
		const workbench = await startWorkbench();
		workbench.failBuildsWith(["index.tsx: unexpected end of file"]);
		workbench.change("plugin-reference/src/client/index.tsx");
		workbench.settle();

		await workbench.mode.stop();

		expect(workbench.steps).toEqual([
			"client built",
			"instance started",
			"client built",
			"instance stopped",
			"instance started",
			"instance stopped",
		]);
	});
});

describe("a restart that fails", () => {
	test("is logged when the client build crashes, and the next change restarts again", async () => {
		const workbench = await startWorkbench();
		const build = workbench.holdNextBuild();
		workbench.crashNextBuildWith(new Error("bundler crashed"));
		workbench.change("plugin-reference/src/plugin.ts");
		workbench.settle();
		await build.started;
		workbench.change("plugin-reference/src/plugin.ts");
		workbench.settle();
		build.release();

		await workbench.mode.stop();

		expect(workbench.steps).toEqual([
			"client built",
			"instance started",
			"client built",
			"client built",
			"instance stopped",
			"instance started",
			"instance stopped",
		]);
		expect(workbench.logEntries).toContainEqual(
			expect.objectContaining({
				level: "error",
				message: "restart failed",
				error: expect.objectContaining({ message: "bundler crashed" }),
			}),
		);
	});

	test("is logged when the instance does not start, and the next change starts it", async () => {
		const workbench = await startWorkbench();
		const build = workbench.holdNextBuild();
		workbench.crashNextInstanceStartWith(new Error("spawn failed"));
		workbench.change("plugin-reference/src/plugin.ts");
		workbench.settle();
		await build.started;
		workbench.change("plugin-reference/src/plugin.ts");
		workbench.settle();
		build.release();

		await workbench.mode.stop();

		expect(workbench.steps).toEqual([
			"client built",
			"instance started",
			"client built",
			"instance stopped",
			"client built",
			"instance started",
			"instance stopped",
		]);
		expect(workbench.logEntries).toContainEqual(
			expect.objectContaining({
				level: "error",
				message: "restart failed",
				error: expect.objectContaining({ message: "spawn failed" }),
			}),
		);
	});
});

describe("stopping the development mode", () => {
	test("finishes a running restart before it stops the instance", async () => {
		const workbench = await startWorkbench();
		const build = workbench.holdNextBuild();
		workbench.change("plugin-reference/src/plugin.ts");
		workbench.settle();
		await build.started;
		const stopped = workbench.mode.stop();
		build.release();

		await stopped;

		expect(workbench.steps).toEqual([
			"client built",
			"instance started",
			"client built",
			"instance stopped",
			"instance started",
			"instance stopped",
		]);
	});
});

describe("changes the development mode ignores", () => {
	test.each([
		["a test", "plugin-reference/src/notes.test.ts"],
		["an installed dependency", "core/node_modules/react/index.js"],
		["the built client", "core/dist/client/assets/index-3f2a.js"],
		["the client directory itself", "core/dist/client"],
		[
			"the built built-in source",
			"core/dist/sources/workbench/workbench-source.json",
		],
	])(
		"leaves client and instance alone after a change to %s",
		async (_, path) => {
			const workbench = await startWorkbench();
			workbench.change(path);
			workbench.settle();

			await workbench.mode.stop();

			expect(workbench.steps).toEqual([
				"client built",
				"instance started",
				"instance stopped",
			]);
		},
	);
});

const GRACE_MS = 30_000;

type FakeProcess = {
	readonly signals: string[];
	readonly kill: (signal: "SIGTERM" | "SIGKILL") => void;
	readonly exited: Promise<number>;
	readonly exit: () => void;
};

function fakeProcess(): FakeProcess {
	const signals: string[] = [];
	const exited = Promise.withResolvers<number>();
	return {
		signals,
		kill: (signal) => {
			signals.push(signal);
		},
		exited: exited.promise,
		exit: () => exited.resolve(0),
	};
}

describe("stopping the process of an instance", () => {
	test("asks it to shut down and resolves only once it has exited", async () => {
		const process = fakeProcess();
		const timer = manualTimer();
		const { logger } = recordingLogger();
		const events: string[] = [];
		const stopped = stopInstanceProcess(
			process,
			{ ms: GRACE_MS, setTimer: timer.setTimer },
			logger,
		).then(() => events.push("stopped"));
		await new Promise(setImmediate);
		events.push("exited");
		process.exit();

		await stopped;

		expect(events).toEqual(["exited", "stopped"]);
		expect(process.signals).toEqual(["SIGTERM"]);
		expect(timer.isPending()).toBe(false);
	});

	test("kills it when it has not exited within the grace period, and logs that", async () => {
		const process = fakeProcess();
		const timer = manualTimer();
		const { logger, entries } = recordingLogger();
		const stopped = stopInstanceProcess(
			process,
			{ ms: GRACE_MS, setTimer: timer.setTimer },
			logger,
		);

		timer.expire();
		process.exit();
		await stopped;

		expect(process.signals).toEqual(["SIGTERM", "SIGKILL"]);
		expect(timer.delaysMs).toEqual([GRACE_MS]);
		expect(entries).toContainEqual(
			expect.objectContaining({
				level: "warn",
				message: "instance not stopped in time, killing",
				graceMs: GRACE_MS,
			}),
		);
	});
});
