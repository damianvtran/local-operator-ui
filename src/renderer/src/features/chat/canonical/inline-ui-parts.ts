import {
	type InlineSeries,
	MAX_HIGHLIGHT_ITEMS,
	MAX_HIGHLIGHT_LABEL_LENGTH,
	decodeHighlightLabels,
	decodeInlineSeries,
	isHighlightLabel,
	isInlineNumber,
} from "./inline-series";

export type CategoryChart = {
	type: "bar" | "line" | "pie" | "histogram";
	title: string;
	unit?: string;
	data: [string, number][];
	/** Data labels emphasised as the chart's highlight. */
	highlight?: string[];
};
type Table = {
	type: "table";
	title: string;
	columns: string[];
	rows: (string | number)[][];
	highlight?: string[];
};
export type Scatter = {
	type: "scatter";
	title: string;
	xLabel: string;
	yLabel: string;
	data: [number, number][];
	/** Optional point names aligned 1:1 with `data` (shown on highlighted points). */
	labels?: string[];
	/** Exact (x, y) points emphasised as the chart's highlight. */
	highlight?: [number, number][];
};
export type Heatmap = {
	type: "heatmap";
	title: string;
	unit?: string;
	columns: string[];
	rowLabels: string[];
	rows: (number | null)[][];
	/** Row labels emphasised as the chart's highlight. */
	highlight?: string[];
	/** Column names emphasised as the chart's highlight. */
	highlightColumns?: string[];
};
type Spreadsheet = {
	type: "spreadsheet";
	title: string;
	columns: string[];
	rows: (string | number | null)[][];
	highlight?: string[];
};

/** Closed allowlist of destinations an inline `actions` card may open. */
export const INLINE_ACTION_ROUTE_TARGETS = [
	"agents",
	"agent-hub",
	"schedules",
	"projects",
	"browser",
	"library",
	"notifications",
	"team-bridge",
] as const;

export const INLINE_ACTION_SETTINGS_TARGETS = [
	"settings:general",
	"settings:models",
	"settings:integrations",
	"settings:imports",
	"settings:instructions",
	"settings:notifications",
	"settings:appearance",
	"settings:voice",
	"settings:shortcuts",
	"settings:account",
	"settings:privacy",
] as const;

export const INLINE_ACTION_TARGETS = [
	...INLINE_ACTION_ROUTE_TARGETS,
	...INLINE_ACTION_SETTINGS_TARGETS,
] as const;

export type InlineActionTarget = (typeof INLINE_ACTION_TARGETS)[number];

const INLINE_ACTION_TARGET_SET: ReadonlySet<string> = new Set(
	INLINE_ACTION_TARGETS,
);

export type InlineActionItem =
	| {
			label: string;
			description?: string;
			target: InlineActionTarget;
			prompt?: undefined;
	  }
	| {
			label: string;
			description?: string;
			prompt: string;
			target?: undefined;
	  };

export type InlineActions = {
	type: "actions";
	title: string;
	description?: string;
	items: InlineActionItem[];
};

export type InlinePreferenceTextField = {
	id: string;
	label: string;
	kind: "text";
	placeholder?: string;
	default?: string;
};

export type InlinePreferenceSingleField = {
	id: string;
	label: string;
	kind: "single";
	options: string[];
	default?: string;
};

export type InlinePreferenceMultiField = {
	id: string;
	label: string;
	kind: "multi";
	options: string[];
	default?: string[];
};

export type InlinePreferenceField =
	| InlinePreferenceTextField
	| InlinePreferenceSingleField
	| InlinePreferenceMultiField;

export type InlinePreferences = {
	type: "preferences";
	title: string;
	description?: string;
	submitLabel?: string;
	fields: InlinePreferenceField[];
};

export type InlineComputerSetup = {
	type: "computer_setup";
	title: string;
	description?: string;
	suggestedShortcut?: string;
	ctaLabel?: string;
};

export type InlineProviderLogin = {
	type: "provider-login";
	target: {
		kind: "mcp_plugin" | "model_provider";
		id: string;
	};
};
export type InlineImageGridItem = { src: string; label?: string };
export type InlineImageGrid = {
	type: "image_grid";
	title: string;
	columns: number;
	images: InlineImageGridItem[];
};

