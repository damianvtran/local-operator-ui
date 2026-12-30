import { MessageInput } from "@shared/components/composer/message-input";
import "../components/story-electron-shim";
import type { Meta, StoryObj } from "@storybook/react";
import { waitFor } from "@storybook/test";
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import {
	type ComputerShortcutState,
	formatComputerShortcutDisplay,
	validateComputerShortcut,
} from "../../../../../shared/computer-use";
import { CanonicalTranscript } from "./canonical-transcript";
import type { ComposeInlineReply } from "./inline-ui-context";
import {
	EMPTY_TRANSCRIPT,
	applyEvent,
	applyHistoryPage,
} from "./transcript-reducer";

// This uses only the negotiated wire shape and production folds: no story
// supplies predecoded figures to the view or interprets a lop-ui fence.
const bar = {
	type: "bar",
	title: "Revenue by region",
	unit: "USD thousands",
	data: [
		["North America", 240],
		["Europe", 180],
		["Asia Pacific", 125],
	],
};
const line = {
	type: "line",
	title: "Month-over-month change",
	unit: "%",
	data: [
		["January", -4],
		["February", 2],
		["March", 1],
		["April", 8],
	],
};
const table = {
	type: "table",
	title: "Regional breakdown",
	columns: ["Region", "Revenue", "Renewals", "New accounts"],
	rows: [
		["North America", 240, 32, 18],
		["Europe", 180, 23, 12],
	],
};
const pie = {
	type: "pie",
	title: "Renewals by plan",
	unit: "accounts",
	data: [
		["Team", 42],
		["Individual", 28],
		["Enterprise", 18],
		["Education", 12],
	],
};
const scatter = {
	type: "scatter",
	title: "Response time by workload",
	xLabel: "Requests per second",
	yLabel: "Response time (ms)",
	data: [
		[8, 29],
		[15, 55],
		[21, 45],
		[28, 72],
		[36, 60],
		[42, 95],
	],
};
const heatmap = {
	type: "heatmap",
	title: "Support queue by shift",
	unit: "tickets",
	columns: ["Morning", "Afternoon", "Evening"],
	rowLabels: ["Monday", "Tuesday", "Wednesday"],
	rows: [
		[3, 18, 7],
		[6, 24, 12],
		[null, 15, 0],
	],
};
const spreadsheet = {
	type: "spreadsheet",
	title: "April reconciliation",
	columns: ["Department", "Budget (USD)", "Actual (USD)", "Reference note"],
	rows: [
		["Operations", 2400, 2312.5, "=SUM(B2:B4)"],
		["Support", 1850, null, "Pending invoice"],
		["Research", 900, 822, "Cleared"],
	],
};
const histogram = {
	type: "histogram",
	title: "Distribution of response times",
	unit: "requests",
	data: [
		["0–24 ms", 3],
		["25–49 ms", 14],
		["50–74 ms", 27],
		["75–99 ms", 8],
		["100–124 ms", 0],
	],
};

// Highlight emphasis is never colour-only: the mark takes the accent-contrast
// ink and its label is bold. These fixtures let design review every renderer.
const highlightedBars = {
	...bar,
	title: "Revenue by region (Europe highlighted)",
	highlight: ["Europe"],
};
const highlightedLine = {
	...line,
	title: "Month-over-month change (April highlighted)",
	highlight: ["April"],
};
const highlightedPie = {
	...pie,
	title: "Renewals by plan (Team highlighted)",
	highlight: ["Team"],
};
const highlightedScatter = {
	...scatter,
	title: "Response time by workload (two points highlighted)",
	highlight: [
		[15, 55],
		[42, 95],
	],
};
const highlightedHeatmap = {
	...heatmap,
	title: "Support queue by shift (Wednesday highlighted)",
	highlight: ["Wednesday"],
};
const series = {
	type: "series",
	labels: ["January", "February", "March", "April"],
	unit: "USD thousands",
	series: [
		{ label: "Direct", values: [24, 32, 48, 41] },
		{ label: "Partners", values: [35, 26, 21, 32] },
		{ label: "Online", values: [18, 25, 29, 30] },
	],
};
const grouped = { ...series, title: "Sales by channel", mode: "grouped" };
const highlightedSeries = {
	...grouped,
	title: "Sales by channel (March and Partners highlighted)",
	highlight: ["March"],
	highlightSeries: ["Partners"],
};
/* Designer review D3: the highlight surfaces added with scatter point names,
   heatmap column emphasis, table row emphasis and line-mode series had no
   fixture, so design could not review them rendered. One story scenario
   carries all four. */
