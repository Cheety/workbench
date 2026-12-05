import type { ServerWebSocket, WebSocketHandler } from "bun";
import { z } from "zod";
import { UNLIMITED_TOKEN_SCOPE } from "./api-tokens.ts";
import { describeThrown } from "./failure-reason.ts";
import {
	type ApiRequest,
	authenticateCaller,
	type HttpApi,
} from "./http-api.ts";
import { parseJsonText } from "./json-text.ts";
import type { Logger } from "./logger.ts";
import {
	type Problem,
	problemResponse,
	REQUEST_PROBLEMS,
} from "./problem-details.ts";
import type {
	RealtimeCaller,
	RealtimeConnection,
	RealtimeHub,
} from "./realtime-hub.ts";

export const REALTIME_PATH = "/api/realtime";

const REALTIME_METHOD = "GET";

const MAX_CLIENT_FRAME_BYTES = 4_096;

const POLICY_VIOLATION = 1008;

const INTERNAL_ERROR = 1011;

const REALTIME_METHOD_NOT_ALLOWED: Problem = {
	...REQUEST_PROBLEMS.method_not_allowed,
	detail: "the realtime path only accepts GET",
};

const clientFrameSchema = z.discriminatedUnion("type", [
	z.object({
		type: z.literal("subscribe"),
		workspace: z.string(),
		channel: z.string(),
	}),
	z.object({
		type: z.literal("unsubscribe"),
		workspace: z.string(),
		channel: z.string(),
	}),
]);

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

/**
 * Upgrades a request of an authenticated caller on the realtime path to a
 * WebSocket; answers with a problem otherwise. A browser authenticates with
 * its session cookie and must open the WebSocket from the shell's own origin.
 */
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

function clientFrameOf(
	message: string | Buffer,
): z.infer<typeof clientFrameSchema> | undefined {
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
	const { type, workspace, channel } = frame;
	switch (type) {
		case "subscribe":
			connection.subscribe(workspace, channel).catch((error: unknown) => {
				socket.data.logger.error("realtime subscription failed", {
					error: describeThrown(error),
				});
				socket.close(INTERNAL_ERROR, "internal_error");
			});
			return;
		case "unsubscribe":
			connection.unsubscribe(workspace, channel);
	}
}

/** Connects every upgraded WebSocket to the hub for as long as it is open. */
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