export type TimelineEvent = {
	date: string;
	label: string;
	description?: string;
};
export type Timeline = {
	type: "timeline";
	title: string;
	events: TimelineEvent[];
	highlight?: string[];
};

export type InlineUi =
	| CategoryChart
	| Scatter
	| Table
	| Spreadsheet
	| Heatmap
	| InlineSeries
	| InlineActions
	| InlinePreferences
	| InlineComputerSetup
	| InlineProviderLogin
	| InlineImageGrid
	| Timeline;
export type InlineUiPlacement = {
	offset: number;
	value: InlineUi;
	/** UTF-16 length of the fallback Markdown this widget replaces, when given. */
	span?: number;
};
export type InlineUiOverlay = { text: string; widgets: InlineUiPlacement[] };

// These bounds are the inline-ui-v1 payload schema, not transcript limits.
const MAX_ROWS = 32;
const MAX_COLUMNS = 8;
const MAX_ACTION_ITEMS = 8;
const MAX_PREFERENCE_FIELDS = 6;
const MIN_PREFERENCE_OPTIONS = 2;
const MAX_PREFERENCE_OPTIONS = 10;
const MAX_FIELD_ID_LENGTH = 64;
const MAX_SHORT_LABEL_LENGTH = 64;
const MAX_PROVIDER_LOGIN_ID_LENGTH = 64;
const PROVIDER_LOGIN_ID_RE = /^[a-z0-9][a-z0-9_-]*$/;
const MAX_PROMPT_LENGTH = 512;
const SHORTCUT_CHORD_RE = /^[A-Za-z0-9]+(?:\+[A-Za-z0-9]+)*$/;
const COMPUTER_SETUP_KEYS = new Set([
	"type",
	"title",
	"description",
	"suggestedShortcut",
	"ctaLabel",
]);
const isText = (value: unknown): value is string =>
	typeof value === "string" && value.length <= 256;
const isLabel = (value: unknown): value is string =>
	isText(value) && value.trim().length > 0;
const isShortLabel = (value: unknown): value is string =>
	typeof value === "string" &&
	value.trim().length > 0 &&
	value.length <= MAX_SHORT_LABEL_LENGTH;
const isShortcutChord = (value: unknown): value is string =>
	isShortLabel(value) && SHORTCUT_CHORD_RE.test(value.trim());
const RESERVED_FIELD_IDS = new Set([
	"__proto__",
	"constructor",
	"prototype",
	"toString",
	"valueOf",
	"hasOwnProperty",
	"__defineGetter__",
	"__defineSetter__",
	"__lookupGetter__",
	"__lookupSetter__",
]);
// Preference field ids become form-state keys and DOM ids, so restrict them to
// clean identifier slugs and explicitly reject prototype/Object.prototype names.
const FIELD_ID_RE = /^[A-Za-z0-9][A-Za-z0-9_-]*$/;
const isFieldId = (value: unknown): value is string => {
	if (typeof value !== "string" || value.length > MAX_FIELD_ID_LENGTH) {
		return false;
	}
	const trimmed = value.trim();
	return (
		trimmed.length > 0 &&
		FIELD_ID_RE.test(trimmed) &&
		!RESERVED_FIELD_IDS.has(trimmed)
	);
};
const isPrompt = (value: unknown): value is string =>
	typeof value === "string" &&
	value.trim().length > 0 &&
	value.length <= MAX_PROMPT_LENGTH;
const isNumber = isInlineNumber;

export type ResolvedInlineActionTarget =
	| { kind: "route"; path: string }
	| { kind: "settings"; panel: string };

/** Resolve a validated inline-action target into a route path or Settings panel id. */
export function resolveInlineActionTarget(
	target: InlineActionTarget,
): ResolvedInlineActionTarget {
	if (target.startsWith("settings:")) {
		return { kind: "settings", panel: target.slice("settings:".length) };
	}
	return { kind: "route", path: `/${target}` };
}

/**
 * Format answered preference fields into a natural, readable user message sent
 * back to the active conversation so Aida can respond and store them in memory.
 */
