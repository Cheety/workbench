import { describe, expect, test } from "bun:test";
import {
	actorId,
	type ChannelSubscriber,
	type ObjectPresence,
	type ObjectRef,
	type PresenceSession,
	workspaceId,
} from "@workbench/sdk/client";
import * as Y from "yjs";
import { z } from "zod";
import { isRecord } from "../is-record.ts";
import {
	base64Of,
	bytesOfBase64,
	MAX_PRESENCES_PER_CONNECTION,
} from "../realtime-frames.ts";
import { manualTimer } from "../testing/manual-timer.ts";
import {
	type ChannelSocket,
	RealtimeChannels,
	type SocketEvents,
} from "./realtime-channels.ts";

const WORKSPACE = workspaceId("00000000-0000-4000-8000-00000000aaaa");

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
	actor: { kind: "user", id: actorId("00000000-0000-4000-9000-00000000a11c") },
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
		const sent: unknown[] = [];
		const socket = { events, sent, isClosed: false };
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

function listener(): ChannelSubscriber & { readonly heard: Heard } {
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

describe("the reconnects of the shell", () => {
	test("hold the socket for a watcher and tell it each time the socket opens again after it was lost", () => {
		const server = new FakeServer();
		const { channels, timer } = channelsOf(server);
		let reconnects = 0;
		channels.watchReconnects(() => {
			reconnects += 1;
		});
		server.accept();
		server.drop();
		timer.expire();
		server.drop();

		timer.expire();
		server.accept();

		expect([server.sockets.length, reconnects]).toEqual([3, 1]);
	});

	test("neither tell a watcher that stopped watching nor reconnect for it", () => {
		const server = new FakeServer();
		const { channels, timer } = channelsOf(server);
		let reconnects = 0;
		const stop = channels.watchReconnects(() => {
			reconnects += 1;
		});
		server.accept();

		stop();
		server.drop();

		expect([timer.isPending(), reconnects]).toEqual([false, 0]);
	});

	test("tell a watcher about a reconnect of the socket the channels hold open", () => {
		const server = new FakeServer();
		const { channels, timer } = channelsOf(server);
		channels.subscribe(WORKSPACE, NOTES, listener());
		server.accept();
		let reconnects = 0;
		channels.watchReconnects(() => {
			reconnects += 1;
		});

		server.drop();
		timer.expire();
		server.accept();

		expect([server.sockets.length, reconnects]).toEqual([2, 1]);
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
			actor: {
				kind: "user",
				id: actorId("00000000-0000-4000-9000-00000000a11c"),
			},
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

function stateOf(text: string): Y.Doc {
	const doc = new Y.Doc();
	doc.getText("body").insert(0, text);
	return doc;
}

function documentOpened(stored: Y.Doc, clientStateVector: Uint8Array) {
	return {
		type: "document_opened",
		workspace: WORKSPACE,
		object: OBJECT,
		update: base64Of(Y.encodeStateAsUpdate(stored, clientStateVector)),
		stateVector: base64Of(Y.encodeStateVector(stored)),
		editable: true,
	};
}

function documentOpenedAs(
	documentId: string,
	stored: Y.Doc,
	clientStateVector: Uint8Array,
) {
	return { ...documentOpened(stored, clientStateVector), documentId };
}

function editedFrom(stored: Y.Doc, text: string): Y.Doc {
	const edited = new Y.Doc();
	Y.applyUpdate(edited, Y.encodeStateAsUpdate(stored));
	edited.getText("body").insert(edited.getText("body").length, text);
	return edited;
}

const PASTE_TOO_LARGE_FOR_A_FRAME = "x".repeat(400_000);

const sentFrame = z.object({ type: z.string() }).loose();

const sentEdit = z.object({
	type: z.literal("edit_document"),
	workspace: z.string(),
	object: z.object({ plugin: z.string(), type: z.string(), id: z.string() }),
	update: z.string(),
	documentId: z.string().optional(),
});

const sentOpen = z.object({
	type: z.literal("open_document"),
	stateVector: z.string(),
});

const sentOpenOf = sentOpen.extend({ documentId: z.string() });

function editsIn(sent: readonly unknown[]) {
	return sent
		.filter((frame) => sentFrame.parse(frame).type === "edit_document")
		.map((frame) => sentEdit.parse(frame));
}

describe("the collab documents of the shell", () => {
	test("opens a document once the socket is open, sends local changes as edits and applies the edits of others", () => {
		const server = new FakeServer();
		const { channels } = channelsOf(server);
		const statuses: string[] = [];
		const session = channels.openDocument(WORKSPACE, OBJECT, (status) =>
			statuses.push(status),
		);
		server.accept();
		const stored = stateOf("Shared");
		const opening = sentOpen.parse(server.latest.sent[0]);
		server.answer(documentOpened(stored, bytesOfBase64(opening.stateVector)));

		session.doc.getText("body").insert(6, "!");
		const other = new Y.Doc();
		Y.applyUpdate(other, Y.encodeStateAsUpdate(stored));
		const before = Y.encodeStateVector(other);
		other.getText("body").insert(0, ">");
		server.answer({
			type: "document_edited",
			workspace: WORKSPACE,
			object: OBJECT,
			update: base64Of(Y.encodeStateAsUpdate(other, before)),
		});
		const [edit, ...moreEdits] = editsIn(server.latest.sent);
		if (edit !== undefined) Y.applyUpdate(other, bytesOfBase64(edit.update));

		expect(statuses).toEqual(["opened"]);
		expect(moreEdits).toEqual([]);
		expect(session.doc.getText("body").toString()).toBe(">Shared!");
		expect(other.getText("body").toString()).toBe(">Shared!");
	});

	test("reports a document opened without the edit right as read-only and sends none of the local changes", () => {
		const server = new FakeServer();
		const { channels } = channelsOf(server);
		const statuses: string[] = [];
		const session = channels.openDocument(WORKSPACE, OBJECT, (status) =>
			statuses.push(status),
		);
		server.accept();

		server.answer({
			...documentOpened(stateOf("Read"), new Uint8Array([0])),
			editable: false,
		});
		session.doc.getText("body").insert(0, "local ");

		expect(statuses).toEqual(["read_only"]);
		expect(editsIn(server.latest.sent)).toEqual([]);
		expect(session.doc.getText("body").toString()).toBe("local Read");
	});

	test("opens the document again on the reconnected socket and sends what the instance misses of the changes made offline", () => {
		const server = new FakeServer();
		const { channels, timer } = channelsOf(server);
		const session = channels.openDocument(WORKSPACE, OBJECT, () => {});
		server.accept();
		const stored = stateOf("Draft");
		server.answer(documentOpened(stored, new Uint8Array([0])));
		server.drop();
		session.doc.getText("body").insert(5, " offline");
		timer.expire();

		server.accept();
		const reopening = sentOpen.parse(server.latest.sent[0]);
		server.answer(documentOpened(stored, bytesOfBase64(reopening.stateVector)));
		for (const edit of editsIn(server.latest.sent))
			Y.applyUpdate(stored, bytesOfBase64(edit.update));

		expect(stored.getText("body").toString()).toBe("Draft offline");
	});

	test.each([
		[
			"refused",
			{ type: "document_refused", reason: "workspace_not_found" },
			"refused",
		],
		[
			"ended for a revoked access",
			{ type: "document_ended", reason: "access_revoked" },
			"ended",
		],
		[
			"refused an edit because the document is full",
			{ type: "document_refused", reason: "document_full" },
			"full",
		],
	])(
		"tells the view and sends nothing more once the core %s it",
		(_case, frame, status) => {
			const server = new FakeServer();
			const { channels } = channelsOf(server);
			const statuses: string[] = [];
			const session = channels.openDocument(WORKSPACE, OBJECT, (seen) =>
				statuses.push(seen),
			);
			server.accept();

			server.answer({ ...frame, workspace: WORKSPACE, object: OBJECT });
			session.doc.getText("body").insert(0, "ignored");

			expect(statuses).toEqual([status]);
			expect(editsIn(server.latest.sent)).toEqual([]);
		},
	);

	test("sends no edit on reopening a document with deleted text when nothing changed offline", () => {
		const server = new FakeServer();
		const { channels, timer } = channelsOf(server);
		channels.openDocument(WORKSPACE, OBJECT, () => {});
		server.accept();
		const stored = stateOf("Draft text");
		stored.getText("body").delete(5, 5);
		server.answer(documentOpened(stored, new Uint8Array([0])));
		server.drop();
		timer.expire();
		server.accept();
		const reopening = sentOpen.parse(server.latest.sent[0]);

		server.answer(documentOpened(stored, bytesOfBase64(reopening.stateVector)));

		expect(editsIn(server.latest.sent)).toEqual([]);
	});

	test("sends on reopening the text deleted offline", () => {
		const server = new FakeServer();
		const { channels, timer } = channelsOf(server);
		const session = channels.openDocument(WORKSPACE, OBJECT, () => {});
		server.accept();
		const stored = stateOf("Draft text");
		stored.getText("body").delete(5, 5);
		server.answer(documentOpened(stored, new Uint8Array([0])));
		server.drop();
		session.doc.getText("body").delete(0, 2);
		timer.expire();
		server.accept();
		const reopening = sentOpen.parse(server.latest.sent[0]);

		server.answer(documentOpened(stored, bytesOfBase64(reopening.stateVector)));
		for (const edit of editsIn(server.latest.sent))
			Y.applyUpdate(stored, bytesOfBase64(edit.update));

		expect(stored.getText("body").toString()).toBe("aft");
	});

	test("closes the document as full instead of sending a local change too large for one frame, and keeps the socket", () => {
		const server = new FakeServer();
		const { channels, timer } = channelsOf(server);
		const statuses: string[] = [];
		const session = channels.openDocument(WORKSPACE, OBJECT, (status) =>
			statuses.push(status),
		);
		server.accept();
		server.answer(documentOpened(stateOf("Draft"), new Uint8Array([0])));

		session.doc.getText("body").insert(0, PASTE_TOO_LARGE_FOR_A_FRAME);

		expect(statuses).toEqual(["opened", "full"]);
		expect(
			server.latest.sent.map((frame) => sentFrame.parse(frame).type),
		).toEqual(["open_document", "close_document"]);
		expect([server.sockets.length, timer.isPending()]).toEqual([1, false]);
	});

	test("closes the document as full instead of sending offline changes that add up to more than one frame on reopening", () => {
		const server = new FakeServer();
		const { channels, timer } = channelsOf(server);
		const statuses: string[] = [];
		const session = channels.openDocument(WORKSPACE, OBJECT, (status) =>
			statuses.push(status),
		);
		server.accept();
		const stored = stateOf("Draft");
		server.answer(documentOpened(stored, new Uint8Array([0])));
		server.drop();
		for (const _edit of [1, 2, 3, 4])
			session.doc.getText("body").insert(0, "x".repeat(100_000));
		timer.expire();
		server.accept();
		const reopening = sentOpen.parse(server.latest.sent[0]);

		server.answer(documentOpened(stored, bytesOfBase64(reopening.stateVector)));

		expect(statuses).toEqual(["opened", "full"]);
		expect(
			server.latest.sent.map((frame) => sentFrame.parse(frame).type),
		).toEqual(["open_document", "close_document"]);
		expect([server.sockets.length, timer.isPending()]).toEqual([2, false]);
	});

	test("opens the document again after the core ended it as interrupted", () => {
		const server = new FakeServer();
		const { channels } = channelsOf(server);
		channels.openDocument(WORKSPACE, OBJECT, () => {});
		server.accept();
		server.answer(documentOpened(new Y.Doc(), new Uint8Array([0])));

		server.answer({
			type: "document_ended",
			workspace: WORKSPACE,
			object: OBJECT,
			reason: "interrupted",
		});

		expect(
			server.latest.sent.map((frame) => sentFrame.parse(frame).type),
		).toEqual(["open_document", "open_document"]);
	});

	test("replaces the doc by the stored state and sends nothing of the old one when the reconnected instance opens it as another document", () => {
		const server = new FakeServer();
		const { channels, timer } = channelsOf(server);
		const statuses: string[] = [];
		const session = channels.openDocument(WORKSPACE, OBJECT, (status) =>
			statuses.push(status),
		);
		server.accept();
		const restored = stateOf("Snapshot");
		server.answer(
			documentOpenedAs(
				"1",
				editedFrom(restored, " edited"),
				new Uint8Array([0]),
			),
		);
		server.drop();
		timer.expire();
		server.accept();
		const reopening = sentOpenOf.parse(server.latest.sent[0]);

		server.answer(documentOpenedAs("2", restored, new Uint8Array([0])));

		expect(reopening.documentId).toBe("1");
		expect(session.doc.getText("body").toString()).toBe("Snapshot");
		expect(editsIn(server.latest.sent)).toEqual([]);
		expect(statuses).toEqual(["opened", "opened"]);
	});

	test("sends the local changes of a replaced doc as edits of the document the instance opened it as", () => {
		const server = new FakeServer();
		const { channels, timer } = channelsOf(server);
		const session = channels.openDocument(WORKSPACE, OBJECT, () => {});
		server.accept();
		const restored = stateOf("Snapshot");
		server.answer(
			documentOpenedAs(
				"1",
				editedFrom(restored, " edited"),
				new Uint8Array([0]),
			),
		);
		server.drop();
		timer.expire();
		server.accept();
		server.answer(documentOpenedAs("2", restored, new Uint8Array([0])));

		session.doc.getText("body").insert(8, "!");
		const [edit, ...moreEdits] = editsIn(server.latest.sent);
		if (edit !== undefined) Y.applyUpdate(restored, bytesOfBase64(edit.update));

		expect(edit?.documentId).toBe("2");
		expect(moreEdits).toEqual([]);
		expect(restored.getText("body").toString()).toBe("Snapshot!");
	});

	test("opens the document again when the core refuses an edit addressed to a document it replaced", () => {
		const server = new FakeServer();
		const { channels } = channelsOf(server);
		const statuses: string[] = [];
		channels.openDocument(WORKSPACE, OBJECT, (status) => statuses.push(status));
		server.accept();
		server.answer(documentOpenedAs("1", stateOf("Draft"), new Uint8Array([0])));

		server.answer({
			type: "document_refused",
			workspace: WORKSPACE,
			object: OBJECT,
			reason: "document_replaced",
		});

		expect(statuses).toEqual(["opened"]);
		expect(
			server.latest.sent.map((frame) => sentFrame.parse(frame).type),
		).toEqual(["open_document", "open_document"]);
	});

	test("closes a document once the last view that opened it closes it", () => {
		const server = new FakeServer();
		const { channels } = channelsOf(server);
		const first = channels.openDocument(WORKSPACE, OBJECT, () => {});
		const second = channels.openDocument(WORKSPACE, OBJECT, () => {});
		server.accept();

		first.close();
		const afterFirst = server.latest.sent.length;
		second.close();

		expect(first.doc).toBe(second.doc);
		expect(afterFirst).toBe(1);
		expect(server.latest.sent.at(-1)).toEqual({
			type: "close_document",
			workspace: WORKSPACE,
			object: OBJECT,
		});
	});
});