const highlightedScatterNames = {
	type: "scatter",
	title: "Response time by workload (named points highlighted)",
	xLabel: "Requests per second",
	yLabel: "Response time (ms)",
	labels: [
		"Search",
		"Indexing",
		"Ranking",
		"Chat",
		"Summaries",
		"Exports",
		"Batch scoring",
	],
	// Name-based highlights. "Batch scoring" is the rightmost point and sits
	// close to the plot's right edge, so its callout must flip to end-anchored.
	data: [
		[0, 29],
		[6, 41],
		[12, 55],
		[18, 45],
		[24, 72],
		[30, 60],
		[36, 95],
	],
	highlight: ["Indexing", "Batch scoring"],
};
const highlightedHeatmapColumns = {
	...heatmap,
	title: "Support queue by shift (Evening column highlighted)",
	highlightColumns: ["Evening"],
};
const highlightedTableRows = {
	...table,
	title: "Regional breakdown (Europe highlighted)",
	highlight: ["Europe"],
};
const highlightedSeriesLines = {
	...series,
	title: "Sales by channel (line, Online highlighted)",
	mode: "line",
	highlightSeries: ["Online"],
};
// Synthetic reproduction: all 26 grouped values are close together, but the
// same axis must still show where zero is and disclose the omitted interval.
const clustered = {
	type: "series",
	title: "Sample pass rates by group",
	mode: "grouped",
	unit: "%",
	labels: [
		"Alpha",
		"Bravo",
		"Charlie",
		"Delta",
		"Echo",
		"Foxtrot",
		"Golf",
		"Hotel",
		"India",
		"Juliet",
		"Kilo",
		"Lima",
		"Mike",
	],
	series: [
		{
			label: "Sample A",
			values: [89, 87, 94, 91, 95, 86, 93, 89, 91, 87, 96, 91, 90],
		},
		{
			label: "Sample B",
			values: [92, 85, 91, 94, 96, 88, 90, 93, 89, 91, 97, 93, 92],
		},
	],
};
const clusteredLine = {
	type: "line",
	title: "Sample pass rates over time",
	unit: "%",
	data: [
		["Mon", 87.2],
		["Tue", 91],
		["Wed", 89],
		["Thu", 96.4],
	],
};
const clusteredScatter = {
	type: "scatter",
	title: "Sample pass rates by temperature",
	xLabel: "Temperature (°F)",
	yLabel: "Pass rate (%)",
	data: [
		[71.5, 88.2],
		[74.1, 91],
		[72.4, 89],
		[75.6, 96.4],
	],
};
const horizontalRate = {
	type: "bar",
	title: "Sample changes above baseline",
	unit: "%",
	data: [85, 89, 91, 94, 90, 88, 97.25].map((n, i): [string, number] => [
		`Sample group ${i + 1}`,
		n,
	]),
};
const horizontalLoss = {
	...horizontalRate,
	title: "Sample changes below baseline",
	data: horizontalRate.data.map(([label, n]) => [label, -n]),
};
const tightRatio = {
	type: "bar",
	title: "Sample ratios by region",
	unit: "ratio",
	data: [
		["North America West", 0.9821],
		["North America East", 0.9823],
	],
};
const fractionalBars = (sign: number) => ({
	...horizontalRate,
	title: sign > 0 ? "Sample gains" : "Sample losses",
	unit: "ratio",
	data: horizontalRate.data.map(([label, n]) => [label, (sign * n) / 1000]),
});
const stacked = {
	...series,
	title: "Monthly cash movements",
	mode: "stacked",
	series: [
		{ label: "Receipts", values: [50, 60, 70, 65] },
		{ label: "Refunds", values: [-12, -9, -18, -11] },
	],
};
const percent = {
	...series,
	title: "Channel mix",
	mode: "percent",
	unit: undefined,
};
const dual = {
	...series,
	title: "Revenue and order activity",
	mode: "dual",
	rightUnit: "orders",
	series: [
		{ label: "Revenue", axis: "left", values: [62, 80, 78, 92] },
		{ label: "Orders", axis: "right", values: [128, 170, 182, 155] },
	],
};
const preciseDual = {
	...dual,
	title: "Sample revenue and order counts",
	labels: ["Mon", "Tue"],
	series: [
		{ label: "Revenue", axis: "left", values: [85, 97] },
		{
			label: "Orders",
			axis: "right",
			values: [1125899906842622, 1125899906842623],
		},
	],
};
const decimalDual = {
	...dual,
	title: "Sample revenue and response time",
	labels: ["Mon", "Tue"],
	rightUnit: "s",
	series: [
		{ label: "Revenue", axis: "left", values: [1.28, 1.82] },
		{ label: "Response time", axis: "right", values: [0.062, 0.092] },
	],
};
// The operator's report (2026-11-26): daily spend 84.04-153.66 USD with
// annotated labels. Spec acceptance: ticks 80-160, "USD" once, axis "Nov 24".
const spend = {
	type: "line",
	title: "Datadog daily allocated spend through Nov 24 (UTC)",
	unit: "USD",
	data: [
		["Nov 16", 153.66],
		["Nov 17", 143.37],
		["Nov 18", 140.61],
		["Nov 19", 141.67],
		["Nov 20", 126.94],
		["Nov 21", 118.38],
		["Nov 22 · PDF ends", 109.2],
		["Nov 23", 124.37],
		["Nov 24 · rollout", 84.04],
	],
};
// The schema's ceiling: 32 points. At 360px no two x labels may overlap.
const dense = {
	type: "line",
	title: "Daily active sessions",
	unit: "sessions",
	data: Array.from({ length: 32 }, (_, day) => [
		day < 31 ? `Oct ${day + 1}` : "Nov 1",
		Math.round(1200 + 380 * Math.sin(day / 4) + day * 18),
	]),
};
// Twelve items: six largest slices, "Other (6)" in ink-dim, table lists all 12.
const pieMany = {
	type: "pie",
	title: "Seats by plan",
	unit: "seats",
	data: [
		["Team", 420],
		["Enterprise", 310],
		["Individual", 260],
		["Education", 180],
		["Nonprofit", 95],
		["Startup", 80],
		["Agency", 40],
		["Government", 26],
		["Trial", 18],
		["Partner", 12],
		["Internal", 8],
		["Legacy", 5],
	],
};
const bigBars = {
	type: "bar",
	title: "Requests by region",
	unit: "requests",
	data: [
		["us-east-1", 182_400],
		["eu-west-1", 96_250],
		["ap-southeast-2", 41_800],
		["us-west-2", 28_120],
	],
};
const id = "sample-assistant-row";
const ts = 1_760_000_000_000;
const sample =
	"**North America led the quarter.** Europe followed with 180 thousand dollars.\n\n";
