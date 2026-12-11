import { MINUTE_MS } from "./durations.ts";
import { quote } from "./quote.ts";

export type CronSchedule = {
	nextAfter(time: Date): Date;
	latestUpTo(time: Date): Date;
};

export type CronScheduleRead =
	| { readonly valid: true; readonly schedule: CronSchedule }
	| { readonly valid: false; readonly problem: string };

export class DueTimeOutOfRangeError extends Error {
	constructor(expression: string, time: Date) {
		super(
			`the cron schedule ${quote(expression)} has no due time within the range of dates around the time ${time.getTime()}`,
		);
		this.name = "DueTimeOutOfRangeError";
	}
}

type FieldRange = {
	readonly label: string;
	readonly min: number;
	readonly max: number;
};

const MINUTE: FieldRange = { label: "minute", min: 0, max: 59 };
const HOUR: FieldRange = { label: "hour", min: 0, max: 23 };
const DAY_OF_MONTH: FieldRange = { label: "day of month", min: 1, max: 31 };
const MONTH: FieldRange = { label: "month", min: 1, max: 12 };
const DAY_OF_WEEK: FieldRange = { label: "day of week", min: 0, max: 7 };

const SUNDAY = 0;
const SUNDAY_AS_SEVEN = 7;

const ANY = "*";

const FIELD_ITEM = /^(?:\*|(\d{1,2})(?:-(\d{1,2}))?)(?:\/(\d{1,2}))?$/;

const DAYS_OF_CALENDAR_CYCLE = 146_097;

const CALENDAR_CYCLE_MS = DAYS_OF_CALENDAR_CYCLE * 24 * 60 * MINUTE_MS;

const WHITESPACE = /\s+/;

type Fields = {
	readonly minutes: ReadonlySet<number>;
	readonly hours: ReadonlySet<number>;
	readonly daysOfMonth: ReadonlySet<number>;
	readonly months: ReadonlySet<number>;
	readonly daysOfWeek: ReadonlySet<number>;
	readonly isAnyDayOfMonth: boolean;
	readonly isAnyDayOfWeek: boolean;
};

const FIVE_FIELDS =
	"must be a cron expression of five fields: minute, hour, day of month, month and day of week";

type FieldRead =
	| { readonly valid: true; readonly values: ReadonlySet<number> }
	| { readonly valid: false; readonly problem: string };

export function readCronSchedule(expression: unknown): CronScheduleRead {
	if (typeof expression !== "string") return invalid(FIVE_FIELDS);
	const [minute, hour, dayOfMonth, month, dayOfWeek, ...rest] = expression
		.trim()
		.split(WHITESPACE);
	if (
		minute === undefined ||
		hour === undefined ||
		dayOfMonth === undefined ||
		month === undefined ||
		dayOfWeek === undefined ||
		rest.length > 0
	)
		return invalid(FIVE_FIELDS);
	const minutes = readField(minute, MINUTE);
	if (!minutes.valid) return minutes;
	const hours = readField(hour, HOUR);
	if (!hours.valid) return hours;
	const daysOfMonth = readField(dayOfMonth, DAY_OF_MONTH);
	if (!daysOfMonth.valid) return daysOfMonth;
	const months = readField(month, MONTH);
	if (!months.valid) return months;
	const daysOfWeek = readField(dayOfWeek, DAY_OF_WEEK);
	if (!daysOfWeek.valid) return daysOfWeek;
	return scheduleOf(expression, {
		minutes: minutes.values,
		hours: hours.values,
		daysOfMonth: daysOfMonth.values,
		months: months.values,
		daysOfWeek: new Set(
			[...daysOfWeek.values].map((day) =>
				day === SUNDAY_AS_SEVEN ? SUNDAY : day,
			),
		),
		isAnyDayOfMonth: dayOfMonth.startsWith(ANY),
		isAnyDayOfWeek: dayOfWeek.startsWith(ANY),
	});
}

function scheduleOf(expression: string, fields: Fields): CronScheduleRead {
	if (findDue(fields, new Date(0), FORWARD) === undefined)
		return invalid("never falls due");
	const dueFrom = (time: Date, direction: SearchDirection): Date => {
		const due = findDue(fields, time, direction);
		if (due === undefined) throw new DueTimeOutOfRangeError(expression, time);
		return due;
	};
	return {
		valid: true,
		schedule: {
			nextAfter: (time) => dueFrom(time, FORWARD),
			latestUpTo: (time) => dueFrom(time, BACKWARD),
		},
	};
}

