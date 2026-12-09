import type { SetTimer } from "../hook-timeout.ts";

export type ManualTimer = {
	readonly setTimer: SetTimer;
	readonly delaysMs: readonly number[];
	isPending(): boolean;
	pendingCount(): number;
	pendingDelaysMs(): readonly number[];
	set(): Promise<void>;
	expire(): void;
	advanceBy(ms: number): void;
};

type PendingTimer = {
	readonly expire: () => void;
	readonly delayMs: number;
	readonly deadlineMs: number;
};

export function manualTimer(): ManualTimer {
	const delaysMs: number[] = [];
	const pending: PendingTimer[] = [];
	let nowMs = 0;
	let announce: (() => void) | undefined;
	const fire = (timer: PendingTimer) => {
		pending.splice(pending.indexOf(timer), 1);
		nowMs = timer.deadlineMs;
		timer.expire();
	};
	return {
		setTimer: (expire, delayMs) => {
			delaysMs.push(delayMs);
			const timer = { expire, delayMs, deadlineMs: nowMs + delayMs };
			pending.push(timer);
			announce?.();
			announce = undefined;
			return () => {
				const index = pending.indexOf(timer);
				if (index !== -1) pending.splice(index, 1);
			};
		},
		delaysMs,
		isPending: () => pending.length > 0,
		pendingCount: () => pending.length,
		pendingDelaysMs: () => pending.map(({ delayMs }) => delayMs),
		set: () =>
			new Promise<void>((resolve) => {
				announce = resolve;
			}),
		expire: () => {
			const soonest = soonestOf(pending);
			if (soonest === undefined) throw new Error("no timer is pending");
			fire(soonest);
		},
		advanceBy: (ms) => {
			const targetMs = nowMs + ms;
			for (
				let soonest = soonestOf(pending);
				soonest !== undefined && soonest.deadlineMs <= targetMs;
				soonest = soonestOf(pending)
			)
				fire(soonest);
			nowMs = targetMs;
		},
	};
}

function soonestOf(pending: readonly PendingTimer[]): PendingTimer | undefined {
	return pending.reduce<PendingTimer | undefined>(
		(found, timer) =>
			found === undefined || timer.deadlineMs < found.deadlineMs
				? timer
				: found,
		undefined,
	);
}