const followup =
	"Compare the regional breakdown before planning next quarter.\n\n";
const example =
	'```lop-ui\n{"type":"bar","title":"Literal example","data":[["North",7]]}\n```';
const promptChoices = {
	type: "actions",
	title: "Plan the next workshop",
	description: "Choose where to start. I’ll draft it here for you to review.",
	items: [
		{
			label: "Turn the meeting notes into a short agenda for the whole group",
			description:
				"Set aside time for questions and highlight the decisions we need to make together.",
			prompt: "Draft a workshop agenda from the meeting notes.",
		},
		{
			label:
				"Compare the proposed dates and find a time that works across time zones",
			description:
				"Show the trade-offs for each location and suggest two alternatives if there’s a conflict.",
			prompt: "Compare the proposed workshop dates across time zones.",
		},
		{
			label:
				"Write a follow-up note for people who couldn’t attend the planning session",
			description:
				"Include the reading list, open questions and a link to the shared notes.",
			prompt:
				"Draft a workshop follow-up for anyone who missed the planning session.",
		},
	],
};
const aidaActions = {
	type: "actions",
	title: "Explore Local Operator",
	description:
		"Jump straight into setup sections or pick a quick topic to walk through with Aida.",
	items: [
		{
			label: "Connect tools & plugins",
			description: "Add MCP integrations and local tools.",
			target: "settings:integrations",
		},
		{
			label: "Import past conversations",
			description: "Bring context over from other AI tools.",
			target: "settings:imports",
		},
		{
			label: "Browse Agent Hub",
			description: "Discover specialist teams and reusable skills.",
			target: "agent-hub",
		},
		{
			label: "Set up my first team",
			description: "Walk through creating a team for daily work.",
			prompt: "Help me set up my first agent team for my daily workflow.",
		},
	],
};
const aidaPreferences = {
	type: "preferences",
	title: "Tell Aida how you work",
	description:
		"Aida saves these preferences to global memory so every conversation starts with the right context.",
	submitLabel: "Save preferences",
	fields: [
		{
			id: "role",
			label: "What do you mainly work on?",
			kind: "text",
			placeholder: "e.g., Full-stack engineering, product research, ops",
		},
		{
			id: "style",
			label: "How should Aida communicate?",
			kind: "single",
			options: [
				"Concise & direct",
				"Detailed walkthroughs",
				"Proactive suggestions",
			],
			default: "Concise & direct",
		},
		{
			id: "focus",
			label: "What would you like to set up first?",
			kind: "multi",
			options: [
				"Plugins & MCP",
				"Specialist teams",
				"Import chat history",
				"Scheduled automations",
			],
			default: ["Plugins & MCP"],
		},
	],
};
const projectPreferences = {
	type: "preferences",
	title: "Plan the first project",
	description: "Choose a pace and the parts you want to review.",
	fields: [
		{
			id: "pace",
			kind: "single",
			label: "When should I check in?",
			options: ["Every day", "Each milestone"],
		},
		{
			id: "reviews",
			kind: "multi",
			label: "What should I share?",
			options: ["Designs", "Estimates", "Decisions"],
		},
		{
			id: "constraints",
			kind: "text",
			label: "Anything I should keep in mind?",
		},
	],
};
const computerSetup = {
	type: "computer_setup",
	title: "Enable Local Operator Computer",
	description:
		"Turn on the global shortcut to summon or dismiss the floating command bar from anywhere.",
	suggestedShortcut: "alt+space",
	ctaLabel: "Enable",
};
/* Widget strings are markdown source, like transcript prose; this scenario is
   the visual proof that inline spans paint styled with no literal markers. */
const markdownTable = {
	type: "table",
	title: "Coverage for `places` — **recommended**",
	columns: ["`places` mounted", "**Score**", "Notes"],
	rows: [
		[
			"Yes — `places` (nearby places routes and ETAs via Radiant Maps)",
			12,
			"~~old~~ *new* API",
		],
		[
			"No — falls back to **plain** search",
			3,
			"See [docs](https://example.com/docs)",
		],
	],
	// Raw first-column match: the highlighted row's link paints on accent/10.
	highlight: [
		"Yes — `places` (nearby places routes and ETAs via Radiant Maps)",
	],
};
/* Literal edges stay literal text: prose asterisks, snake_case, an unmatched
   backtick and inline HTML. The link cell is not a literal case - it is the
   control that shows a real anchor next to them. */