export function formatPreferencesResponse(
	card: InlinePreferences,
	values: Readonly<Record<string, string | string[]>>,
): string | null {
	const lines: string[] = [];
	for (const field of card.fields) {
		const raw = Object.prototype.hasOwnProperty.call(values, field.id)
			? values[field.id]
			: undefined;
		if (field.kind === "multi") {
			const picked = Array.isArray(raw)
				? raw.map((entry) => entry.trim()).filter(Boolean)
				: [];
			if (picked.length > 0) {
				lines.push(`- ${field.label}: ${picked.join(", ")}`);
			}
			continue;
		}
		const text = typeof raw === "string" ? raw.trim() : "";
		if (text.length > 0) {
			lines.push(`- ${field.label}: ${text}`);
		}
	}
	if (lines.length === 0) return null;
	return `${card.title}:\n${lines.join("\n")}`;
}

function decodeActions(
	title: string,
	record: Record<string, unknown>,
): InlineActions | null {
	const { description, items } = record;
	if (description !== undefined && !isText(description)) return null;
	if (
		!Array.isArray(items) ||
		items.length === 0 ||
		items.length > MAX_ACTION_ITEMS
	) {
		return null;
	}
	const decodedItems: InlineActionItem[] = [];
	for (const rawItem of items) {
		if (!rawItem || typeof rawItem !== "object" || Array.isArray(rawItem)) {
			return null;
		}
		const item = rawItem as Record<string, unknown>;
		if (!isLabel(item.label)) return null;
		if (item.description !== undefined && !isText(item.description)) {
			return null;
		}
		const hasTarget = item.target !== undefined;
		const hasPrompt = item.prompt !== undefined;
		// Strictly one of `target` or `prompt` so each tile has one unambiguous effect.
		if (hasTarget === hasPrompt) return null;
		const trimmedDesc =
			typeof item.description === "string" && item.description.trim().length > 0
				? item.description.trim()
				: undefined;
		if (hasTarget) {
			if (
				typeof item.target !== "string" ||
				!INLINE_ACTION_TARGET_SET.has(item.target)
			) {
				return null;
			}
			decodedItems.push({
				label: item.label.trim(),
				...(trimmedDesc ? { description: trimmedDesc } : {}),
				target: item.target as InlineActionTarget,
			});
		} else {
			if (!isPrompt(item.prompt)) return null;
			decodedItems.push({
				label: item.label.trim(),
				...(trimmedDesc ? { description: trimmedDesc } : {}),
				prompt: item.prompt.trim(),
			});
		}
	}
	const trimmedDescription =
		typeof description === "string" && description.trim().length > 0
			? description.trim()
			: undefined;
	return {
		type: "actions",
		title: title.trim(),
		...(trimmedDescription ? { description: trimmedDescription } : {}),
		items: decodedItems,
	};
}

