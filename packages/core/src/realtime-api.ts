import type { ServerWebSocket, WebSocketHandler } from "bun";
import type { ApiRequest } from "./api-request.ts";
import { UNLIMITED_TOKEN_SCOPE } from "./api-tokens.ts";
import { describeThrown } from "./failure-reason.ts";
import { authenticateCaller, type HttpApi } from "./http-api.ts";
import { parseJsonText } from "./json-text.ts";
import type { Logger } from "./logger.ts";
import {
	type Problem,
	problemResponse,
	REQUEST_PROBLEMS,
} from "./problem-details.ts";
import {
	bytesOfBase64,
	type ClientFrame,
	clientFrameSchema,
	MAX_CLIENT_FRAME_BYTES,
} from "./realtime-frames.ts";
import type {
	RealtimeCaller,
	RealtimeConnection,
	RealtimeHub,
} from "./realtime-hub.ts";

export const REALTIME_PATH = "/api/realtime";

const REALTIME_METHOD = "GET";

const POLICY_VIOLATION = 1008;

const INTERNAL_ERROR = 1011;

const REALTIME_METHOD_NOT_ALLOWED: Problem = {
	...REQUEST_PROBLEMS.method_not_allowed,
	detail: "the realtime path only accepts GET",
};

export type RealtimeSocket = {
	readonly caller: RealtimeCaller;
	readonly logger: Logger;
	connection: RealtimeConnection | null;
};

export type UpgradeToRealtime = (
	request: Request,
	socket: RealtimeSocket,
) => boolean;

function isOwnOrigin(request: Request): boolean {
	const origin = request.headers.get("Origin");
	const host = request.headers.get("Host");
	if (origin === null || host === null || !URL.canParse(origin)) return false;
	return new URL(origin).host === host;
}

export async function answerRealtimeRequest(
	api: Pick<HttpApi, "authenticate" | "sessions">,
	incoming: Omit<ApiRequest, "path">,
	upgrade: UpgradeToRealtime,
): Promise<Response | undefined> {
	const { request, correlationId, logger } = incoming;
	if (request.method !== REALTIME_METHOD) {
		const response = problemResponse(
			REALTIME_METHOD_NOT_ALLOWED,
			correlationId,
		);
		response.headers.set("Allow", REALTIME_METHOD);
		return response;
	}
	const authentication = await authenticateCaller(api, incoming);
	if (!authentication.authenticated) return authentication.response;
	if (authentication.apiToken === null && !isOwnOrigin(request)) {
		logger.warn("request refused", { reason: "foreign_origin" });
		return problemResponse(REQUEST_PROBLEMS.foreign_origin, correlationId);
	}
	const caller: RealtimeCaller = {
		actor: authentication.actor,
		workspaces: (authentication.apiToken?.scope ?? UNLIMITED_TOKEN_SCOPE)
			.workspaces,
	};
	if (upgrade(request, { caller, logger, connection: null })) return undefined;
	return problemResponse(REQUEST_PROBLEMS.websocket_required, correlationId);
}

function refuseFrame(socket: ServerWebSocket<RealtimeSocket>): void {
	socket.data.logger.warn("realtime frame refused", {
		reason: "invalid_frame",
	});
	socket.close(POLICY_VIOLATION, "invalid_frame");
}

function failDocument(
	socket: ServerWebSocket<RealtimeSocket>,
	error: unknown,
): void {
	socket.data.logger.error("realtime document failed", {
		error: describeThrown(error),
	});
	socket.close(INTERNAL_ERROR, "internal_error");
}

function clientFrameOf(message: string | Buffer): ClientFrame | undefined {
	if (typeof message !== "string") return undefined;
	const text = parseJsonText(message);
	const frame = clientFrameSchema.safeParse(
		text.parsed ? text.value : undefined,
	);
	return frame.success ? frame.data : undefined;
}

function receive(
	socket: ServerWebSocket<RealtimeSocket>,
	connection: RealtimeConnection,
	message: string | Buffer,
): void {
	const frame = clientFrameOf(message);
	if (frame === undefined) {
		refuseFrame(socket);
		return;
	}
	switch (frame.type) {
		case "subscribe":
			connection
				.subscribe(frame.workspace, frame.channel)
				.catch((error: unknown) => {
					socket.data.logger.error("realtime subscription failed", {
						error: describeThrown(error),
					});
					socket.close(INTERNAL_ERROR, "internal_error");
				});
			return;
		case "unsubscribe":
			connection.unsubscribe(frame.workspace, frame.channel);
			return;
		case "enter":
			connection
				.enter(frame.workspace, frame.object, {
					cursor: frame.cursor,
					selection: frame.selection,
				})
				.catch((error: unknown) => {
					socket.data.logger.error("realtime presence failed", {
						error: describeThrown(error),
					});
					socket.close(INTERNAL_ERROR, "internal_error");
				});
			return;
		case "leave":
			connection.leave(frame.workspace, frame.object);
			return;
		case "open_document":
			connection
				.openDocument(frame.workspace, frame.object, {
					stateVector: bytesOfBase64(frame.stateVector),
					documentId: frame.documentId ?? null,
				})
				.catch((error: unknown) => failDocument(socket, error));
			return;
		case "edit_document":
			connection
				.editDocument(
					frame.workspace,
					frame.object,
					bytesOfBase64(frame.update),
					frame.documentId ?? null,
				)
				.catch((error: unknown) => failDocument(socket, error));
			return;
		case "close_document":
			connection.closeDocument(frame.workspace, frame.object);
	}
}

export function realtimeSocketsOf(
	hub: RealtimeHub,
): WebSocketHandler<RealtimeSocket> {
	return {
		maxPayloadLength: MAX_CLIENT_FRAME_BYTES,
		open: (socket) => {
			socket.data.connection = hub.connect(
				socket.data.caller,
				(frame) => {
					socket.send(JSON.stringify(frame));
				},
				socket.data.logger,
			);
		},
		message: (socket, message) => {
			const { connection } = socket.data;
			if (connection !== null) receive(socket, connection, message);
		},
		close: (socket) => {
			socket.data.connection?.close();
		},
	};
}