const markdownLiteralTable = {
	type: "table",
	title: "Literal edges — 2 * 3 * 4 and snake_case_name",
	columns: ["Input", "Stays text", "Notes"],
	rows: [
		["2 * 3 * 4", "snake_case_name", "two asterisks stay text"],
		[
			"unmatched `backtick",
			"<script>alert(1)</script>",
			"See [docs](https://example.com/docs)",
		],
	],
};
const markdownBar = {
	type: "bar",
	title: "Latency by **region** (`ms`)",
	unit: "ms",
	data: [
		["**Europe**", 120],
		["`US East`", 90],
		["APAC *edge*", 60],
	],
};
const markdownActions = {
	type: "actions",
	title: "**Deploy** now?",
	description: "Runs `deploy.sh` on *staging*",
	items: [
		{
			prompt: "Deploy",
			label: "**Deploy** to staging",
			description: "Uses `deploy.sh`",
		},
		{ target: "settings:general", label: "Open settings" },
	],
};
const scenarios = {
	markdownText: [markdownTable, markdownBar, markdownActions],
	markdownLiteral: [markdownLiteralTable],
	catalog: [
		sample,
		bar,
		followup,
		table,
		line,
		pie,
		scatter,
		histogram,
		heatmap,
		spreadsheet,
		grouped,
		stacked,
		percent,
		dual,
	],
	compact: [sample, dual, spreadsheet, followup],
	spend: [sample, spend, followup],
	dense: [dense],
	bars: [bigBars, histogram],
	pies: [pieMany, pie],
	grids: [scatter, heatmap],
	series: [grouped, stacked],
	clusteredAxes: [clustered, clusteredLine, clusteredScatter],
	axisOrientations: [horizontalRate, horizontalLoss, dual],
	tightRatio: [tightRatio],
	fractionalBars: [fractionalBars(1), fractionalBars(-1)],
	decimalDual: [decimalDual],
	preciseDual: [
		preciseDual,
		{
			...clusteredScatter,
			title: "Comparing sample rates",
			xLabel: "Rate (%)",
			yLabel: "Rate (%)",
		},
	],
	highlighted: [
		sample,
		highlightedBars,
		highlightedPie,
		highlightedLine,
		highlightedSeries,
		highlightedScatter,
		highlightedHeatmap,
	],
	highlightSurfaces: [
		highlightedScatterNames,
		highlightedHeatmapColumns,
		highlightedTableRows,
		highlightedSeriesLines,
	],
	interactiveTable: [sample, table, followup],
	zeroBaselines: [grouped, histogram, stacked, percent, line],
	shares: [percent, dual],
	partial: [sample, bar, followup],
	settled: [sample, bar, followup, table],
	legacy: [sample, example],
	prompts: [promptChoices],
	actions: [
		"Here are a few quick places to explore as we get your workspace tailored.\n\n",
		aidaActions,
		"\n\nStart with the preferences that will help me most.\n\n",
		aidaPreferences,
		"\n\nAnd for our first project:\n\n",
		projectPreferences,
	],
	preferences: [
		"Share a few quick details below and I will remember them across future sessions.\n\n",
		aidaPreferences,
	],
	computerSetup: [
		"Press Option+Space once enabled to summon or dismiss Local Operator Computer.\n\n",
		computerSetup,
	],
};

// Keep the production recorder, transcript insertion and Send path. The only
// substitutes are the audio source, the desktop relay and message admission;
// interacting with a story must never request access to a real microphone.
function useStorySpeech(enabled: boolean) {
	const [ready, setReady] = useState(false);
	useEffect(() => {
		if (!enabled || !navigator.mediaDevices || !window.api?.desktop) return;
		const desktop = window.api.desktop;
		const getMedia = navigator.mediaDevices.getUserMedia;
		const media = desktop.media;
		let context: AudioContext | undefined;
		navigator.mediaDevices.getUserMedia = async () => {
			if (context) await context.close();
			context = new AudioContext();
			const tone = context.createOscillator();
			const destination = context.createMediaStreamDestination();
			tone.connect(destination);
			tone.start();
			return destination.stream;
		};
		desktop.media = async (request, bytes) => {
			if (
				request.op !== "stt.transcribe" &&
				request.op !== "transcription.create"
			) {
				if (media) return media(request, bytes);
				throw new Error(
					"Only speech is configured for the inline reply fixture",
				);
			}
			return {
				kind: "json",
				status: 200,
				body: { result: { text: "I research accessible software." } },
			};
		};
		setReady(true);
		return () => {
			navigator.mediaDevices.getUserMedia = getMedia;
			desktop.media = media;
			void context?.close();
		};
	}, [enabled]);
	return ready;
}