function decodePreferences(
	title: string,
	record: Record<string, unknown>,
): InlinePreferences | null {
	const { description, submitLabel, fields } = record;
	if (description !== undefined && !isText(description)) return null;
	if (submitLabel !== undefined && !isLabel(submitLabel)) return null;
	if (
		!Array.isArray(fields) ||
		fields.length === 0 ||
		fields.length > MAX_PREFERENCE_FIELDS
	) {
		return null;
	}
	const seenIds = new Set<string>();
	const decodedFields: InlinePreferenceField[] = [];
	for (const rawField of fields) {
		if (!rawField || typeof rawField !== "object" || Array.isArray(rawField)) {
			return null;
		}
		const field = rawField as Record<string, unknown>;
		if (!isFieldId(field.id) || !isLabel(field.label)) return null;
		const id = field.id.trim();
		if (seenIds.has(id)) return null;
		seenIds.add(id);
		const label = field.label.trim();
		if (field.kind === "text") {
			if (field.placeholder !== undefined && !isText(field.placeholder)) {
				return null;
			}
			if (field.default !== undefined && !isText(field.default)) {
				return null;
			}
			decodedFields.push({
				id,
				label,
				kind: "text",
				...(typeof field.placeholder === "string" &&
				field.placeholder.trim().length > 0
					? { placeholder: field.placeholder.trim() }
					: {}),
				...(typeof field.default === "string"
					? { default: field.default }
					: {}),
			});
			continue;
		}
		if (field.kind === "single" || field.kind === "multi") {
			if (
				!Array.isArray(field.options) ||
				field.options.length < MIN_PREFERENCE_OPTIONS ||
				field.options.length > MAX_PREFERENCE_OPTIONS ||
				!field.options.every(isLabel)
			) {
				return null;
			}
			const options = field.options.map((opt) => opt.trim());
			const optionSet = new Set(options);
			if (optionSet.size !== options.length) return null;
			if (field.kind === "single") {
				if (field.default !== undefined) {
					if (
						typeof field.default !== "string" ||
						!optionSet.has(field.default.trim())
					) {
						return null;
					}
				}
				decodedFields.push({
					id,
					label,
					kind: "single",
					options,
					...(typeof field.default === "string"
						? { default: field.default.trim() }
						: {}),
				});
			} else {
				let defaults: string[] | undefined;
				if (field.default !== undefined) {
					if (
						!Array.isArray(field.default) ||
						field.default.length > options.length ||
						!field.default.every(
							(entry): entry is string =>
								typeof entry === "string" && optionSet.has(entry.trim()),
						)
					) {
						return null;
					}
					const normalized = field.default.map((entry) => entry.trim());
					const uniqueDefaults = Array.from(new Set(normalized));
					if (uniqueDefaults.length !== normalized.length) {
						return null;
					}
					defaults = uniqueDefaults;
				}
				decodedFields.push({
					id,
					label,
					kind: "multi",
					options,
					...(defaults ? { default: defaults } : {}),
				});
			}
			continue;
		}
		return null;
	}
	const trimmedDescription =
		typeof description === "string" && description.trim().length > 0
			? description.trim()
			: undefined;
	const trimmedSubmitLabel =
		typeof submitLabel === "string" ? submitLabel.trim() : undefined;
	return {
		type: "preferences",
		title: title.trim(),
		...(trimmedDescription ? { description: trimmedDescription } : {}),
		...(trimmedSubmitLabel ? { submitLabel: trimmedSubmitLabel } : {}),
		fields: decodedFields,
	};
}

function decodeComputerSetup(
	title: string,
	record: Record<string, unknown>,
): InlineComputerSetup | null {
	for (const key of Object.keys(record)) {
		if (!COMPUTER_SETUP_KEYS.has(key)) return null;
	}
	const { description, suggestedShortcut, ctaLabel } = record;
	if (description !== undefined && !isText(description)) return null;
	if (suggestedShortcut !== undefined && !isShortcutChord(suggestedShortcut)) {
		return null;
	}
	if (ctaLabel !== undefined && !isShortLabel(ctaLabel)) return null;
	const trimmedDescription =
		typeof description === "string" && description.trim().length > 0
			? description.trim()
			: undefined;
	const normalizedShortcut =
		typeof suggestedShortcut === "string"
			? suggestedShortcut.trim().toLowerCase()
			: undefined;
	const trimmedCtaLabel =
		typeof ctaLabel === "string" ? ctaLabel.trim() : undefined;
	return {
		type: "computer_setup",
		title: title.trim(),
		...(trimmedDescription ? { description: trimmedDescription } : {}),
		...(normalizedShortcut ? { suggestedShortcut: normalizedShortcut } : {}),
		...(trimmedCtaLabel ? { ctaLabel: trimmedCtaLabel } : {}),
	};
}

const MAX_GRID_IMAGES = 16;
const MAX_GRID_SRC_LENGTH = 1024;
const MAX_GRID_LABEL_LENGTH = 128;

// Paths never carry control/format/surrogate/private-use codes, bidi overrides,
// unassigned code points or markup delimiters: those let a model disguise one
// path as another or break out of a Markdown/URL context when a fallback renders
// alongside it. Matches Python `unicodedata.category(ch).startswith("C")` per
// CODE POINT (not UTF-16 code unit), so astral letters and emoji (category So/Lo,
// e.g. CJK Ext-B or 📊) in filenames stay valid, exactly as core's validator and
// `project_inline_ui` treat them.
const GRID_PATH_FORBIDDEN_CHAR_RE = /[\p{C}\P{Assigned}]/u;
const hasGridPathForbiddenChar = (value: string): boolean =>
	GRID_PATH_FORBIDDEN_CHAR_RE.test(value);

