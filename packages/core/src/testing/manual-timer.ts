import type { SetTimer } from "../hook-timeout.ts";

export type ManualTimer = {
	readonly setTimer: SetTimer;
	readonly delaysMs: readonly number[];
	isPending(): boolean;
	pendingCount(): number;
	/** The delays of the timers still pending, in the order they were set. */
	pendingDelaysMs(): readonly number[];
	set(): Promise<void>;
	expire(): void;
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
			const soonest = pending.reduce<PendingTimer | undefined>(
				(found, timer) =>
					found === undefined || timer.deadlineMs < found.deadlineMs
						? timer
						: found,
				undefined,
			);
			if (soonest === undefined) throw new Error("no timer is pending");
			pending.splice(pending.indexOf(soonest), 1);
			nowMs = soonest.deadlineMs;
			soonest.expire();
		},
	};
}