function Fixture({
	scenario,
	width = 704,
	proseOnly = false,
	exerciseTransition = false,
	theme: _theme,
	glass: _glass,
	glassCoverage: _coverage,
	refuseFirst = false,
}: {
	scenario: keyof typeof scenarios;
	refuseFirst?: boolean;
	width?: number;
	proseOnly?: boolean;
	exerciseTransition?: boolean;
	// Consumed by Storybook's production-theme/glass decorator.
	theme?: "localOperatorLight" | "localOperatorDark";
	glass?: "on" | "off";
	glassCoverage?: "full" | "sidebars";
}) {
	const containerRef = useRef<HTMLDivElement>(null);
	const interactive =
		scenario === "actions" ||
		scenario === "preferences" ||
		scenario === "prompts";
	const replyRef = useRef<ComposeInlineReply>(null);
	const speech = useStorySpeech(interactive);
	const [sent, setSent] = useState<string[]>([]);
	const [attempts, setAttempts] = useState(0);
	const [storyId] = useState(() => `inline-story-${crypto.randomUUID()}`);
	useLayoutEffect(() => {
		if (scenario !== "computerSetup") return;
		const api = window.api as Record<string, unknown> | undefined;
		if (!api) return;
		const prev = api.computer;
		let current: ComputerShortcutState = {
			enabled: false,
			value: "",
			display: "",
			status: "unavailable",
			deliveryVerified: false,
		};
		const listeners = new Set<(state: ComputerShortcutState) => void>();
		const notify = () => {
			for (const fn of listeners) fn(current);
		};
		api.computer = {
			getShortcut: async () => current,
			validateShortcut: async (chord: string) => {
				const v = validateComputerShortcut(chord, { platform: "darwin" });
				return {
					ok: v.ok,
					normalized: v.normalized,
					display: v.display,
					status: v.ok ? "registered" : v.status,
					reason: v.ok ? undefined : v.reason,
				};
			},
			saveShortcut: async (chord: string) => {
				const trimmed = chord.trim();
				if (!trimmed) {
					current = {
						enabled: false,
						value: "",
						display: "",
						status: "unavailable",
						deliveryVerified: false,
					};
				} else {
					const v = validateComputerShortcut(trimmed, { platform: "darwin" });
					current = v.ok
						? {
								enabled: true,
								value: v.normalized,
								display:
									v.display ||
									formatComputerShortcutDisplay(v.normalized, "darwin"),
								status: "registered",
								deliveryVerified: false,
							}
						: {
								enabled: true,
								value: v.normalized || trimmed,
								display: v.display,
								status: v.status,
								deliveryVerified: false,
							};
				}
				notify();
				return current;
			},
			showHud: async () => ({ visible: true }),
			onShortcutChanged: (cb: (state: ComputerShortcutState) => void) => {
				listeners.add(cb);
				return () => listeners.delete(cb);
			},
			onStatusChanged: () => () => {},
		};
		return () => {
			api.computer = prev;
		};
	}, [scenario]);
	const storyRoot = useRef<HTMLElement>(null);
	const [progress, setProgress] = useState<"append" | "end" | "refresh">();
	useEffect(() => {
		const root = storyRoot.current;
		if (!exerciseTransition || !root) return;
		const advance = (event: Event) => {
			if (!(event instanceof CustomEvent)) return;
			const step = event.detail;
			if (step === "append" || step === "end" || step === "refresh")
				setProgress(step);
		};
		root.addEventListener("inline-fixture-step", advance);
		return () => root.removeEventListener("inline-fixture-step", advance);
	}, [exerciseTransition]);
	const transcript = useMemo(() => {
		let text = "";
		const widgets: {
			offset: number;
			payload: Exclude<
				(typeof scenarios)[keyof typeof scenarios][number],
				string
			>;
		}[] = [];
		for (const part of scenarios[scenario]) {
			if (typeof part === "string") text += part;
			else {
				widgets.push({ offset: text.length, payload: part });
				text += "\n";
			}
		}
		const overlay = (basis: string, values = widgets) =>
			!proseOnly && values.length
				? {
						version: 1,
						messages: { [id]: { version: 1, text: basis, widgets: values } },
					}
				: undefined;
		const message = (body: string) => ({
			id,
			role: "assistant",
			content: [{ type: "text", text: body }],
		});
		const durable = (basis: string, inline_ui: ReturnType<typeof overlay>) => ({
			entries: [
				{ id, ts: ts / 1000, type: "message", payload: message(basis) },
			],
			has_more: false,
			cursor_missing: false,
			inline_ui,
		});
		if (scenario !== "partial" && !exerciseTransition)
			return applyHistoryPage(EMPTY_TRANSCRIPT, durable(text, overlay(text)));
		const live = applyEvent(
			EMPTY_TRANSCRIPT,
			{
				type: "message_update",
				message: message(text),
				delta: "",
				inline_ui: overlay(text),
			},
			ts,
		);
		if (!progress) return live;
		const extra = "\n\nThe live report includes another update.";
		const continued = text + extra;
		const appended = applyEvent(
			live,
			{
				type: "message_update",
				message: message(""),
				delta: extra,
				inline_ui: overlay(continued),
			},
			ts,
		);
		if (progress === "append") return appended;
		const ended = applyEvent(
			appended,
			{
				type: "message_end",
				message: message(continued),
				inline_ui: overlay(continued),
			},
			ts,
		);
		if (progress === "end") return ended;
		return applyHistoryPage(
			ended,
			durable(
				continued,
				overlay(
					continued,
					widgets.map((widget) =>
						// A distinct valid figure payload exercises the renderer's prop refresh,
						// rather than a same-value replay the reducer can memoize away.
						widget.payload.type === "series" ||
						widget.payload.type === "spreadsheet"
							? {
									...widget,
									payload: {
										...widget.payload,
										title: `${widget.payload.title} (updated)`,
									},
								}
							: widget,
					),
				),
			),
		);
	}, [exerciseTransition, progress, proseOnly, scenario]);
	const row = transcript.records[0];
	return (
		// Mirror the shell: the compositor-like backdrop sits behind one backing,
		// and the canvas descendant stays clear under full glass.
		<main
			data-glass-region="canvas-backing"
			data-inline-attempts={attempts}
			data-inline-sends={sent.length}
			data-inline-last-send={sent.at(-1)}
			data-test-phase={
				exerciseTransition && row?.kind === "assistant"
					? row.streaming
						? "live"
						: "settled"
					: undefined
			}
			ref={storyRoot}
		>
			<div
				data-glass-region="canvas"
				className="flex h-screen max-w-full flex-col"
				style={{ width }}
			>
				<CanonicalTranscript
					transcript={transcript}
					frontend={null}
					gate={null}
					waiting={false}
					starting={false}
					loadingOlder={false}
					onLoadOlder={async () => true}
					onComposeReply={
						interactive
							? (reply) => replyRef.current?.(reply) ?? false
							: undefined
					}
					containerRef={containerRef}
					isSmallView={width === 172}
					status="live"
					failure={null}
					awaitingHydration={false}
					onReconnect={() => {}}
				/>
				{interactive && (
					<MessageInput
						conversationId={storyId}
						messages={[
							{ id: "canonical", role: "system", timestamp: new Date(0) },
						]}
						inlineReplyRef={replyRef}
						isLoading={false}
						autoFocus={false}
						isSmallView={width <= 360}
						recordingProbe={
							speech
								? { canUseRadientSpeech: true, speechBlock: "checking" }
								: undefined
						}
						onSendMessage={(text) => {
							setAttempts((value) => value + 1);
							if (refuseFirst && !attempts) return false;
							setSent((previous) => [...previous, text]);
							return true;
						}}
					/>
				)}
			</div>
		</main>
	);
}

const meta = {
	title: "Chat/Inline figures",
	component: Fixture,
	parameters: { layout: "fullscreen" },
} satisfies Meta<typeof Fixture>;
export default meta;
type Story = StoryObj<typeof meta>;

