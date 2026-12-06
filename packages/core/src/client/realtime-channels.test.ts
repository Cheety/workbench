import { describe, expect, test } from "bun:test";
import type { ObjectPresence, ObjectRef } from "@workbench/sdk";
import type { ChannelListener, PresenceSession } from "@workbench/sdk/client";
import { isRecord } from "../is-record.ts";
import { MAX_PRESENCES_PER_CONNECTION } from "../realtime-frames.ts";
import { manualTimer } from "../testing/manual-timer.ts";
import {
	type ChannelSocket,
	RealtimeChannels,
	type SocketEvents,
} from "./realtime-channels.ts";

const WORKSPACE = "00000000-0000-4000-8000-00000000aaaa";

const NOTES = "workbench/reference.notes";

const TASKS = "workbench/reference.tasks";

const OBJECT: ObjectRef = {
	plugin: "workbench/reference",
	type: "note",
	id: "00000000-0000-4000-8000-000000000001",
};

const OTHER_OBJECT: ObjectRef = {
	plugin: "workbench/reference",
	type: "note",
	id: "00000000-0000-4000-8000-000000000002",
};

const INITIAL_PRESENCE = {
	cursor: { offset: 0 },
	selection: { start: 0, end: 0 },
} as const;

const UPDATED_PRESENCE = {
	cursor: { offset: 5 },
	selection: { start: 2, end: 5 },
} as const;

const TOO_LARGE_PRESENCE = {
	cursor: { label: "x".repeat(600) },
	selection: null,
};

const ALICE_PRESENCE: ObjectPresence = {
	actor: { kind: "user", id: "alice" },
	...INITIAL_PRESENCE,
};

const ENTER = {
	type: "enter",
	workspace: WORKSPACE,
	object: OBJECT,
	...INITIAL_PRESENCE,
};

const ENTER_UPDATED = {
	type: "enter",
	workspace: WORKSPACE,
	object: OBJECT,
	...UPDATED_PRESENCE,
};

const LEAVE = { type: "leave", workspace: WORKSPACE, object: OBJECT };

const PRESENCE_REFUSED = {
	type: "presence_refused",
	workspace: WORKSPACE,
	object: OBJECT,
	reason: "workspace_not_found",
};

const PRESENCE_REVOKED = {
	type: "presence_ended",
	workspace: WORKSPACE,
	object: OBJECT,
	reason: "access_revoked",
};

const PRESENCE_INTERRUPTED = {
	...PRESENCE_REVOKED,
	reason: "interrupted",
};

function presenceFrame(
	present: readonly ObjectPresence[],
	object: ObjectRef = OBJECT,
) {
	return { type: "presence", workspace: WORKSPACE, object, present };
}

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