const hasControlChar = (value: string): boolean => {
	for (let i = 0; i < value.length; i++) {
		const c = value.charCodeAt(i);
		if (c < 0x20 || (c >= 0x7f && c <= 0x9f)) return true;
	}
	return false;
};

function isGridSrc(value: unknown): value is string {
	// Core's Python validator rejects every category-C format char including
	// U+FEFF (BOM); JS String.trim() strips U+FEFF, so reject it BEFORE trimming.
	if (typeof value !== "string" || value.includes("\uFEFF")) return false;
	const s = value.trim();
	if (s.length === 0 || s.length > MAX_GRID_SRC_LENGTH) return false;
	const rooted =
		(s.startsWith("/") && !s.startsWith("//")) || s.startsWith("~/");
	if (!rooted) return false;
	if (s.split("/").includes("..")) return false;
	if (s.includes("<") || s.includes(">")) return false;
	return !hasGridPathForbiddenChar(s);
}

function isGridLabel(value: unknown): value is string {
	if (typeof value !== "string" || hasControlChar(value)) return false;
	const t = value.trim();
	return t.length > 0 && t.length <= MAX_GRID_LABEL_LENGTH;
}

/** Closed `image_grid` payload: local rooted paths only, normalized on decode. */
export function decodeImageGrid(
	record: Record<string, unknown>,
	title: string,
): InlineImageGrid | null {
	if (record.type !== "image_grid" || !isLabel(title)) return null;
	const { columns: rawColumns, images } = record;
	let columns = 2;
	if (rawColumns !== undefined) {
		if (
			typeof rawColumns !== "number" ||
			!Number.isInteger(rawColumns) ||
			rawColumns < 1 ||
			rawColumns > 4
		) {
			return null;
		}
		columns = rawColumns;
	}
	if (
		!Array.isArray(images) ||
		images.length < 1 ||
		images.length > MAX_GRID_IMAGES
	) {
		return null;
	}
	const items: InlineImageGridItem[] = [];
	for (const raw of images) {
		if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
		const item = raw as Record<string, unknown>;
		if (!Object.keys(item).every((k) => k === "src" || k === "label"))
			return null;
		if (!isGridSrc(item.src)) return null;
		const hasLabel = Object.prototype.hasOwnProperty.call(item, "label");
		if (hasLabel && !isGridLabel(item.label)) return null;
		items.push({
			src: (item.src as string).trim(),
			...(hasLabel ? { label: (item.label as string).trim() } : {}),
		});
	}
	return { type: "image_grid", title, columns, images: items };
}

const TIMELINE_KEYS = new Set(["type", "title", "events", "highlight"]);
const TIMELINE_EVENT_KEYS = new Set(["date", "label", "description"]);

/**
 * Closed `timeline` payload, kept byte-identical to Python's
 * `_validate_timeline` normalized output: every stored string is trimmed,
 * blank `description` is omitted, and `highlight` (1..8) checks the TRIMMED
 * length (<= 64 UTF-16 units) while `date`/`label` cap the RAW length.
 */
export function decodeTimeline(
	record: Record<string, unknown>,
	title: string,
): Timeline | null {
	if (
		record.type !== "timeline" ||
		!isLabel(title) ||
		!Object.keys(record).every((k) => TIMELINE_KEYS.has(k))
	)
		return null;
	const { events, highlight: rawHighlight } = record;
	if (!Array.isArray(events) || events.length < 1 || events.length > MAX_ROWS)
		return null;
	let highlight: string[] | undefined;
	if (rawHighlight !== undefined) {
		if (
			!Array.isArray(rawHighlight) ||
			rawHighlight.length < 1 ||
			rawHighlight.length > MAX_HIGHLIGHT_ITEMS ||
			!rawHighlight.every(
				(entry) =>
					typeof entry === "string" &&
					entry.trim().length > 0 &&
					entry.trim().length <= MAX_HIGHLIGHT_LABEL_LENGTH,
			)
		)
			return null;
		highlight = rawHighlight.map((entry) => (entry as string).trim());
	}
	const cleanEvents: TimelineEvent[] = [];
	for (const raw of events) {
		if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
		const item = raw as Record<string, unknown>;
		if (
			!Object.keys(item).every((k) => TIMELINE_EVENT_KEYS.has(k)) ||
			!isShortLabel(item.date) ||
			!isShortLabel(item.label) ||
			(item.description !== undefined && !isText(item.description))
		)
			return null;
		const description =
			typeof item.description === "string" ? item.description.trim() : "";
		cleanEvents.push({
			date: (item.date as string).trim(),
			label: (item.label as string).trim(),
			...(description ? { description } : {}),
		});
	}
	return {
		type: "timeline",
		title: title.trim(),
		events: cleanEvents,
		...(highlight !== undefined ? { highlight } : {}),
	};
}

