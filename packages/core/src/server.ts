import type { ServerWebSocket, WebSocketHandler } from "bun";
import { PLUGIN_FILES_PATH_PREFIX } from "./client/shell-release.ts";
import {
	type ClientAssets,
	clientResponse,
	type PluginFiles,
	pluginFileResponse,
} from "./client-assets.ts";
import { describeThrown } from "./failure-reason.ts";
import type { SetTimer } from "./hook-timeout.ts";
import { API_PATH_PREFIX, answerApiRequest, type HttpApi } from "./http-api.ts";
import type { Logger } from "./logger.ts";
import { answerMcpRequest, MCP_PATH } from "./mcp-api.ts";
import type { DatabaseCheck } from "./postgres.ts";
import {
	problemResponse,
	REQUEST_PROBLEMS,
	type UnreadyStartupStatus,
} from "./problem-details.ts";
import {
	answerRealtimeRequest,
	REALTIME_PATH,
	type RealtimeSocket,
	realtimeSocketsOf,
	type UpgradeToRealtime,
} from "./realtime-api.ts";

export const CORRELATION_ID_HEADER = "X-Correlation-ID";

export const VALID_CORRELATION_ID = /^[A-Za-z0-9._-]{1,128}$/;
const HEALTH_PATH_PREFIX = "/health/";
const LIVENESS_PATH = "/health/live";
const READINESS_PATH = "/health/ready";
const READ_METHODS: ReadonlySet<string> = new Set(["GET", "HEAD"]);

const SWITCHING_PROTOCOLS = 101;

const GOING_AWAY = 1001;

const HEALTH_STATUS = {
	alive: "alive",
	ready: "ready",
	notReady: "not_ready",
} as const;

export type StartupStatus = "started" | UnreadyStartupStatus;

type IncomingRequest = {
	readonly request: Request;
	readonly path: string;
	readonly correlationId: string;
	readonly logger: Logger;
};

export type ServerOptions = {
	readonly port: number;
	readonly logger: Logger;
	readonly checkDatabase: DatabaseCheck;
	readonly newCorrelationId: () => string;
	readonly startupStatus: () => StartupStatus;
	readonly api: HttpApi;
	readonly client: ClientAssets | null;
	readonly pluginFiles: PluginFiles;
	/** How long `stop()` lets requests in flight finish before cutting them off. */
	readonly stopDeadline: { readonly ms: number; readonly setTimer: SetTimer };
};

export type RunningServer = {
	readonly port: number;
	stop(): Promise<void>;
};

/**
 * Starts the server on `options.port`. `stop()` stops accepting connections,
 * lets every request in flight complete its response, closes every realtime
 * WebSocket with 1001 (going away) and resolves once no connection is left.
 * Requests still in flight after `options.stopDeadline` are cut off.
 */
export function startServer(options: ServerOptions): RunningServer {
	const sockets = closingWhenStopped(realtimeSocketsOf(options.api.realtime));
	const server = Bun.serve<RealtimeSocket>({
		port: options.port,
		fetch: (request, server) =>
			handleRequest(request, options, (upgraded, socket) =>
				server.upgrade(upgraded, { data: socket }),
			),
		websocket: sockets.handler,
	});
	const port = server.port;
	if (port === undefined)
		throw new Error("server is not listening on a TCP port");
	return {
		port,
		stop: async () => {
			// Without force, Bun waits for requests in flight, so that the
			// response to core.restartInstance still reaches its client, but
			// also for every open WebSocket, which only closing them ends.
			const stopped = server.stop();
			sockets.closeAll();
			const { ms, setTimer } = options.stopDeadline;
			const cancelDeadline = setTimer(() => {
				options.logger.warn("requests cut off when the server stopped", {
					afterMs: ms,
				});
				void server.stop(true);
			}, ms);
			try {
				await stopped;
			} finally {
				cancelDeadline();
			}
		},
	};
}

type ClosingWebSockets = {
	readonly handler: WebSocketHandler<RealtimeSocket>;
	closeAll(): void;
};

