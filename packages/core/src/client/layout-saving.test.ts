import { describe, expect, test } from "bun:test";
import { LayoutSaving } from "./layout-saving.ts";

type Arrangement = { readonly main: readonly string[] };

type PendingSave = {
	readonly arrangement: Arrangement;
	settle(): void;
	fail(): void;
};

function recordingSaves() {
	const pending: PendingSave[] = [];
	const failures: unknown[] = [];
	const saving = new LayoutSaving<Arrangement>(
		(arrangement) =>
			new Promise<void>((resolve, reject) => {
				pending.push({
					arrangement,
					settle: resolve,
					fail: () => reject(new Error("the instance refused the layout")),
				});
			}),
		(error) => failures.push(error),
	);
	return { saving, pending, failures };
}

async function settled(): Promise<void> {
	await Promise.resolve();
	await Promise.resolve();
}

describe("saving the layout while the user arranges it", () => {
	test("saves an arrangement right away when no save is in flight", () => {
		const { saving, pending } = recordingSaves();

		saving.request({ main: ["workbench/reference.main"] });

		expect(pending.map(({ arrangement }) => arrangement)).toEqual([
			{ main: ["workbench/reference.main"] },
		]);
	});

	test("saves only the latest arrangement once the save in flight is done", async () => {
		const { saving, pending } = recordingSaves();
		saving.request({ main: ["a"] });
		saving.request({ main: ["b"] });
		saving.request({ main: ["c"] });

		pending[0]?.settle();
		await settled();

		expect(pending.map(({ arrangement }) => arrangement)).toEqual([
			{ main: ["a"] },
			{ main: ["c"] },
		]);
	});

	test("does not save an arrangement equal to the one it saved last", async () => {
		const { saving, pending } = recordingSaves();
		saving.request({ main: ["a"] });
		pending[0]?.settle();
		await settled();

		saving.request({ main: ["a"] });

		expect(pending).toHaveLength(1);
	});

	test("reports a failed save and saves the same arrangement again on the next change", async () => {
		const { saving, pending, failures } = recordingSaves();
		saving.request({ main: ["a"] });
		pending[0]?.fail();
		await settled();

		saving.request({ main: ["a"] });

		expect(failures).toHaveLength(1);
		expect(pending.map(({ arrangement }) => arrangement)).toEqual([
			{ main: ["a"] },
			{ main: ["a"] },
		]);
	});
});