function hasExactOwnKeys(
	record: Record<string, unknown>,
	expected: readonly string[],
): boolean {
	const keys = Reflect.ownKeys(record);
	return (
		keys.length === expected.length &&
		keys.every((key) => typeof key === "string" && expected.includes(key)) &&
		expected.every((key) =>
			Object.prototype.propertyIsEnumerable.call(record, key),
		)
	);
}

function decodeProviderLogin(
	record: Record<string, unknown>,
): InlineProviderLogin | null {
	if (
		record.type !== "provider-login" ||
		!hasExactOwnKeys(record, ["type", "target"])
	) {
		return null;
	}
	const { target } = record;
	if (!target || typeof target !== "object" || Array.isArray(target)) {
		return null;
	}
	const targetRecord = target as Record<string, unknown>;
	if (!hasExactOwnKeys(targetRecord, ["kind", "id"])) return null;
	const { kind, id } = targetRecord;
	if (
		(kind !== "mcp_plugin" && kind !== "model_provider") ||
		typeof id !== "string" ||
		id.length === 0 ||
		id.length > MAX_PROVIDER_LOGIN_ID_LENGTH ||
		id !== id.trim() ||
		!PROVIDER_LOGIN_ID_RE.test(id)
	) {
		return null;
	}
	// Rebuild the closed shape so no model-supplied presentation or auth data
	// can reach a future host adapter through the decoded value.
	return { type: "provider-login", target: { kind, id } };
}
/** Highlighted scatter points: at most 8 finite (x, y) pairs. */
function decodeScatterHighlight(
	value: unknown,
	labels?: readonly string[],
	data?: readonly [number, number][],
): [number, number][] | undefined | null {
	if (value === undefined) return undefined;
	if (!Array.isArray(value) || value.length > MAX_HIGHLIGHT_ITEMS) return null;
	const pairs: [number, number][] = [];
	const add = (x: number, y: number) => {
		if (!pairs.some(([px, py]) => px === x && py === y)) pairs.push([x, y]);
	};
	for (const entry of value) {
		/* A NAME that resolves to no point is skipped, never fatal: the chart
		   still renders, just without that emphasis - the same tolerance the
		   server has (review r2). A malformed entry of any other shape still
		   rejects the widget (closed schema). */
		if (typeof entry === "string") {
			if (!isHighlightLabel(entry) || !labels || !data) continue;
			// The server resolves names trimmed on both sides; mirror it.
			const name = entry.trim();
			const index = labels.findIndex((label) => label.trim() === name);
			const point = index >= 0 ? data[index] : undefined;
			if (point) add(point[0], point[1]);
			continue;
		}
		if (!Array.isArray(entry) || entry.length !== 2 || !entry.every(isNumber))
			return null;
		add(entry[0], entry[1]);
	}
	// Nothing resolved: omit the field entirely, the way the server drops an
	// empty highlight rather than sending an empty list (review r2).
	return pairs.length > 0 ? pairs : undefined;
}

const decodeScatterPointLabels = (
	value: unknown,
	count: number,
): string[] | undefined | null => {
	if (value === undefined) return undefined;
	if (
		!Array.isArray(value) ||
		value.length !== count ||
		!value.every(
			(item) =>
				typeof item === "string" &&
				item.trim().length > 0 &&
				item.length <= MAX_HIGHLIGHT_LABEL_LENGTH,
		)
	)
		return null;
	return value.map((item) => item as string);
};