function closingWhenStopped(
	handler: WebSocketHandler<RealtimeSocket>,
): ClosingWebSockets {
	const open = new Set<ServerWebSocket<RealtimeSocket>>();
	let isStopped = false;
	const goAway = (socket: ServerWebSocket<RealtimeSocket>) =>
		socket.close(GOING_AWAY);
	return {
		handler: {
			...handler,
			open: (socket) => {
				// An upgrade still authenticating when the server stopped opens late.
				if (isStopped) return goAway(socket);
				open.add(socket);
				return handler.open?.(socket);
			},
			close: (socket, code, reason) => {
				open.delete(socket);
				return handler.close?.(socket, code, reason);
			},
		},
		closeAll: () => {
			isStopped = true;
			for (const socket of [...open]) goAway(socket);
		},
	};
}

async function handleRequest(
	request: Request,
	options: ServerOptions,
	upgrade: UpgradeToRealtime,
): Promise<Response | undefined> {
	const correlationId =
		acceptCorrelationId(request) ?? options.newCorrelationId();
	const logger = options.logger.with({ correlationId });
	const path = new URL(request.url).pathname;
	const response = await route(
		{ request, path, correlationId, logger },
		options,
		upgrade,
	).catch((error: unknown) => {
		logger.error("request failed", { error: describeThrown(error) });
		return problemResponse(REQUEST_PROBLEMS.internal_error, correlationId);
	});
	response?.headers.set(CORRELATION_ID_HEADER, correlationId);
	const status = response?.status ?? SWITCHING_PROTOCOLS;
	const entry = { method: request.method, path, status };
	const level = path.startsWith(HEALTH_PATH_PREFIX) ? "debug" : "info";
	logger[level]("request completed", entry);
	return response;
}

function acceptCorrelationId(request: Request): string | undefined {
	const incoming = request.headers.get(CORRELATION_ID_HEADER);
	return incoming !== null && VALID_CORRELATION_ID.test(incoming)
		? incoming
		: undefined;
}

async function route(
	incoming: IncomingRequest,
	options: ServerOptions,
	upgrade: UpgradeToRealtime,
): Promise<Response | undefined> {
	const { request, path, correlationId, logger } = incoming;
	if (request.method === "GET" && path === LIVENESS_PATH)
		return Response.json({ status: HEALTH_STATUS.alive });
	if (request.method === "GET" && path === READINESS_PATH)
		return readiness(options, logger);
	const startup = options.startupStatus();
	if (path.startsWith(API_PATH_PREFIX)) {
		if (startup !== "started")
			return problemResponse(
				REQUEST_PROBLEMS.instance_not_ready[startup],
				correlationId,
			);
		if (path === MCP_PATH) return answerMcpRequest(options.api, incoming);
		if (path === REALTIME_PATH)
			return answerRealtimeRequest(options.api, incoming, upgrade);
		return answerApiRequest(options.api, incoming);
	}
	if (!READ_METHODS.has(request.method))
		return problemResponse(REQUEST_PROBLEMS.route_not_found, correlationId);
	if (path.startsWith(PLUGIN_FILES_PATH_PREFIX) && startup !== "started")
		return problemResponse(
			REQUEST_PROBLEMS.instance_not_ready[startup],
			correlationId,
		);
	const file =
		pluginFileResponse(options.pluginFiles, path) ??
		(options.client === null
			? undefined
			: clientResponse(options.client, path));
	if (file !== undefined) return file;
	return problemResponse(REQUEST_PROBLEMS.route_not_found, correlationId);
}

async function readiness(
	{ checkDatabase, startupStatus }: ServerOptions,
	logger: Logger,
): Promise<Response> {
	const startup = startupStatus();
	if (startup === "starting") {
		logger.debug("not ready: instance starting");
		return notReady();
	}
	if (startup === "failed") {
		logger.warn("not ready: instance failed to start");
		return notReady();
	}
	const database = await checkDatabase(logger);
	if (database.reachable) return Response.json({ status: HEALTH_STATUS.ready });
	logger.warn("not ready: database unreachable", { reason: database.reason });
	return notReady();
}

function notReady(): Response {
	return Response.json({ status: HEALTH_STATUS.notReady }, { status: 503 });
}