export const MarkdownText: Story = { args: { scenario: "markdownText" } };
export const MarkdownTextNarrow: Story = {
	args: { scenario: "markdownText", width: 360 },
};
export const MarkdownTextLiteral: Story = {
	args: { scenario: "markdownLiteral" },
};
export const Catalog: Story = { args: { scenario: "catalog" } };
export const Highlighted: Story = { args: { scenario: "highlighted" } };
export const HighlightedDark: Story = {
	args: { scenario: "highlighted", theme: "localOperatorDark", glass: "on" },
};
export const HighlightedLight: Story = {
	args: {
		scenario: "highlighted",
		theme: "localOperatorLight",
		glass: "off",
	},
};
export const HighlightSurfacesDark: Story = {
	args: {
		scenario: "highlightSurfaces",
		theme: "localOperatorDark",
		glass: "on",
	},
};
export const HighlightSurfacesLight: Story = {
	args: {
		scenario: "highlightSurfaces",
		theme: "localOperatorLight",
		glass: "off",
	},
};
export const HighlightSurfacesNarrow: Story = {
	args: { ...HighlightSurfacesLight.args, width: 360 },
};
export const InteractiveTable: Story = {
	args: { scenario: "interactiveTable" },
};
export const InteractiveTableLight: Story = {
	args: {
		scenario: "interactiveTable",
		theme: "localOperatorLight",
		glass: "off",
	},
};
export const ClusteredAxes: Story = { args: { scenario: "clusteredAxes" } };
export const ClusteredAxesNarrow: Story = {
	args: { scenario: "clusteredAxes", width: 360 },
};
export const AxisOrientations: Story = {
	args: { scenario: "axisOrientations" },
};
// The transcript uses 32px for its gutters. Pin the actual plot widths for
// the fallback (172), signed fractional breaks (328), and shared grid (760).
export const AxisEdgesTight: Story = {
	args: { scenario: "tightRatio", width: 204 },
};
export const AxisEdgesFractional: Story = {
	args: { scenario: "fractionalBars", width: 360 },
};
export const AxisEdgesDual: Story = {
	args: { scenario: "preciseDual", width: 792 },
};
// 532px of content gives a 181px plot; its center tests a snap boundary.
export const AxisEdgesDualDecimal: Story = {
	args: { scenario: "decimalDual", width: 564 },
};
export const ZeroBaselines: Story = { args: { scenario: "zeroBaselines" } };
export const Partial: Story = { args: { scenario: "partial" } };
export const Settled: Story = { args: { scenario: "settled" } };
export const Legacy: Story = { args: { scenario: "legacy" } };
export const GlassLight: Story = {
	args: {
		scenario: "settled",
		theme: "localOperatorLight",
		glass: "on",
		glassCoverage: "full",
	},
};
export const GlassDark: Story = {
	args: {
		scenario: "settled",
		theme: "localOperatorDark",
		glass: "on",
		glassCoverage: "full",
	},
};
export const OpaqueLight: Story = {
	args: { scenario: "settled", theme: "localOperatorLight", glass: "off" },
};
export const OpaqueDark: Story = {
	args: { scenario: "settled", theme: "localOperatorDark", glass: "off" },
};
const measureCompact: Story["play"] = ({ canvasElement }) => {
	const scroller = canvasElement.querySelector<HTMLElement>(
		"[data-lo-canonical-transcript]",
	);
	if (!scroller) throw new Error("Missing transcript scroller");
	const grids = [
		...scroller.querySelectorAll<HTMLElement>("[data-lo-inline-ui] section"),
	];
	const widths = grids
		.map(({ clientWidth, scrollWidth }) => `${clientWidth}/${scrollWidth}`)
		.join(", ");
	const reading = document.createElement("output");
	reading.classList.add("sr-only");
	reading.textContent = `Client / scroll widths: transcript ${scroller.clientWidth}/${scroller.scrollWidth}; grids ${widths || "none"}`;
	canvasElement.append(reading);
};
export const Compact: Story = {
	args: {
		scenario: "compact",
		theme: "localOperatorDark",
		glass: "on",
		glassCoverage: "full",
		width: 172,
	},
	play: measureCompact,
};
export const CompactProse: Story = {
	args: { ...Compact.args, proseOnly: true },
	play: measureCompact,
};

/** Mount the production row once and exercise actual focus/scroll, including a
 * history refresh with new same-figure props. The story fails if DOM is replaced. */
export const CompactTransition: Story = {
	args: { ...Compact.args, exerciseTransition: true },
	play: async ({ canvasElement }) => {
		const root = canvasElement.querySelector(
			"main[data-glass-region=canvas-backing]",
		);
		// The spreadsheet is the scrolling grid: chart tables now sit in a
		// collapsed "Chart data" disclosure.
		const gridSelector = '[data-lo-inline-ui="spreadsheet"] section';
		const grid = canvasElement.querySelector<HTMLElement>(gridSelector);
		if (!root || !grid || grid.scrollWidth <= grid.clientWidth)
			throw new Error("Compact transition must mount an overflowing live grid");
		grid.focus();
		grid.scrollLeft = 40;
		if (document.activeElement !== grid || grid.scrollLeft !== 40)
			throw new Error("Compact live grid did not accept focus and scroll");
		const assertContinuity = () => {
			if (
				canvasElement.querySelector(gridSelector) !== grid ||
				document.activeElement !== grid ||
				grid.scrollLeft !== 40
			)
				throw new Error("Focus, scroll or underlying grid was lost on refresh");
		};
		for (const step of ["append", "end", "refresh"] as const) {
			root.dispatchEvent(
				new CustomEvent("inline-fixture-step", { detail: step }),
			);
			await waitFor(() => {
				const body = grid.closest(".lo-markdown");
				const continued = body?.textContent?.includes("another update.");
				const settled = root.getAttribute("data-test-phase") === "settled";
				const refreshed = grid.getAttribute("aria-labelledby");
				const title =
					refreshed && document.getElementById(refreshed)?.textContent;
				if (
					!continued ||
					(step !== "append" && !settled) ||
					(step === "refresh" && !title?.includes("(updated)"))
				)
					throw new Error(`Waiting for ${step} to paint`);
				assertContinuity();
			});
		}
		const receipt = document.createElement("output");
		receipt.classList.add("sr-only");
		receipt.textContent =
			"Append, message end and durable refresh kept the focused grid and scrollLeft at 40.";
		canvasElement.append(receipt);
	},
};