function decode(value: unknown): InlineUi | null {
	if (!value || typeof value !== "object" || Array.isArray(value)) return null;
	const record = value as Record<string, unknown>;
	const {
		type,
		title,
		unit,
		data,
		columns,
		rows,
		rowLabels,
		xLabel,
		yLabel,
		labels,
		highlightColumns,
	} = record;
	if (type === "series") return decodeInlineSeries(record);
	// This closed payload intentionally has no title; dispatch it before the
	// title required by every pre-existing widget type.
	if (type === "provider-login") return decodeProviderLogin(record);
	if (!isLabel(title)) return null;
	if (type === "image_grid") return decodeImageGrid(record, title);
	if (type === "timeline") return decodeTimeline(record, title);
	if (type === "actions") return decodeActions(title, record);
	if (type === "preferences") return decodePreferences(title, record);
	if (type === "computer_setup") return decodeComputerSetup(title, record);
	if (
		type === "bar" ||
		type === "line" ||
		type === "pie" ||
		type === "histogram"
	) {
		if (
			(unit !== undefined && !isText(unit)) ||
			!Array.isArray(data) ||
			data.length === 0 ||
			data.length > MAX_ROWS ||
			!data.every(
				(point): point is [string, number] =>
					Array.isArray(point) &&
					point.length === 2 &&
					isLabel(point[0]) &&
					isNumber(point[1]) &&
					(type !== "pie" || point[1] > 0) &&
					(type !== "histogram" || point[1] >= 0),
			)
		)
			return null;
		const highlight = decodeHighlightLabels(record.highlight);
		if (highlight === null) return null;
		return {
			type,
			title,
			data,
			...(unit === undefined ? {} : { unit }),
			...(highlight === undefined ? {} : { highlight }),
		};
	}
	if (type === "scatter") {
		if (
			!isLabel(xLabel) ||
			!isLabel(yLabel) ||
			!Array.isArray(data) ||
			data.length === 0 ||
			data.length > MAX_ROWS ||
			!data.every(
				(point): point is [number, number] =>
					Array.isArray(point) && point.length === 2 && point.every(isNumber),
			)
		)
			return null;
		const pointLabels = decodeScatterPointLabels(labels, data.length);
		if (pointLabels === null) return null;
		const highlight = decodeScatterHighlight(
			record.highlight,
			pointLabels,
			data as [number, number][],
		);
		if (highlight === null) return null;
		return {
			type,
			title,
			xLabel,
			yLabel,
			data,
			...(pointLabels === undefined ? {} : { labels: pointLabels }),
			...(highlight === undefined ? {} : { highlight }),
		};
	}
	if (type === "table" || type === "spreadsheet" || type === "heatmap") {
		if (
			!Array.isArray(columns) ||
			columns.length === 0 ||
			columns.length > MAX_COLUMNS ||
			!columns.every(isLabel) ||
			!Array.isArray(rows) ||
			rows.length > MAX_ROWS ||
			!rows.every((row) => Array.isArray(row) && row.length === columns.length)
		)
			return null;
		if (type === "heatmap") {
			if (
				(unit !== undefined && !isText(unit)) ||
				!Array.isArray(rowLabels) ||
				rowLabels.length !== rows.length ||
				!rowLabels.every(isLabel) ||
				!rows.every((row): row is (number | null)[] =>
					row.every((cell: unknown) => cell === null || isNumber(cell)),
				)
			)
				return null;
			const highlight = decodeHighlightLabels(record.highlight);
			if (highlight === null) return null;
			const hColumns = decodeHighlightLabels(highlightColumns);
			if (hColumns === null) return null;
			return {
				type,
				title,
				columns,
				rowLabels,
				rows,
				...(unit === undefined ? {} : { unit }),
				...(highlight === undefined ? {} : { highlight }),
				...(hColumns === undefined ? {} : { highlightColumns: hColumns }),
			};
		}
		const hRows = decodeHighlightLabels(record.highlight);
		if (hRows === null) return null;
		const tableHighlight = hRows === undefined ? {} : { highlight: hRows };
		const isValue = (cell: unknown): cell is string | number =>
			isText(cell) || isNumber(cell);
		if (type === "spreadsheet") {
			if (
				!rows.every((row): row is (string | number | null)[] =>
					row.every((cell: unknown) => cell === null || isValue(cell)),
				)
			)
				return null;
			return { type, title, columns, rows, ...tableHighlight };
		}
		if (!rows.every((row): row is (string | number)[] => row.every(isValue)))
			return null;
		return { type, title, columns, rows, ...tableHighlight };
	}
	return null;
}