describe("the object presence of the shell", () => {
	test("enters an object once the socket is open, sends cursor/selection updates, and delivers presence frames", () => {
		const server = new FakeServer();
		const { channels } = channelsOf(server);
		const seen: (readonly ObjectPresence[])[] = [];
		const session = channels.enter(
			WORKSPACE,
			OBJECT,
			INITIAL_PRESENCE,
			(present) => seen.push(present),
		);

		server.accept();
		server.answer(presenceFrame([ALICE_PRESENCE]));
		session.update(UPDATED_PRESENCE);
		const updatedPresent: ObjectPresence = {
			actor: { kind: "user", id: "alice" },
			...UPDATED_PRESENCE,
		};
		server.answer(presenceFrame([updatedPresent]));

		expect([server.latest.sent, seen]).toEqual([
			[ENTER, ENTER_UPDATED],
			[[ALICE_PRESENCE], [updatedPresent]],
		]);
	});

	test("shares one object entry between two views and leaves once the last view leaves", () => {
		const server = new FakeServer();
		const { channels } = channelsOf(server);
		const first: (readonly ObjectPresence[])[] = [];
		const second: (readonly ObjectPresence[])[] = [];
		const firstSession = channels.enter(
			WORKSPACE,
			OBJECT,
			INITIAL_PRESENCE,
			(present) => first.push(present),
		);
		server.accept();
		server.answer(presenceFrame([ALICE_PRESENCE]));

		const secondSession = channels.enter(
			WORKSPACE,
			OBJECT,
			INITIAL_PRESENCE,
			(present) => second.push(present),
		);
		firstSession.leave();
		const afterFirstLeave = [...server.latest.sent];
		secondSession.leave();
		server.answer(presenceFrame([ALICE_PRESENCE]));

		expect([afterFirstLeave, server.latest.sent, first, second]).toEqual([
			[ENTER],
			[ENTER, LEAVE],
			[[ALICE_PRESENCE]],
			[[ALICE_PRESENCE]],
		]);
	});

	test("re-enters with the latest cursor and selection after the core ended the presence as interrupted", () => {
		const server = new FakeServer();
		const { channels } = channelsOf(server);
		const session = channels.enter(
			WORKSPACE,
			OBJECT,
			INITIAL_PRESENCE,
			() => {},
		);
		server.accept();
		server.answer(presenceFrame([ALICE_PRESENCE]));
		session.update(UPDATED_PRESENCE);

		server.answer({
			type: "presence_ended",
			workspace: WORKSPACE,
			object: OBJECT,
			reason: "interrupted",
		});

		expect(server.latest.sent).toEqual([ENTER, ENTER_UPDATED, ENTER_UPDATED]);
	});

	test("re-enters with the latest cursor and selection on the reconnected socket", () => {
		const server = new FakeServer();
		const { channels, timer } = channelsOf(server);
		const session = channels.enter(
			WORKSPACE,
			OBJECT,
			INITIAL_PRESENCE,
			() => {},
		);
		server.accept();
		server.answer(presenceFrame([ALICE_PRESENCE]));
		session.update(UPDATED_PRESENCE);
		server.drop();
		timer.expire();

		server.accept();

		expect(server.latest.sent).toEqual([ENTER_UPDATED]);
	});

	test.each([
		["the socket closes", (server: FakeServer) => server.drop()],
		[
			"the core refused a cursor and selection as too large",
			(server: FakeServer, session: PresenceSession) => {
				session.update(TOO_LARGE_PRESENCE);
				server.answer({ ...PRESENCE_REFUSED, reason: "state_too_large" });
			},
		],
		[
			"the core revoked the access",
			(server: FakeServer) => server.answer(PRESENCE_REVOKED),
		],
		[
			"the core interrupted the presence",
			(server: FakeServer) => server.answer(PRESENCE_INTERRUPTED),
		],
	])("clears the presence of every view once %s", (_case, lose) => {
		const server = new FakeServer();
		const { channels } = channelsOf(server);
		const first: (readonly ObjectPresence[])[] = [];
		const second: (readonly ObjectPresence[])[] = [];
		const session = channels.enter(
			WORKSPACE,
			OBJECT,
			INITIAL_PRESENCE,
			(present) => first.push(present),
		);
		channels.enter(WORKSPACE, OBJECT, INITIAL_PRESENCE, (present) =>
			second.push(present),
		);
		server.accept();
		server.answer(presenceFrame([ALICE_PRESENCE]));

		lose(server, session);

		expect([first, second]).toEqual([
			[[ALICE_PRESENCE], []],
			[[ALICE_PRESENCE], []],
		]);
	});

	test("delivers the presence again once the object is re-entered after a reconnect", () => {
		const server = new FakeServer();
		const { channels, timer } = channelsOf(server);
		const seen: (readonly ObjectPresence[])[] = [];
		channels.enter(WORKSPACE, OBJECT, INITIAL_PRESENCE, (present) =>
			seen.push(present),
		);
		server.accept();
		server.answer(presenceFrame([ALICE_PRESENCE]));
		server.drop();
		timer.expire();
		server.accept();

		server.answer(presenceFrame([ALICE_PRESENCE]));

		expect(seen).toEqual([[ALICE_PRESENCE], [], [ALICE_PRESENCE]]);
	});

	test.each([
		["refused", PRESENCE_REFUSED],
		["ended with access_revoked", PRESENCE_REVOKED],
	])("does not re-enter on reconnect an object the core %s", (_case, frame) => {
		const server = new FakeServer();
		const { channels, timer } = channelsOf(server);
		channels.enter(WORKSPACE, OBJECT, INITIAL_PRESENCE, () => {});
		channels.enter(WORKSPACE, OTHER_OBJECT, INITIAL_PRESENCE, () => {});
		server.accept();
		server.answer(frame);
		server.drop();

		timer.expire();
		server.accept();

		expect(server.latest.sent).toEqual([{ ...ENTER, object: OTHER_OBJECT }]);
	});

	test.each([
		["refused", PRESENCE_REFUSED],
		["ended with access_revoked", PRESENCE_REVOKED],
	])(
		"enters anew an object the core %s once a view enters it again",
		(_case, frame) => {
			const server = new FakeServer();
			const { channels } = channelsOf(server);
			const firstSession = channels.enter(
				WORKSPACE,
				OBJECT,
				INITIAL_PRESENCE,
				() => {},
			);
			server.accept();
			server.answer(frame);
			channels.enter(WORKSPACE, OBJECT, INITIAL_PRESENCE, () => {});

			firstSession.leave();

			expect(server.latest.sent).toEqual([ENTER, ENTER]);
		},
	);

	test("leaves an object the core reports it present in after a late refusal dropped it", () => {
		const server = new FakeServer();
		const { channels } = channelsOf(server);
		const firstSession = channels.enter(
			WORKSPACE,
			OBJECT,
			INITIAL_PRESENCE,
			() => {},
		);
		server.accept();
		firstSession.leave();
		channels.enter(WORKSPACE, OBJECT, INITIAL_PRESENCE, () => {});
		server.answer({ ...PRESENCE_REFUSED, reason: "too_many_presences" });

		server.answer(presenceFrame([ALICE_PRESENCE]));

		expect(server.latest.sent).toEqual([ENTER, LEAVE, ENTER, LEAVE]);
	});

	test("remembers only as many dropped objects as a connection may hold presences", () => {
		const server = new FakeServer();
		const { channels } = channelsOf(server);
		const objects = Array.from(
			{ length: MAX_PRESENCES_PER_CONNECTION + 1 },
			(_, index): ObjectRef => ({ ...OBJECT, id: `object-${index}` }),
		);
		channels.subscribe(WORKSPACE, NOTES, listener());
		server.accept();
		for (const object of objects) {
			channels.enter(WORKSPACE, object, INITIAL_PRESENCE, () => {});
			server.answer({ ...PRESENCE_REFUSED, object });
		}
		const [oldest] = objects;
		const newest = objects.at(-1);

		server.answer(presenceFrame([ALICE_PRESENCE], oldest));
		server.answer(presenceFrame([ALICE_PRESENCE], newest));

		expect(
			server.latest.sent.filter(
				(frame) => isRecord(frame) && frame.type === "leave",
			),
		).toEqual([{ ...LEAVE, object: newest }]);
	});

	test("re-enters with the next cursor and selection after the core refused a state as too large", () => {
		const server = new FakeServer();
		const { channels } = channelsOf(server);
		const session = channels.enter(
			WORKSPACE,
			OBJECT,
			INITIAL_PRESENCE,
			() => {},
		);
		server.accept();
		server.answer(presenceFrame([ALICE_PRESENCE]));
		session.update(TOO_LARGE_PRESENCE);
		server.answer({ ...PRESENCE_REFUSED, reason: "state_too_large" });

		session.update(UPDATED_PRESENCE);

		expect(server.latest.sent).toEqual([
			ENTER,
			{ ...ENTER, ...TOO_LARGE_PRESENCE },
			ENTER_UPDATED,
		]);
	});
});
