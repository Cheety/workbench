import { describe, expect, test } from "bun:test";
import { Loadable, type LoadableState, loadablesByKey } from "./loadable.ts";
import { UnexpectedResponseError } from "./session.ts";

type Pending<Value> = {
	readonly promise: Promise<Value>;
	resolve(value: Value): void;
	reject(error: unknown): void;
};

function pending<Value>(): Pending<Value> {
	let resolve: (value: Value) => void = () => {};
	let reject: (error: unknown) => void = () => {};
	const promise = new Promise<Value>((onResolved, onRejected) => {
		resolve = onResolved;
		reject = onRejected;
	});
	return { promise, resolve, reject };
}

/** An instance whose answers the test gives, one per load, in any order. */
function instance() {
	const loads: Pending<string>[] = [];
	const reported: unknown[] = [];
	const loadable = new Loadable(
		() => {
			const load = pending<string>();
			loads.push(load);
			return load.promise;
		},
		(error) => reported.push(error),
	);
	return { loadable, loads, reported };
}

function watched(loadable: Loadable<string>) {
	const seen: LoadableState<string>[] = [];
	const unwatch = loadable.watch(() => seen.push(loadable.state()));
	return { seen, unwatch };
}

/** Resolves once every answer given so far reached the watchers. */
async function answered(): Promise<void> {
	await Promise.resolve();
	await Promise.resolve();
}

describe("a loadable", () => {
	test("asks the instance only once someone watches it", () => {
		const { loadable, loads } = instance();

		const state = loadable.state();

		expect({ state, loads: loads.length }).toEqual({
			state: { kind: "loading" },
			loads: 0,
		});
	});

	test("asks the instance once however many watch it", () => {
		const { loadable, loads } = instance();

		watched(loadable);
		watched(loadable);

		expect(loads).toHaveLength(1);
	});

	test("shows every watcher the value the instance answered", async () => {
		const { loadable, loads } = instance();
		const first = watched(loadable);
		const second = watched(loadable);

		loads[0]?.resolve("dark");
		await answered();

		expect([first.seen, second.seen]).toEqual([
			[{ kind: "loaded", value: "dark" }],
			[{ kind: "loaded", value: "dark" }],
		]);
	});

	test("waits for the load in flight when its only watcher leaves and watches again", () => {
		const { loadable, loads } = instance();
		watched(loadable).unwatch();

		watched(loadable);

		expect(loads).toHaveLength(1);
	});

	test("tells a watcher that left nothing more", async () => {
		const { loadable, loads } = instance();
		const left = watched(loadable);
		left.unwatch();

		loads[0]?.resolve("dark");
		await answered();

		expect(left.seen).toEqual([]);
	});

	test("returns the same state until an answer changes it", async () => {
		const { loadable, loads } = instance();
		watched(loadable);
		loads[0]?.resolve("dark");
		await answered();

		expect(loadable.state()).toBe(loadable.state());
	});

	test("fails and reports the defect before it tells the watchers", async () => {
		const { loadable, loads, reported } = instance();
		const defect = new TypeError("the answer has the wrong form");
		const reportedWhenTold: unknown[][] = [];
		loadable.watch(() => reportedWhenTold.push([...reported]));

		loads[0]?.reject(defect);
		await answered();

		expect({ state: loadable.state(), reportedWhenTold }).toEqual({
			state: { kind: "failed" },
			reportedWhenTold: [[defect]],
		});
	});

	test("fails without a report when the instance refuses", async () => {
		const { loadable, loads, reported } = instance();
		watched(loadable);

		loads[0]?.reject(new UnexpectedResponseError("/api/session", 503, null));
		await answered();

		expect({ state: loadable.state(), reported }).toEqual({
			state: { kind: "failed" },
			reported: [],
		});
	});

	test("keeps showing the value while it loads anew after an invalidation", async () => {
		const { loadable, loads } = instance();
		watched(loadable);
		loads[0]?.resolve("light");
		await answered();

		void loadable.invalidate();

		expect({ state: loadable.state(), loads: loads.length }).toEqual({
			state: { kind: "loaded", value: "light" },
			loads: 2,
		});
	});

	test("shows the value loaded after an invalidation once that invalidation resolves", async () => {
		const { loadable, loads } = instance();
		watched(loadable);
		loads[0]?.resolve("light");
		await answered();
		const invalidated = loadable.invalidate();

		loads[1]?.resolve("dark");
		await invalidated;

		expect(loadable.state()).toEqual({ kind: "loaded", value: "dark" });
	});

	test("drops the answer of a load an invalidation superseded, also when it arrives last", async () => {
		const { loadable, loads } = instance();
		const { seen } = watched(loadable);
		void loadable.invalidate();

		loads[1]?.resolve("dark");
		await answered();
		loads[0]?.resolve("light");
		await answered();

		expect(seen).toEqual([{ kind: "loaded", value: "dark" }]);
	});

	test("loads anew for the next watcher after an invalidation no one watched", async () => {
		const { loadable, loads } = instance();
		watched(loadable).unwatch();
		loads[0]?.resolve("light");
		await answered();
		await loadable.invalidate();
		const stateUnwatched = loadable.state();

		watched(loadable);

		expect({ stateUnwatched, loads: loads.length }).toEqual({
			stateUnwatched: { kind: "loading" },
			loads: 2,
		});
	});

	test("shows the value it kept and loads anew when someone watches it again", async () => {
		const { loadable, loads } = instance();
		watched(loadable).unwatch();
		loads[0]?.resolve("light");
		await answered();

		watched(loadable);

		expect({ state: loadable.state(), loads: loads.length }).toEqual({
			state: { kind: "loaded", value: "light" },
			loads: 2,
		});
	});
});

describe("loadables by key", () => {
	test("give the same loadable for the same key", () => {
		const loadableOf = loadablesByKey(
			async (workspace) => workspace,
			() => {},
		);

		expect(loadableOf("travel")).toBe(loadableOf("travel"));
	});

	test("load each key on its own", async () => {
		const asked: string[] = [];
		const loadableOf = loadablesByKey(
			async (workspace) => {
				asked.push(workspace);
				return `operations of ${workspace}`;
			},
			() => {},
		);
		loadableOf("travel").watch(() => {});
		loadableOf("home").watch(() => {});
		await answered();

		expect({
			asked,
			travel: loadableOf("travel").state(),
			home: loadableOf("home").state(),
		}).toEqual({
			asked: ["travel", "home"],
			travel: { kind: "loaded", value: "operations of travel" },
			home: { kind: "loaded", value: "operations of home" },
		});
	});
});