/** Read only negotiated typed data; reading Markdown as a widget would turn
 * archived code examples into live UI, including on an older runtime. */
export function readInlineUi(
	input: unknown,
	text: string,
	previous?: InlineUiOverlay,
	allowEmptySeed = false,
): InlineUiOverlay | undefined {
	// An ABSENT row envelope (undefined: the message map has no entry for this
	// id) is not a removal. A frame or page that omits the optional sidecar for
	// an unchanged row keeps the overlay already validated for that exact text.
	// An explicit tombstone (null), a malformed envelope or changed prose all
	// fall through to fail closed: offsets are relative to the text they were
	// validated against, so a stale placement must never survive a text change.
	if (input === undefined)
		return previous && previous.text === text && Array.isArray(previous.widgets)
			? previous
			: undefined;
	if (!input || typeof input !== "object") return;
	const overlay = input as Record<string, unknown>;
	if (
		overlay.version !== 1 ||
		overlay.text !== text ||
		!Array.isArray(overlay.widgets)
	)
		return;
	const widgets: InlineUiPlacement[] = [];
	// Track the previous accepted widget's consumed end (`offset + span`) so a
	// later placement can never overlap an earlier widget's replaced fallback.
	let lastEnd = 0;
	for (const raw of overlay.widgets) {
		if (!raw || typeof raw !== "object") continue;
		const { offset, payload, span } = raw as Record<string, unknown>;
		if (
			typeof offset !== "number" ||
			!Number.isInteger(offset) ||
			offset < lastEnd ||
			offset > text.length
		)
			continue;
		if (span !== undefined) {
			// An invalid span degrades to NO widget rather than a point insert:
			// dropping `span` alone would paint the grid AND the fallback `F`.
			if (
				typeof span !== "number" ||
				!Number.isInteger(span) ||
				span < 0 ||
				offset + span > text.length
			)
				continue;
			const end = offset + span;
			if (end !== text.length && text[end] !== "\n" && text[end] !== "\r")
				continue;
		}
		// A UTF-16 offset can fall inside a Unicode code point in a malformed
		// frame. The producer removes a Markdown block, so its boundary is
		// always the start of a line (or EOF), never inside a prose token.
		if (
			offset !== 0 &&
			offset !== text.length &&
			text[offset - 1] !== "\n" &&
			text[offset - 1] !== "\r"
		)
			continue;
		const value = decode(payload);
		if (!value) continue;
		// Only `image_grid` and `timeline` own a span (replacing their fallback
		// `F`): a span-owner with omitted or zero span would paint both the widget
		// AND `F`, while a forged span on a point widget would swallow prose (or
		// `F`) it never owned.
		const ownsSpan = value.type === "image_grid" || value.type === "timeline";
		if (ownsSpan ? !span : span !== undefined) continue;
		lastEnd = offset + (span ?? 0);
		// Fixed key order keeps JSON.stringify equality stable across deltas.
		widgets.push({
			offset,
			value,
			...(span !== undefined ? { span } : {}),
		});
	}
	// Only an explicitly empty v1 row on the snapshot seed path attests
	// cumulative prose. A non-empty list of invalid widgets is not a seed.
	if (!widgets.length && !(allowEmptySeed && overlay.widgets.length === 0))
		return;
	// A normal appended delta repeats the same widgets against longer prose.
	// Keep values stable so memoized figures don't repaint on every token; a
	// reconciled page with the exact same text can keep the entire object.
	const sameWidgets =
		previous && JSON.stringify(previous.widgets) === JSON.stringify(widgets);
	if (sameWidgets)
		return previous.text === text
			? previous
			: { text, widgets: previous.widgets };
	return { text, widgets };
}

/** The message map belongs to the page/frame, not to a journal row. Do not
 * use an inherited property or let a non-v1 envelope change the row. */
export function inlineUiForRow(input: unknown, id: string): unknown {
	if (!input || typeof input !== "object") return;
	const { version, messages } = input as Record<string, unknown>;
	if (
		version !== 1 ||
		!messages ||
		typeof messages !== "object" ||
		Array.isArray(messages)
	)
		return;
	return Object.getOwnPropertyDescriptor(messages, id)?.value;
}