/*
 * Inline chart redesign (spec: readable, interactive inline charts). One dark
 * and one light frame per surface at the wide (704) and narrow (360) widths.
 * "Fence open" is what the desktop shows while the model is still writing a
 * lop-ui block: the runtime withholds an unclosed fence from the stream
 * (`inline_ui_text._parts`), so the prose streams and the figure arrives
 * whole, at its final height, when the block closes.
 */
export const SpendDark: Story = {
	args: { scenario: "spend", theme: "localOperatorDark", glass: "on" },
};
export const SpendLight: Story = {
	args: { scenario: "spend", theme: "localOperatorLight", glass: "off" },
};
export const SpendNarrow: Story = {
	args: { ...SpendDark.args, width: 360 },
};
export const SpendFenceOpen: Story = {
	args: { scenario: "spend", theme: "localOperatorDark", proseOnly: true },
};
export const DenseDark: Story = {
	args: { scenario: "dense", theme: "localOperatorDark", glass: "on" },
};
export const DenseLight: Story = {
	args: { scenario: "dense", theme: "localOperatorLight", glass: "off" },
};
export const DenseNarrow: Story = {
	args: { ...DenseLight.args, width: 360 },
};
export const BarsDark: Story = {
	args: { scenario: "bars", theme: "localOperatorDark", glass: "on" },
};
export const BarsLight: Story = {
	args: { scenario: "bars", theme: "localOperatorLight", glass: "off" },
};
export const BarsNarrow: Story = {
	args: { ...BarsLight.args, width: 360 },
};
export const PiesDark: Story = {
	args: { scenario: "pies", theme: "localOperatorDark", glass: "on" },
};
export const PiesLight: Story = {
	args: { scenario: "pies", theme: "localOperatorLight", glass: "off" },
};
export const PiesNarrow: Story = {
	args: { ...PiesLight.args, width: 360 },
};
export const GridsDark: Story = {
	args: { scenario: "grids", theme: "localOperatorDark", glass: "on" },
};
export const GridsLight: Story = {
	args: { scenario: "grids", theme: "localOperatorLight", glass: "off" },
};
export const GridsNarrow: Story = {
	args: { ...GridsLight.args, width: 360 },
};
export const SeriesModesDark: Story = {
	args: { scenario: "series", theme: "localOperatorDark", glass: "on" },
};
export const SeriesModesLight: Story = {
	args: { scenario: "series", theme: "localOperatorLight", glass: "off" },
};
export const SeriesModesNarrow: Story = {
	args: { ...SeriesModesDark.args, width: 360 },
};
export const SharesDark: Story = {
	args: { scenario: "shares", theme: "localOperatorDark", glass: "on" },
};
export const SharesLight: Story = {
	args: { scenario: "shares", theme: "localOperatorLight", glass: "off" },
};
export const SharesNarrow: Story = {
	args: { ...SharesDark.args, width: 360 },
};
// Measure inside the real Markdown flow: an isolated component misses both
// the prose heading margins and the chart-sized gap after a paragraph.
const measureInteractive: Story["play"] = ({ canvasElement, args }) => {
	const sections = canvasElement.querySelectorAll<HTMLElement>(
		".lo-markdown > section[data-lo-inline-ui]",
	);
	const expected =
		args.scenario === "actions"
			? ["actions", "preferences", "preferences"]
			: [args.scenario === "prompts" ? "actions" : "preferences"];
	if (sections.length !== expected.length)
		throw new Error("Missing interactive cards");
	const unansweredBar = canvasElement.querySelector<HTMLElement>(
		"[data-inline-unanswered]",
	);
	const dismissAllButton = unansweredBar?.querySelector<HTMLElement>(
		"[data-inline-dismiss-all]",
	);
	const transcriptViewport = canvasElement
		.querySelector<HTMLElement>("[data-lo-canonical-transcript]")
		?.getBoundingClientRect();
	if (!unansweredBar || !dismissAllButton || !transcriptViewport)
		throw new Error(
			"Missing unanswered cards bar or dismiss-all button on interactive story",
		);
	const dismissAllRect = dismissAllButton.getBoundingClientRect();
	if (
		dismissAllRect.width !== 28 ||
		dismissAllRect.height !== 28 ||
		dismissAllRect.left < transcriptViewport.left ||
		dismissAllRect.right > transcriptViewport.right ||
		unansweredBar.scrollWidth > unansweredBar.clientWidth
	)
		throw new Error(
			`Unexpected unanswered bar geometry: ${dismissAllRect.width}x${dismissAllRect.height}, overflow ${unansweredBar.scrollWidth}/${unansweredBar.clientWidth}`,
		);
	for (const [index, section] of sections.entries()) {
		const title = section.querySelector("h3");
		const helper = title?.nextElementSibling;
		const dismiss = section.querySelector<HTMLElement>("[data-inline-dismiss]");
		const header = dismiss?.parentElement;
		const first = header?.nextElementSibling?.firstElementChild;
		if (
			section.dataset.loInlineUi !== expected[index] ||
			!title ||
			!helper ||
			!header ||
			!dismiss ||
			!first
		)
			throw new Error(
				`Missing interactive header or choices on card ${index + 1}`,
			);
		const box = section.getBoundingClientRect();
		const heading = title.getBoundingClientRect();
		const description = helper.getBoundingClientRect();
		const headerBox = header.getBoundingClientRect();
		const close = dismiss.getBoundingClientRect();
		const previous = section.previousElementSibling;
		const next = section.nextElementSibling;
		const style = getComputedStyle(section);
		const inset =
			Number.parseFloat(style.paddingTop) +
			Number.parseFloat(style.borderTopWidth);
		// Both interactive card families share the transparent todo-style hairline
		// frame (1px border, 10px radius, 12px top/side padding -> 13px inset).
		if (
			style.borderTopWidth !== "1px" ||
			style.borderTopLeftRadius !== "10px" ||
			style.backgroundColor !== "rgba(0, 0, 0, 0)" ||
			inset !== 13 ||
			section.scrollWidth > section.clientWidth
		)
			throw new Error(
				`Unexpected interactive card frame on card ${index + 1}: ${title.textContent}`,
			);
		// Only the message edges waive the 12px prose gap. Check the computed
		// margins too: a neighbouring paragraph can mask a missing margin by collapse.
		if (
			style.marginBlockStart !== (previous ? "12px" : "0px") ||
			style.marginBlockEnd !== (next ? "12px" : "0px") ||
			(previous && box.top - previous.getBoundingClientRect().bottom !== 12) ||
			(next && next.getBoundingClientRect().top - box.bottom !== 12) ||
			heading.top - box.top !== inset ||
			description.top - heading.bottom !== 4 ||
			close.top !== heading.top ||
			headerBox.bottom !== Math.max(description.bottom, close.bottom) ||
			header.scrollWidth > header.clientWidth ||
			header.scrollHeight > header.clientHeight
		)
			throw new Error(
				`Unexpected prose spacing or clipping on card ${index + 1}`,
			);
		// Dismiss and the heading/helper stack share a row. The first field or
		// action follows the taller sibling, not just the last line of helper text.
		if (section.dataset.loInlineUi === "preferences") {
			if (first.getBoundingClientRect().top - headerBox.bottom !== 12)
				throw new Error(
					`Misaligned or clipped preferences: ${title.textContent}`,
				);
			continue;
		}

		const rows = section.querySelectorAll<HTMLElement>(
			"[data-inline-action-kind]",
		);
		const viewport = section
			.closest("[data-lo-canonical-transcript]")
			?.getBoundingClientRect();
		const choices = args.scenario === "prompts" ? promptChoices : aidaActions;
		if (!viewport || rows.length !== choices.items.length)
			throw new Error("Missing framed action rows");
		const near = (actual: number, expectedValue: number) =>
			Math.abs(actual - expectedValue) <= 0.5;
		let top = headerBox.bottom + 8;
		for (const row of rows) {
			const rect = row.getBoundingClientRect();
			// The first span is the reserved keycap column for numbered prompts.
			const leading = row.querySelector("span")?.getBoundingClientRect();
			// Each action row stays inside the hairline frame with a uniform 4px moat
			// (+ 1px border = 5px from outer edge on left, right, and bottom).
			if (
				rect.top !== top ||
				!near(rect.left - box.left, 5) ||
				!near(box.right - rect.right, 5) ||
				!near(rect.width, box.width - 10) ||
				rect.left < viewport.left ||
				rect.right > viewport.right ||
				row.scrollWidth > row.clientWidth ||
				row.scrollHeight > row.clientHeight ||
				(style.direction === "rtl"
					? leading?.right !== heading.right
					: leading?.left !== heading.left)
			)
				throw new Error(`Misaligned or clipped action: ${row.textContent}`);
			top = rect.bottom;
		}
		const lastRow = rows[rows.length - 1];
		if (
			lastRow &&
			!section.querySelector('[role="alert"]') &&
			!near(box.bottom - lastRow.getBoundingClientRect().bottom, 5)
		)
			throw new Error(
				`Unexpected bottom moat on framed actions card: ${title.textContent}`,
			);
	}
};

