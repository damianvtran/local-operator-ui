import { formatDate, formatTime } from "@shared/i18n";
import type { Timeline } from "./inline-ui-parts";

// A date is normally an opaque authored label. Only an entire, unambiguous
// stamp qualifies; never feed free-form prose to Date.parse or infer today.
const DAY = /^\d{4}-\d{2}-\d{2}$/;
const UTC_CONTEXT = /^(.+?)\s+\(((\d{4}-\d{2}-\d{2}) UTC)\)$/i;
const STAMP =
	/^(?:(\d{4}-\d{2}-\d{2})[T ])?((?:[01]\d|2[0-3]):[0-5]\d(?::[0-5]\d(?:\.\d{1,3})?)?)(Z| UTC|[+-](?:(?:0\d|1[0-3]):?[0-5]\d|14:?00))?$/i;
const INTERVAL = /\s*(?:[–—/]|\s-\s|-(?=\d\d:\d\dZ$))\s*/i;
const APPROXIMATE = /^[~≈]\s*/;
const ENGLISH = /^en(?:-|$)/i;
const OFFSET = /^[+-]/;
const UNKNOWN_OFFSET = /^-00:?00$/;

function validDay(day: string) {
	// ISO parsing can silently normalise February 30 to March 2.
	const date = new Date(`${day}T00:00Z`);
	return Number.isFinite(date.getTime()) && date.toISOString().startsWith(day);
}

function instant(stamp: RegExpExecArray, day: string, zone: string) {
	if (!validDay(day) || UNKNOWN_OFFSET.test(zone)) return null;
	const suffix = zone.toUpperCase() === " UTC" ? "Z" : zone;
	return new Date(`${day}T${stamp[2]}${suffix}`);
}

const calendar = {
	weekday: "long",
	month: "short",
	day: "numeric",
	year: "numeric",
} as const;

/** Source values remain untouched for the detail, data disclosure and export. */
export function timelinePresentation(value: Timeline, locale: string) {
	const context = UTC_CONTEXT.exec(value.title);
	const sourceDay = context && validDay(context[3]) ? context[3] : undefined;
	let usedContext = false;
	const sources = value.events.map(({ date }) => date);
	const dates = value.events.map(({ date }, index) => {
		if (DAY.test(date) && validDay(date)) {
			// A calendar day has no zone; converting its midnight would change it.
			return formatDate(
				new Date(`${date}T00:00Z`),
				{ ...calendar, timeZone: "UTC" },
				locale,
			);
		}
		const approximate = date.match(APPROXIMATE)?.[0] ?? "";
		const parts = date.slice(approximate.length).split(INTERVAL);
		const first = STAMP.exec(parts[0]);
		const last = parts.length === 2 ? STAMP.exec(parts[1]) : null;
		if (!first || (parts.length !== 1 && !last)) return date;
		const day = first[1] ?? sourceDay;
		const zone =
			first[3] ?? last?.[3] ?? (!first[1] && sourceDay ? "Z" : undefined);
		if (!day || !zone || (!first[1] && OFFSET.test(zone))) return date;
		const start = instant(first, day, zone);
		if (!start) return date;
		const end = last && instant(last, last[1] ?? day, last[3] ?? zone);
		if (last && !end) return date;
		if (end && end < start) {
			// A short clock range can straddle midnight in its source zone.
			// Never repair reversed dates or conflicting explicit offsets.
			if (last?.[1] || (last?.[3] && last[3] !== zone)) return date;
			end.setUTCDate(end.getUTCDate() + 1);
		}
		if (!first[1] && context) {
			usedContext = true;
			sources[index] = `${context[2]} ${date}`;
		}
		const seconds = first[2].length > 5 || (last && last[2].length > 5);
		const clock: Intl.DateTimeFormatOptions = {
			hour: "numeric",
			minute: "2-digit",
			second: seconds ? "2-digit" : undefined,
			hour12: ENGLISH.test(locale) ? true : undefined,
			timeZoneName: "shortGeneric",
		};
		// Keep the day and the clock on separate preview lines: a lone AM/PM
		// or zone dangling on line two makes adjacent dates hard to compare.
		const dayLabel = formatDate(start, calendar, locale);
		if (end && start.toDateString() !== end.toDateString()) {
			const options = { ...calendar, ...clock, timeZoneName: "short" } as const;
			return `${approximate}${formatDate(start, options, locale)} – ${formatDate(end, options, locale)}`;
		}
		let time: string;
		if (!end) time = formatTime(start, clock, locale);
		else if (start.getTimezoneOffset() !== end.getTimezoneOffset()) {
			// formatRange can collapse the repeated hour at a DST fold.
			clock.timeZoneName = "shortOffset";
			time = `${formatTime(start, clock, locale)} – ${formatTime(end, clock, locale)}`;
		} else
			time = new Intl.DateTimeFormat(locale, clock).formatRange(start, end);
		return `${dayLabel}\n${approximate}${time}`;
	});
	return {
		title: usedContext && context ? context[1] : value.title,
		sourceContext: usedContext ? context?.[2] : undefined,
		dates,
		sources,
	};
}
