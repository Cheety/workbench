import { describe, expect, test } from "bun:test";
import type { ChannelListener } from "@workbench/sdk/client";
import { manualTimer } from "../testing/manual-timer.ts";
import {
	type ChannelSocket,
	RealtimeChannels,
	type SocketEvents,
} from "./realtime-channels.ts";

const WORKSPACE = "00000000-0000-4000-8000-00000000aaaa";

const NOTES = "workbench/reference.notes";

const TASKS = "workbench/reference.tasks";

class FakeServer {
	readonly sockets: {
		events: SocketEvents;
		sent: unknown[];
		isClosed: boolean;
	}[] = [];

	open = (events: SocketEvents): ChannelSocket => {
		const socket = { events, sent: [] as unknown[], isClosed: false };
		this.sockets.push(socket);
		return {
			send: (text) => socket.sent.push(JSON.parse(text)),
			close: () => {
				socket.isClosed = true;
			},
		};
	};

	get latest() {
		const socket = this.sockets.at(-1);
		if (socket === undefined) throw new Error("no socket was opened");
		return socket;
	}

	accept(): void {
		this.latest.events.onOpen();
	}

	answer(frame: unknown): void {
		this.latest.events.onMessage(JSON.stringify(frame));
	}

	drop(): void {
		this.latest.events.onClose();
	}
}

type Heard = { subscribed: number; messages: unknown[] };

function listener(): ChannelListener & { readonly heard: Heard } {
	const heard: Heard = { subscribed: 0, messages: [] };
	return {
		heard,
		onSubscribed: () => {
			heard.subscribed += 1;
		},
		onMessage: (payload) => heard.messages.push(payload),
	};
}

const SUBSCRIBE = { type: "subscribe", workspace: WORKSPACE, channel: NOTES };

const SUBSCRIBED = { type: "subscribed", workspace: WORKSPACE, channel: NOTES };

const REFUSED = {
	...SUBSCRIBED,
	type: "refused",
	reason: "workspace_not_found",
};

const REVOKED = { ...SUBSCRIBED, type: "ended", reason: "access_revoked" };

function message(payload: unknown) {
	return { type: "message", workspace: WORKSPACE, channel: NOTES, payload };
}

function channelsOf(server: FakeServer) {
	const timer = manualTimer();
	const channels = new RealtimeChannels(server.open, {
		setTimer: timer.setTimer,
		random: () => 0.5,
		firstDelayMs: 1_000,
		maxDelayMs: 4_000,
	});
	return { channels, timer };
}