export const ActionsDark: Story = {
	args: { scenario: "prompts", theme: "localOperatorDark", glass: "on" },
	play: measureInteractive,
};
export const ActionsLight: Story = {
	args: { scenario: "actions", theme: "localOperatorLight", glass: "off" },
	play: measureInteractive,
};
export const ActionsNarrow: Story = {
	args: { ...ActionsDark.args, width: 172 },
	play: measureInteractive,
};
export const PreferencesDark: Story = {
	args: {
		scenario: "preferences",
		theme: "localOperatorDark",
		glass: "on",
		refuseFirst: true,
	},
	play: measureInteractive,
};
export const PreferencesLight: Story = {
	args: { scenario: "preferences", theme: "localOperatorLight", glass: "off" },
	play: measureInteractive,
};
export const PreferencesNarrow: Story = {
	args: { ...PreferencesDark.args, refuseFirst: false, width: 360 },
	play: measureInteractive,
};
export const ComputerSetupDark: Story = {
	args: {
		scenario: "computerSetup",
		theme: "localOperatorDark",
		glass: "on",
	},
};
export const ComputerSetupLight: Story = {
	args: {
		scenario: "computerSetup",
		theme: "localOperatorLight",
		glass: "off",
	},
};
export const ComputerSetupNarrow: Story = {
	args: { ...ComputerSetupDark.args, width: 360 },
};