function invalid(problem: string): CronScheduleRead {
	return { valid: false, problem };
}

function readField(text: string, range: FieldRange): FieldRead {
	const values = new Set<number>();
	for (const item of text.split(",")) {
		const itemValues = readItem(item, range);
		if (itemValues === undefined)
			return {
				valid: false,
				problem: `has the ${range.label} ${quote(text)}, which must be "*", a number, a range or a list of them within ${range.min} to ${range.max}, each with an optional step`,
			};
		for (const value of itemValues) values.add(value);
	}
	return { valid: true, values };
}

function readItem(
	item: string,
	{ min, max }: FieldRange,
): readonly number[] | undefined {
	const match = FIELD_ITEM.exec(item);
	if (match === null) return undefined;
	const [, first, last, stepText] = match;
	const from = first === undefined ? min : Number(first);
	const to =
		last !== undefined
			? Number(last)
			: first === undefined || stepText !== undefined
				? max
				: from;
	const step = stepText === undefined ? 1 : Number(stepText);
	if (from < min || to > max || from > to || step < 1) return undefined;
	const values: number[] = [];
	for (let value = from; value <= to; value += step) values.push(value);
	return values;
}

type SearchDirection = {
	first(minute: number): number;
	isWithinCycle(candidate: number, first: number): boolean;
	pastMonth(at: Date): number;
	pastDay(at: Date): number;
	pastHour(at: Date): number;
	pastMinute(at: Date): number;
};

const FORWARD: SearchDirection = {
	first: (minute) => minute + MINUTE_MS,
	isWithinCycle: (candidate, first) => candidate <= first + CALENDAR_CYCLE_MS,
	pastMonth: (at) => Date.UTC(at.getUTCFullYear(), at.getUTCMonth() + 1, 1),
	pastDay: (at) =>
		Date.UTC(at.getUTCFullYear(), at.getUTCMonth(), at.getUTCDate() + 1),
	pastHour: (at) =>
		Date.UTC(
			at.getUTCFullYear(),
			at.getUTCMonth(),
			at.getUTCDate(),
			at.getUTCHours() + 1,
		),
	pastMinute: (at) => at.getTime() + MINUTE_MS,
};

const BACKWARD: SearchDirection = {
	first: (minute) => minute,
	isWithinCycle: (candidate, first) => candidate >= first - CALENDAR_CYCLE_MS,
	pastMonth: (at) =>
		Date.UTC(at.getUTCFullYear(), at.getUTCMonth(), 1) - MINUTE_MS,
	pastDay: (at) =>
		Date.UTC(at.getUTCFullYear(), at.getUTCMonth(), at.getUTCDate()) -
		MINUTE_MS,
	pastHour: (at) =>
		Date.UTC(
			at.getUTCFullYear(),
			at.getUTCMonth(),
			at.getUTCDate(),
			at.getUTCHours(),
		) - MINUTE_MS,
	pastMinute: (at) => at.getTime() - MINUTE_MS,
};

function findDue(
	fields: Fields,
	time: Date,
	direction: SearchDirection,
): Date | undefined {
	const first = direction.first(
		Math.floor(time.getTime() / MINUTE_MS) * MINUTE_MS,
	);
	let candidate = first;
	while (direction.isWithinCycle(candidate, first)) {
		const at = new Date(candidate);
		if (!fields.months.has(at.getUTCMonth() + 1))
			candidate = direction.pastMonth(at);
		else if (!isDueOnDay(fields, at)) candidate = direction.pastDay(at);
		else if (!fields.hours.has(at.getUTCHours()))
			candidate = direction.pastHour(at);
		else if (!fields.minutes.has(at.getUTCMinutes()))
			candidate = direction.pastMinute(at);
		else return at;
	}
	return undefined;
}

function isDueOnDay(fields: Fields, at: Date): boolean {
	const onDayOfMonth = fields.daysOfMonth.has(at.getUTCDate());
	const onDayOfWeek = fields.daysOfWeek.has(at.getUTCDay());
	if (fields.isAnyDayOfMonth || fields.isAnyDayOfWeek)
		return onDayOfMonth && onDayOfWeek;
	return onDayOfMonth || onDayOfWeek;
}
