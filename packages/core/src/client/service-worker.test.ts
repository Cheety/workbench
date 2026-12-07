import { describe, expect, test } from "bun:test";
import { fakeServiceWorkerScope } from "./fake-service-worker-scope.ts";
import { serveShell } from "./service-worker.ts";
import type { ShellRelease } from "./shell-release.ts";

const RELEASE: ShellRelease = {
	cache: "workbench-shell-next",
	pages: ["/", "/popout"],
	files: [
		"/manifest.webmanifest",
		"/assets/shell-a1.js",
		"/assets/shell-b2.css",
	],
};

const JAVASCRIPT = "text/javascript";

function fromServer(path: string): Response {
	return path.endsWith(".js")
		? new Response(path, { headers: { "Content-Type": JAVASCRIPT } })
		: new Response(path);
}

function servedRelease(network = fromServer) {
	const worker = fakeServiceWorkerScope(network);
	serveShell(worker.scope, RELEASE);
	return worker;
}

describe("the service worker", () => {
	test("caches the pages and the files of the shell on install, no plugin file", async () => {
		const worker = servedRelease();

		await worker.install();

		expect(worker.cachedPaths()).toEqual({
			"workbench-shell-next": [
				"/",
				"/assets/shell-a1.js",
				"/assets/shell-b2.css",
				"/manifest.webmanifest",
				"/popout",
			],
		});
	});

	test("rejects the install and caches nothing when the network refuses a file of the shell", async () => {
		const worker = servedRelease((path) =>
			path === "/assets/shell-b2.css"
				? new Response("unavailable", { status: 503 })
				: fromServer(path),
		);

		const installing = worker.install();

		await expect(installing).rejects.toThrow(TypeError);
		expect(worker.cachedPaths()).toEqual({ "workbench-shell-next": [] });
	});

	test("serves a file of the shell from the cache, without the network", async () => {
		const worker = servedRelease();
		await worker.install();
		const requestedOnInstall = worker.requested.length;

		const response = await worker.fetch("/assets/shell-a1.js", "cors");

		expect(await response?.text()).toBe("/assets/shell-a1.js");
		expect(worker.requested.length).toBe(requestedOnInstall);
	});

	test("fetches a plugin file on first use and keeps it in the cache of the release", async () => {
		const worker = servedRelease();
		await worker.install();

		const response = await worker.fetch(
			"/plugins/1f2e/client/index-c3.js",
			"cors",
		);

		expect(await response?.text()).toBe("/plugins/1f2e/client/index-c3.js");
		expect(worker.cachedPaths()["workbench-shell-next"]).toContain(
			"/plugins/1f2e/client/index-c3.js",
		);
		expect(worker.cachedPaths()["workbench-shell-next"]).not.toContain(
			"/plugins/1f2e/client/index-d4.js",
		);
	});

	test("serves a plugin file it fetched once from the cache, without the network", async () => {
		const worker = servedRelease();
		await worker.install();
		await (
			await worker.fetch("/plugins/1f2e/client/index-c3.js", "cors")
		)?.text();
		const requestedBefore = worker.requested.length;

		const response = await worker.fetch(
			"/plugins/1f2e/client/index-c3.js",
			"cors",
		);

		expect(await response?.text()).toBe("/plugins/1f2e/client/index-c3.js");
		expect(worker.requested.length).toBe(requestedBefore);
	});

	test("serves a plugin file from the cache as JavaScript", async () => {
		const worker = servedRelease();
		await worker.install();
		await (
			await worker.fetch("/plugins/1f2e/client/index-c3.js", "cors")
		)?.text();

		const response = await worker.fetch(
			"/plugins/1f2e/client/index-c3.js",
			"cors",
		);

		expect(response?.headers.get("Content-Type")).toBe(JAVASCRIPT);
	});

	test("keeps no plugin file the network refuses", async () => {
		const worker = servedRelease(
			(path) => new Response(path, { status: path.includes("c3") ? 503 : 200 }),
		);
		await worker.install();

		const response = await worker.fetch(
			"/plugins/1f2e/client/index-c3.js",
			"cors",
		);

		expect(response?.status).toBe(503);
		expect(worker.cachedPaths()["workbench-shell-next"]).not.toContain(
			"/plugins/1f2e/client/index-c3.js",
		);
	});

	test.each([
		["an answer of the API", "/api/plugins"],
		["a file of another release", "/assets/index-e5.js"],
	])("lets %s pass without a cache", async (_case, path) => {
		const worker = servedRelease();
		await worker.install();

		const response = await worker.fetch(path, "cors");

		expect(response).toBeUndefined();
		expect(Object.values(worker.cachedPaths()).flat()).not.toContain(path);
	});

	test("serves a cached page when the network fails", async () => {
		let isOnline = true;
		const worker = servedRelease((path) => {
			if (!isOnline) throw new TypeError("offline");
			return new Response(path);
		});
		await worker.install();
		isOnline = false;

		const response = await worker.fetch("/popout", "navigate");

		expect(await response?.text()).toBe("/popout");
	});
});