describe("the channels of the shell", () => {
	test("subscribe once the socket is open and pass on its messages", () => {
		const server = new FakeServer();
		const { channels } = channelsOf(server);
		const view = listener();

		channels.subscribe(WORKSPACE, NOTES, view);
		server.accept();
		server.answer(SUBSCRIBED);
		server.answer(message({ noteId: "n1" }));

		expect([server.latest.sent, view.heard]).toEqual([
			[SUBSCRIBE],
			{ subscribed: 1, messages: [{ noteId: "n1" }] },
		]);
	});

	test("share one subscription between two views of the same channel", () => {
		const server = new FakeServer();
		const { channels } = channelsOf(server);
		const first = listener();
		const second = listener();
		channels.subscribe(WORKSPACE, NOTES, first);
		server.accept();
		server.answer(SUBSCRIBED);

		channels.subscribe(WORKSPACE, NOTES, second);
		server.answer(message({ noteId: "n1" }));

		expect([server.latest.sent, first.heard, second.heard]).toEqual([
			[SUBSCRIBE],
			{ subscribed: 1, messages: [{ noteId: "n1" }] },
			{ subscribed: 1, messages: [{ noteId: "n1" }] },
		]);
	});

	test("unsubscribe once the last view of a channel leaves", () => {
		const server = new FakeServer();
		const { channels } = channelsOf(server);
		const view = listener();
		const leave = channels.subscribe(WORKSPACE, NOTES, view);
		server.accept();
		server.answer(SUBSCRIBED);

		leave();
		server.answer(message({ noteId: "n1" }));

		expect([server.latest.sent, view.heard.messages]).toEqual([
			[SUBSCRIBE, { ...SUBSCRIBE, type: "unsubscribe" }],
			[],
		]);
	});

	test("subscribe again after the core ended a subscription as interrupted", () => {
		const server = new FakeServer();
		const { channels } = channelsOf(server);
		const view = listener();
		channels.subscribe(WORKSPACE, NOTES, view);
		server.accept();
		server.answer(SUBSCRIBED);

		server.answer({ ...SUBSCRIBED, type: "ended", reason: "interrupted" });
		server.answer(SUBSCRIBED);

		expect([server.latest.sent, view.heard.subscribed]).toEqual([
			[SUBSCRIBE, SUBSCRIBE],
			2,
		]);
	});

	test("do not subscribe again after the core revoked the access", () => {
		const server = new FakeServer();
		const { channels } = channelsOf(server);
		channels.subscribe(WORKSPACE, NOTES, listener());
		server.accept();
		server.answer(SUBSCRIBED);

		server.answer({ ...SUBSCRIBED, type: "ended", reason: "access_revoked" });

		expect(server.latest.sent).toEqual([SUBSCRIBE]);
	});

	test.each([
		["refused", REFUSED],
		["ended with access_revoked", REVOKED],
	])(
		"do not subscribe again on reconnect a channel the core %s",
		(_case, frame) => {
			const server = new FakeServer();
			const { channels, timer } = channelsOf(server);
			channels.subscribe(WORKSPACE, NOTES, listener());
			channels.subscribe(WORKSPACE, TASKS, listener());
			server.accept();
			server.answer(frame);
			server.drop();

			timer.expire();
			server.accept();

			expect(server.latest.sent).toEqual([{ ...SUBSCRIBE, channel: TASKS }]);
		},
	);

	test.each([
		["refused", REFUSED],
		["ended with access_revoked", REVOKED],
	])(
		"subscribe anew a channel the core %s once a view asks for it again",
		(_case, frame) => {
			const server = new FakeServer();
			const { channels } = channelsOf(server);
			const leaveFirst = channels.subscribe(WORKSPACE, NOTES, listener());
			server.accept();
			server.answer(frame);
			channels.subscribe(WORKSPACE, NOTES, listener());

			leaveFirst();

			expect(server.latest.sent).toEqual([SUBSCRIBE, SUBSCRIBE]);
		},
	);

	test("reconnect after a random share of the delay once the socket closed and subscribe again", () => {
		const server = new FakeServer();
		const { channels, timer } = channelsOf(server);
		const view = listener();
		channels.subscribe(WORKSPACE, NOTES, view);
		server.accept();
		server.answer(SUBSCRIBED);
		server.drop();

		timer.expire();
		server.accept();
		server.answer(SUBSCRIBED);

		expect([
			server.sockets.length,
			timer.delaysMs,
			server.latest.sent,
			view.heard.subscribed,
		]).toEqual([2, [500], [SUBSCRIBE], 2]);
	});

	test("double the delay with each reconnect that fails, up to its maximum", () => {
		const server = new FakeServer();
		const { channels, timer } = channelsOf(server);
		channels.subscribe(WORKSPACE, NOTES, listener());
		server.accept();
		server.drop();

		for (let attempt = 0; attempt < 3; attempt += 1) {
			timer.expire();
			server.drop();
		}

		expect(timer.delaysMs).toEqual([500, 1_000, 2_000, 2_000]);
	});

	test("start again from the first delay once a reconnect succeeded", () => {
		const server = new FakeServer();
		const { channels, timer } = channelsOf(server);
		channels.subscribe(WORKSPACE, NOTES, listener());
		server.accept();
		server.drop();
		timer.expire();
		server.drop();
		timer.expire();
		server.accept();

		server.drop();

		expect(timer.delaysMs).toEqual([500, 1_000, 500]);
	});

	test("ignore a frame that is no JSON and pass on the messages after it", () => {
		const server = new FakeServer();
		const { channels } = channelsOf(server);
		const view = listener();
		channels.subscribe(WORKSPACE, NOTES, view);
		server.accept();
		server.answer(SUBSCRIBED);

		server.latest.events.onMessage("{not json");
		server.answer(message({ noteId: "n1" }));

		expect(view.heard).toEqual({ subscribed: 1, messages: [{ noteId: "n1" }] });
	});

	test("neither reconnect nor keep the socket once the shell closes them", () => {
		const server = new FakeServer();
		const { channels, timer } = channelsOf(server);
		channels.subscribe(WORKSPACE, NOTES, listener());
		server.accept();

		channels.close();
		server.drop();

		expect([
			server.sockets.length,
			server.latest.isClosed,
			timer.isPending(),
		]).toEqual([1, true, false]);
	});
});
