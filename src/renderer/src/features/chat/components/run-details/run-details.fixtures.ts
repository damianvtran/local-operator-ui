/**
 * Fixture builders for the run-details stories and tests.
 *
 * These build WIRE shapes — `Array<Record<string, unknown>>` — rather than
 * `RunDetails`, so the stories exercise the same derivation the app will run and
 * not a hand-written view model that happens to look right. A fixture that
 * started from the derived shape would have made every story a picture of its own
 * input, and the omission and suppression rules would have had nothing to do.
 *
 * The whole set is covered by one test in `scripts/run-detail-model.test.mjs`
 * that derives all of it and asserts the coverage this file claims: every state
 * present, an unknown cost and context reported as absent, a default-role child
 * suppressed, a label long enough to truncate, both plans (flat and phased),
 * enough rows to trigger both overflow disclosures, and a phase all of whose rows
 * the cap sheds.
 */

import type { DesktopChildTranscriptPage } from "../../../../../../shared/desktop-session-contract";
import type { RunDetailsInput } from "./run-detail-model";

/** The instant every fixture is measured against, so frames are reproducible. */
export const FIXTURE_NOW_MS = Date.parse("2026-03-14T10:26:00Z");

/** Epoch SECONDS relative to the pinned instant — the unit `start_time` is in. */
const at = (secondsAgo: number): number => FIXTURE_NOW_MS / 1000 - secondsAgo;

type JobSpec = {
	id: string;
	label: string;
	status: string;
	/** `agent_role`. Omitted or `task` is the suppressed default. */
	role?: string;
	/** The capacity gate's flag: the status stays `running` on the wire. */
	queued?: boolean;
	startedSecondsAgo?: number;
	settledSecondsAgo?: number;
	/** `latest_details.progress` — the child's own activity line. */
	progress?: string;
	/** `error_text`, on a failure. */
	error?: string;
	/** `result_text`, on a normal settle — the reader's bounded preview, and only
	 * in the states where no conversation can be painted (`§ 5.1`). */
	result?: string;
	/** `session_id`, the reader's key. `null` is a job the runtime has not given one. */
	sessionId?: string | null;
	/** The child's own model, when it differs from the parent's. */
	model?: string;
	tokens?: number;
	window?: number;
	/** `direct_cost`. Absent means "nothing reported", which is not zero. */
	cost?: number;
	costKnowledge?: "exact" | "partial" | "unknown";
};

/**
 * One `JobState`, on the wire.
 *
 * The field names are the real ones (`frontend_state.JobState`): `queued` beside
 * a `running` status, `latest_details` as a mapping carrying `progress`,
 * `start_time`/`settled_at` as epoch seconds. Two fields are deliberately NOT
 * here — `parent_job_id` and the child's own `todos` — because the panel is flat
 * and shows the session's plan (`docs/run-details.md` § 8), so a fixture that
 * carried them would invite a reader to think they mattered. A third is absent
 * for a harder reason: **there is no `paused` field on `JobState` at all**, so a
 * fixture that set one would assert a wire shape that does not exist. A paused
 * child is instead reproduced the way the wire produces one — as the WORD
 * `paused` on a restored row, which is what `foldStatus` folds and what the
 * model's own tests drive.
 */
const child = (spec: JobSpec): Record<string, unknown> => ({
	id: spec.id,
	type: "task",
	status: spec.status,
	queued: spec.queued ?? false,
	label: spec.label,
	agent: "core",
	agent_role: spec.role ?? "task",
	latest_details: spec.progress ? { progress: spec.progress } : null,
	error_text: spec.error ?? "",
	/*
	 * `result_text` is EMPTY unless a spec supplies one, and that default was a
	 * defect in the first cut of this fixture: `reader-settled` claimed a block its
	 * own frame could not contain, because no story could set the field. A settled
	 * child is a state `§ 5.7` names, so the fixture has to be able to carry it —
	 * and since the reader now paints the field only where the conversation is
	 * unreadable, a story that means to photograph it sets it on a page whose
	 * state makes that true (`reader-result-preview`).
	 */
	result_text: spec.result ?? "",
	session_id: spec.sessionId === undefined ? "a1b2c3d4e5f6" : spec.sessionId,
	model_label: spec.model ?? "claude-sonnet-4-5",
	context_window: spec.window ?? null,
	usage: spec.tokens === undefined ? null : { context_tokens: spec.tokens },
	direct_cost: spec.cost ?? null,
	...(spec.costKnowledge ? { direct_cost_knowledge: spec.costKnowledge } : {}),
	// Epoch zero, not a plausible-looking default: a child that has not started
	// has no launch time at all, and the row omits the clock rather than
	// inventing one (`job_elapsed:414-417`).
	start_time:
		spec.startedSecondsAgo === undefined ? 0 : at(spec.startedSecondsAgo),
	settled_at:
		spec.settledSecondsAgo === undefined ? null : at(spec.settledSecondsAgo),
});

const item = (
	text: string,
	status: string,
	reason?: string,
): Record<string, unknown> => ({
	text,
	status,
	...(reason ? { reason } : {}),
});

const phase = (
	name: string,
	items: Array<Record<string, unknown>>,
): Record<string, unknown> => ({
	name,
	items,
});

/** A plan with phases of its own — the case that keeps its phase headers. */
const phased = (): Array<Record<string, unknown>> => [
	phase("Reconcile the March invoices", [
		item("Read invoices/march.csv", "done"),
		item("Group the unpaid rows by customer", "done"),
		item("Confirm what 'pending' means", "blocked", "two rows need a decision"),
		item("Write reports/unpaid-march.md", "pending"),
	]),
	phase("Publish the summary", [item("Revise the totals", "pending")]),
];

/**
 * A plan that arrived with no phases — the flat `init` case.
 *
 * The wire shape is the same; what makes it flat is that there is ONE phase and
 * it carries no name of its own, which is the condition `deriveRunDetails`
 * renders headerless (design § 6.3: the back-compat path).
 */
const flat = (): Array<Record<string, unknown>> => [
	phase("Todos", [
		item("Read the invoice export", "done"),
		item("Total the unpaid rows", "pending"),
		item("Write the report", "pending"),
	]),
];

/**
 * A long plan: fifteen items over three phases, eleven of them closed.
 *
 * Fifteen against a cap of ten, with four open items, leaves exactly five rows
 * to disclose — and those five are the OLDEST closed rows (`§6.3`), which is what
 * makes this fixture the one that pins the shed direction. That direction is only
 * legible if a phase can lose everything: `Reconcile` is the earliest phase and
 * is now ENTIRELY closed, so all five of its rows fall off the front and it is
 * photographed as the state `§6.3` names but no earlier fixture reached — a phase
 * header with its own `+5 more` and no rows under it. While any of its rows was
 * open, the cap kept one of them (`open rows are never shed`) and every
 * photographed phase still had a row.
 *
 * The extra pending row in `Publish` is what keeps the count honest: the plan is
 * one row longer than the fourteen-item one it replaced so the shed budget
 * reaches all five of `Reconcile`'s rows rather than four of them, and it keeps
 * the four open items the other states are measured against.
 */
const longPlan = (): Array<Record<string, unknown>> => [
	phase("Reconcile", [
		item("Read invoices/march.csv", "done"),
		item("Read invoices/april.csv", "done"),
		item("Normalise the customer names", "done"),
		item("Group the unpaid rows by customer", "done"),
		item("Compare against ledger/q1.csv", "done"),
	]),
	phase("Verify", [
		item("Spot-check ten rows by hand", "done"),
		item(
			"Confirm 'pending' means invoiced",
			"blocked",
			"waiting on the ledger",
		),
		item("Exclude pending from the totals", "done"),
		item("Re-run the totals", "done"),
		item("Diff the report against yesterday's", "dropped"),
	]),
	phase("Publish", [
		item("Write reports/unpaid-march.md", "done"),
		item("Write the covering note", "done"),
		item("Attach the report to the reply", "pending"),
		item("Send the summary", "pending"),
		item("File the reconciliation notes", "pending"),
	]),
];

/**
 * Both sections, in flight: two children at work, one of them under a label long
 * enough that a 384px row has to truncate it, plus a phased plan with a blocked
 * item and an open one — four open to-dos, the count the copy deck's own example
 * uses.
 */
export const bothInFlight = (): RunDetailsInput => ({
	nowMs: FIXTURE_NOW_MS,
	jobs: [
		child({
			id: "job-reconcile",
			label: "Audit the March invoices against the ledger export",
			role: "reviewer",
			status: "running",
			startedSecondsAgo: 72,
			progress: "Running pytest tests/unit/server -q",
			tokens: 92_000,
			window: 200_000,
			cost: 0.31,
		}),
		child({
			id: "job-summarise",
			label: "Summarise the findings",
			role: "writer",
			status: "running",
			startedSecondsAgo: 18,
			progress: "Drafting the summary",
			tokens: 12_400,
			window: 200_000,
			cost: 0.02,
		}),
	],
	todos: phased(),
});

/**
 * The Jobs section's own subject: the tool jobs, with one child beside them.
 *
 * These rows are the partition's OTHER half — a `bash` row is a backgrounded
 * shell or a background `eval`, and the roster excludes it deliberately (`§ 4`)
 * — so this is the fixture that makes the new section, the composer's jobs chip
 * and the partition itself visible in one frame.
 *
 * A SETTLED tool row is carried beside the open ones on purpose: the section's
 * slice is the model's (`isOpenRow`), and a frame that only ever held open rows
 * could not show that the settled one is not drawn. Its status word is `completed`
 * — a word `foldStatus` knows — because the state under test here is the slice,
 * not the fold's vocabulary.
 */
export const jobsInFlight = (): RunDetailsInput => ({
	nowMs: FIXTURE_NOW_MS,
	jobs: [
		toolJob({
			id: "job-shell",
			label: "bash: sleep 150 ; echo child-done",
			startedSecondsAgo: 131,
		}),
		toolJob({
			id: "job-eval",
			label: 'bash: python -c "import json; print(json.dumps(rows, indent=2))"',
			startedSecondsAgo: 12,
		}),
		toolJob({
			id: "job-wc",
			label: "bash: wc -l invoices/march.csv",
			status: "completed",
			startedSecondsAgo: 240,
			settledSecondsAgo: 236,
		}),
		child({
			id: "job-reconcile",
			label: "Audit the March invoices against the ledger export",
			role: "reviewer",
			status: "running",
			startedSecondsAgo: 72,
			progress: "Running pytest tests/unit/server -q",
			tokens: 92_000,
			window: 200_000,
			cost: 0.31,
		}),
	],
	todos: [],
});

/**
 * The jobs alone: no child and no plan, which is the chip row's narrowest
 * activity state — and the pane's, where the Jobs section is the only section
 * and therefore the only thing the pane has to say.
 */
export const jobsOnly = (): RunDetailsInput => ({
	nowMs: FIXTURE_NOW_MS,
	jobs: [
		toolJob({
			id: "job-shell",
			label: "bash: sleep 150 ; echo child-done",
			startedSecondsAgo: 131,
		}),
		toolJob({
			id: "job-eval",
			label: 'bash: python -c "import json; print(json.dumps(rows, indent=2))"',
			startedSecondsAgo: 12,
		}),
	],
	todos: [],
});

/**
 * The VIDEO lane's row family, and the one control the section offers.
 *
 * A running video job sits beside a running shell job, which is the frame's
 * whole point: the video row carries the pane's `Cancel` — its stop has no
 * other rail (contract §4.2 forbids the in-turn interrupt for it; design spec
 * §2.2 names the Jobs row as the rail) — while the shell row deliberately
 * carries none, because backgrounding exists so a build survives. A SETTLED
 * video row rides along for the section's own slice rule (`isOpenRow`), the
 * same demonstration `jobsInFlight`'s settled shell row carries.
 */
export const videoJobInFlight = (): RunDetailsInput => ({
	nowMs: FIXTURE_NOW_MS,
	jobs: [
		toolJob({
			id: "job-video",
			type: "video",
			label: "Video generation (i2v, 8s, Radient)",
			startedSecondsAgo: 84,
		}),
		toolJob({
			id: "job-shell",
			label: "bash: npm run build",
			startedSecondsAgo: 40,
		}),
		toolJob({
			id: "job-video-done",
			type: "video",
			label: "Video generation (t2v, 6s, Radient)",
			status: "completed",
			startedSecondsAgo: 640,
			settledSecondsAgo: 590,
		}),
	],
	todos: [],
});

/** One section: three children, no plan at all. */
export const subagentsOnly = (): RunDetailsInput => ({
	nowMs: FIXTURE_NOW_MS,
	jobs: [
		child({
			id: "job-probe",
			label: "Probe the staging API",
			role: "researcher",
			status: "running",
			startedSecondsAgo: 214,
			progress: "GET /v1/health",
			tokens: 41_800,
			window: 200_000,
			cost: 0.19,
		}),
		// A child the capacity gate has admitted but not started: its status is
		// still `running` on the wire and only the flag says otherwise.
		// Queued before launch, so it has reported nothing at all: no clock, no
		// context, no cost. The omission rule has to hold for every figure.
		child({
			id: "job-gated",
			label: "Draft the migration plan",
			status: "running",
			queued: true,
		}),
		child({
			id: "job-readme",
			label: "Refresh the README",
			// The default role, suppressed: every child with no role of its own is
			// called `task`, so printing it spends the row's scarcest column saying
			// nothing.
			role: "task",
			status: "done",
			startedSecondsAgo: 900,
			settledSecondsAgo: 840,
			tokens: 88_000,
			window: 200_000,
			cost: 0.44,
		}),
	],
	todos: [],
});

/**
 * One section: the plan alone, and long enough to overflow it.
 *
 * The same fifteen-item plan the crowded state carries, with no children at all —
 * so this is the frame in which the item cap, its `+5 more` and the all-shed phase
 * are actually visible. In the crowded state the to-do section starts below a
 * six-row roster and the panel's own 480px ceiling puts the disclosure past the
 * fold, which is a real property of that state rather than something a taller
 * viewport fixes: the section's position in the panel is the design's.
 */
export const todosOnly = (): RunDetailsInput => ({
	nowMs: FIXTURE_NOW_MS,
	jobs: [],
	todos: longPlan(),
});

/**
 * The swap pair's own subject — deliberately NOT `bothInFlight()`.
 *
 * The pair's claim is about the SLOT: the canvas in it, then the run pane in it
 * (`swap-canvas-open` -> `swap-run-open`). Both frames used to be rendered from
 * `bothInFlight()`, which made `swap-run-open` byte-identical to
 * `both-in-flight`. Those two exist to prove different things — the two sections
 * coexisting, versus which pane owns the slot — and a frame that is a
 * byte-for-byte copy of another proves nothing about the state it is named for
 * (design review round 2, D2-3). One child and one open item is all the slot
 * claim needs; the both-sections frame keeps its own subject.
 */
export const swapSlot = (): RunDetailsInput => ({
	nowMs: FIXTURE_NOW_MS,
	jobs: [
		child({
			id: "job-slot",
			label: "Re-check the pending rows against the ledger",
			role: "reviewer",
			status: "running",
			startedSecondsAgo: 96,
			progress: "Running pytest tests/unit/server -q",
			tokens: 23_100,
			window: 200_000,
			cost: 0.08,
		}),
	],
	todos: [
		phase("Reconcile", [
			item("Compare the March export with ledger/q1.csv", "running"),
			item("List every row where the two disagree", "pending"),
		]),
	],
});

/**
 * ONE section, and the plan that arrived with no phases of its own.
 *
 * The `todos-only` half of `§ 11.3`'s `roster-only / todos-only` row is "one
 * section, no empty heading", so this fixture pairs the flat `init` shape
 * (`flat`) with an empty roster: the plan renders headerless with no section
 * heading above it.
 *
 * It exists because `todos-only` and `todos-phased` were BYTE-IDENTICAL frames —
 * both stories rendered `todosOnly()` — which made two of the set's rows describe
 * the same picture and left the flat/no-heading claim unframed. `todos-phased`
 * keeps the phased plan; this is the other half.
 */
export const todosFlat = (): RunDetailsInput => ({
	nowMs: FIXTURE_NOW_MS,
	jobs: [],
	todos: flat(),
});

/**
 * A failure, a flat plan, and nothing else.
 *
 * The flat case is carried here rather than in a story of its own because it is
 * the same section rendering a simpler input: one implicit phase, no header, and
 * the item list where a header would have been.
 */
export const failure = (): RunDetailsInput => ({
	nowMs: FIXTURE_NOW_MS,
	jobs: [
		child({
			id: "job-ledger",
			label: "Re-check the pending rows against the ledger",
			role: "analyst",
			status: "failed",
			startedSecondsAgo: 96,
			settledSecondsAgo: 88,
			tokens: 23_100,
			window: 200_000,
			cost: 0.08,
			error:
				"FileNotFoundError: [Errno 2] No such file or directory: 'ledger/q1.csv'\n  raised while reading the ledger export",
		}),
		child({
			id: "job-totals",
			label: "Total the unpaid rows",
			status: "done",
			startedSecondsAgo: 400,
			settledSecondsAgo: 372,
			tokens: 61_000,
			window: 200_000,
			cost: 0.27,
		}),
	],
	todos: flat(),
});

/**
 * Nine children over a 15-item plan: both overflow disclosures at once.
 *
 * **The array's order is deliberately NOT chronological, and this is the fixture
 * that pins the slice's tie-break.** Every other fixture here is listed
 * oldest-first, which agrees with a slice that reads the array index as a clock
 * and so could never catch one: live QA measured a real nine-child roster in an
 * order with no time meaning in either direction (`Hold, Canvas failure, Role,
 * Slow, File inventory, Arithmetic, Broken tier, Quiet window, Clock`), because
 * `frontend.jobs` is whatever the comms graph and the execution ledgers hand
 * back. This fixture is shuffled so index order and clock order disagree — the
 * newest settled child (`job-e`) sits at index 5 and the oldest (`job-i`) at
 * index 3, while among the running children the newest (`job-c`) is at index 2
 * and the oldest (`job-a`) at index 4. A slice that ties by index therefore
 * keeps a DIFFERENT six rows from one that ties by `settled_at`/`start_time`,
 * which is what `scripts/run-detail-model.test.mjs` asserts and what
 * `crowded`'s frame shows.
 */
export const crowded = (): RunDetailsInput => ({
	nowMs: FIXTURE_NOW_MS,
	jobs: [
		child({
			id: "job-d",
			label: "Compare against ledger/q1.csv",
			role: "analyst",
			status: "failed",
			startedSecondsAgo: 300,
			settledSecondsAgo: 290,
			tokens: 18_000,
			window: 200_000,
			cost: 0.05,
			error: "FileNotFoundError: ledger/q1.csv is not in this workspace",
		}),
		child({
			id: "job-g",
			label: "Spot-check ten rows",
			role: "verifier",
			status: "done",
			startedSecondsAgo: 900,
			settledSecondsAgo: 860,
			tokens: 70_000,
			window: 200_000,
			cost: 0.36,
		}),
		child({
			id: "job-c",
			label: "Normalise the customer names",
			status: "running",
			queued: true,
			startedSecondsAgo: 9,
		}),
		child({
			id: "job-i",
			label: "Refresh the README",
			status: "done",
			startedSecondsAgo: 2_400,
			settledSecondsAgo: 2_340,
			tokens: 66_000,
			window: 200_000,
			cost: 0.29,
		}),
		child({
			id: "job-a",
			label: "Read invoices/march.csv",
			status: "running",
			startedSecondsAgo: 150,
			progress: "reading rows 1-412",
			tokens: 30_000,
			window: 200_000,
			cost: 0.11,
		}),
		// The newest settled child in this fixture, which is why it is the row
		// that shows in the frame. A LIVE pause is implemented as a cancel on the
		// wire and this row carries no flag saying otherwise — `JobState` has no
		// pause field to read — so a child the user paused in this session arrives
		// at this popover as a plain `cancelled` one. The `paused` state is
		// reachable all the same, from the durable graph after a restart
		// (`foldStatus`), which is why it has a mark and a rank of its own.
		child({
			id: "job-e",
			label: "Draft the migration plan",
			status: "cancelled",
			startedSecondsAgo: 600,
			settledSecondsAgo: 420,
			tokens: 12_000,
			window: 200_000,
			cost: 0.03,
		}),
		child({
			id: "job-b",
			label: "Read invoices/april.csv",
			role: "reader",
			status: "running",
			startedSecondsAgo: 140,
			progress: "reading rows 1-980",
			tokens: 44_000,
			window: 200_000,
			cost: 0.14,
		}),
		child({
			id: "job-h",
			label: "Write reports/unpaid-march.md",
			status: "done",
			startedSecondsAgo: 1_200,
			settledSecondsAgo: 1_150,
			tokens: 80_000,
			window: 200_000,
			cost: 0.41,
		}),
		child({
			id: "job-f",
			label: "Summarise the findings",
			status: "interrupted",
			startedSecondsAgo: 3_600,
			settledSecondsAgo: 3_100,
			tokens: 51_000,
			window: 200_000,
			cost: 0.22,
		}),
	],
	todos: longPlan(),
});

/**
 * Everything settled, and nothing unseen.
 *
 * This is the state in which the trigger does not exist at all (§ 3.3: settled
 * work alone does not raise it), so the story that uses it renders the header
 * with no run-details button rather than an empty panel.
 */
export const settled = (): RunDetailsInput => ({
	nowMs: FIXTURE_NOW_MS,
	jobs: [
		child({
			id: "job-1",
			label: "Read invoices/march.csv",
			status: "done",
			startedSecondsAgo: 2_400,
			settledSecondsAgo: 2_390,
			tokens: 30_000,
			window: 200_000,
			cost: 0.11,
		}),
		child({
			id: "job-2",
			label: "Total the unpaid rows",
			role: "analyst",
			status: "done",
			startedSecondsAgo: 2_360,
			settledSecondsAgo: 2_300,
			tokens: 48_000,
			window: 200_000,
			cost: 0.18,
		}),
		child({
			id: "job-3",
			label: "Diff against yesterday's report",
			status: "cancelled",
			startedSecondsAgo: 2_200,
			settledSecondsAgo: 2_150,
			tokens: 9_000,
			window: 200_000,
			cost: 0.02,
		}),
	],
	todos: [
		phase("Todos", [
			item("Read the invoice export", "done"),
			item("Total the unpaid rows", "done"),
			item("Diff against yesterday's report", "dropped"),
		]),
	],
});

/**
 * The unseen failure, and nothing else: every child settled, every to-do closed.
 *
 * This is the whole of `§3.3`'s failure clause and the reason the frame exists.
 * `hasRunDetails` is true here ONLY because a child failed and nobody has opened
 * the panel since, so this is the state where opening the panel acknowledges the
 * failure in the same commit that shows it — the one state the `danger` dot
 * announces, and the one that used to unmount the panel before it could be read.
 *
 * It is a REGRESSION frame, not decoration: re-run it against a trigger that
 * gates only on `hasRunDetails` and the panel is gone (and the capture rig's
 * shutter, which waits for `[data-run-details-panel]`, waits forever).
 *
 * The failure carries the full exception line on purpose: it is the string D4's
 * `line-clamp-2` exists for, and the identifier is the part that has to survive.
 */
export const failureUnseen = (): RunDetailsInput => ({
	nowMs: FIXTURE_NOW_MS,
	jobs: [
		child({
			id: "job-ledger",
			label: "Re-check the pending rows against the ledger",
			role: "analyst",
			status: "failed",
			startedSecondsAgo: 96,
			settledSecondsAgo: 88,
			tokens: 23_100,
			window: 200_000,
			cost: 0.08,
			error:
				"FileNotFoundError: [Errno 2] No such file or directory: 'ledger/q1.csv'",
		}),
		child({
			id: "job-totals",
			label: "Total the unpaid rows",
			status: "done",
			startedSecondsAgo: 400,
			settledSecondsAgo: 372,
			tokens: 61_000,
			window: 200_000,
			cost: 0.27,
		}),
	],
	// Every item closed, so the plan contributes no open work at all: the failure
	// is the only fact keeping the trigger on screen.
	todos: [
		phase("Todos", [
			item("Read the invoice export", "done"),
			item("Total the unpaid rows", "done"),
			item("Diff against yesterday's report", "dropped"),
		]),
	],
});

/** The header's own story: work in flight, the panel closed. */
export const headerTrigger = (): RunDetailsInput => ({
	nowMs: FIXTURE_NOW_MS,
	jobs: [
		child({
			id: "job-probe",
			label: "Probe the staging API",
			role: "researcher",
			status: "running",
			startedSecondsAgo: 214,
			progress: "GET /v1/health",
			tokens: 41_800,
			window: 200_000,
			cost: 0.19,
		}),
		child({
			id: "job-gated",
			label: "Draft the migration plan",
			status: "running",
			queued: true,
			startedSecondsAgo: 4,
		}),
	],
	todos: flat(),
});

/** The dot: a child failed and the panel has not been opened since. */
export const headerTriggerFailed = (): RunDetailsInput => ({
	nowMs: FIXTURE_NOW_MS,
	jobs: [
		child({
			id: "job-ledger",
			label: "Re-check the pending rows against the ledger",
			status: "failed",
			startedSecondsAgo: 96,
			settledSecondsAgo: 88,
			tokens: 23_100,
			window: 200_000,
			cost: 0.08,
			error: "FileNotFoundError: 'ledger/q1.csv'",
		}),
		child({
			id: "job-totals",
			label: "Total the unpaid rows",
			status: "done",
			startedSecondsAgo: 400,
			settledSecondsAgo: 372,
			tokens: 61_000,
			window: 200_000,
			cost: 0.27,
		}),
	],
	todos: [],
});

/**
 * The three states a LIVE session cannot produce: a restored pause, a row the
 * durable graph swept without an outcome, and a word from a runtime this
 * renderer has not been taught.
 *
 * `§ 6.4` gives all nine states a mark, and the set's other fixtures carry six
 * of them — so until this one existed, three of the nine were glyphs and inks
 * that no frame had ever shown, and one of the three (`paused`) is also the
 * state that decides whether the trigger exists at all: a restored pause is OPEN
 * work (`§ 3.3`), so this roster raises the button on a state whose mark nobody
 * had looked at.
 *
 * Every row is produced the way the WIRE produces one, which is why none of them
 * carries a clock: the durable graph's rows (`frontend_state._jobs`, one per
 * `SubagentNode`) carry `id`, `label`, `status`, `prompt`, `agent_role`, `effort`
 * and the terminal texts — no `start_time` and no `settled_at` (`§ 8`) — so a
 * restored child renders with the elapsed segment omitted rather than zeroed.
 * The paused row is the graph's own status WORD on the row
 * (`status=getattr(node, "status", "gone")`), not a `paused` field: `JobState`
 * has no such field (see `child` above), and `foldStatus` is what folds the word.
 *
 * The third row's word is deliberately one no runtime defines — `reticulating`,
 * the same word `scripts/run-detail-model.test.mjs` drives — because the claim is
 * about a word this renderer has NOT been taught; a real status here would
 * photograph the branch this one exists to distinguish from it.
 */
export const restoredAndUnrecognised = (): RunDetailsInput => ({
	nowMs: FIXTURE_NOW_MS,
	jobs: [
		child({
			id: "job-parked",
			label: "Confirm the ledger's opening balance",
			role: "analyst",
			status: "paused",
			tokens: 44_200,
			window: 200_000,
			cost: 0.22,
		}),
		child({
			id: "job-swept",
			label: "Reconcile the April export",
			status: "gone",
			tokens: 12_800,
			window: 200_000,
			cost: 0.06,
		}),
		child({
			id: "job-unrecognised",
			label: "Cross-check the totals again",
			status: "reticulating",
			tokens: 9_400,
			window: 200_000,
			cost: 0.03,
		}),
	],
	// No plan at all: the three marks are the subject, and a to-do section would
	// push the third row toward the panel's floor.
	todos: [],
});

/* ------------------------------------------------------------------ */
/* The pane's own states                                               */
/* ------------------------------------------------------------------ */

/**
 * A canonical session with nothing at all in flight.
 *
 * The state the OLD design could not photograph, because its trigger did not
 * exist in it: the button was gated on `hasRunDetails`, so a session with no
 * children, no plan and no failure had no button and therefore no panel. `§ 3.3`
 * inverts that — the trigger is a data gate (`details !== null`), not a work gate
 * — so `trigger-idle` photographs the icon that is on screen with nothing to
 * report, and `panel-empty` photographs what it opens onto.
 */
export const idle = (): RunDetailsInput => ({
	nowMs: FIXTURE_NOW_MS,
	jobs: [],
	todos: [],
});

/**
 * Every child settled and the plan closed: `hasRunDetails` is false, so the
 * panel's quiet state says "nothing in flight" over a roster of history.
 *
 * Distinct from `idle` in the one way that matters to the panel's copy: there IS
 * a run here and it is finished, where `idle` has no run at all.
 */
export const settledHistory = settled;

/**
 * The plan that produced § 6.1's finding (2) AND round 1's U1-5: an implicit
 * phase beside a named one, in the order an unphased `add` produces after a
 * phase was already named.
 *
 * The backend lazily creates `Todos` when `add` is called before any phase was
 * named, and the wire cannot distinguish that from a phase an agent genuinely
 * named `Todos` — so a plan holding both rendered a `To-dos` section directly
 * above a phase headed `Todos`, one plan named twice. The fold is per PHASE now,
 * and this is the fixture the frame exists for.
 *
 * The NAMED phase comes FIRST and the untitled group second, deliberately: that
 * is the shape the fold got wrong, because it assumed the untitled group leads.
 * Its rows landed at the named phase's indent under that phase's header, with
 * nothing between them and the phase above (round 1, Q9/U1-5, measured live at
 * 420px and at the 320px floor), and the per-phase counts this change removed
 * were the only other signal. The LEADING fold is `todosFlat()`'s single
 * unnamed phase, and its frame is `todos-only`.
 */
export const mixedImplicitPhase = (): RunDetailsInput => ({
	nowMs: FIXTURE_NOW_MS,
	jobs: [],
	todos: [
		phase("Publish", [
			item("Write reports/unpaid-march.md", "done"),
			item("Send the summary", "blocked", "waiting on the totals"),
		]),
		phase("Todos", [
			item("Read invoices/march.csv", "done"),
			item("Total the unpaid rows", "pending"),
		]),
	],
});

/** A brief long enough to fold: the reader's expander and its hidden count. */
const LONG_BRIEF = [
	"You are the reviewer for the March reconciliation.",
	"",
	"Read invoices/march.csv and group the unpaid rows by customer.",
	"Treat anything not marked paid as outstanding, and say so explicitly",
	"rather than inferring it. Then check the totals against ledger/q1.csv",
	"and report every row where the two disagree, with both numbers.",
	"",
	"Do not write the report yourself; hand the findings back.",
].join("\n");

/**
 * One TOOL job, in the shape `frontend.jobs` really carries one.
 *
 * `comms.job_rows()` snapshots the ROOT session's job manager AND every live
 * child's (`harness/comms.py:799-815`), so the list a session publishes holds
 * the children's own tool calls beside the children themselves. Every one of
 * those rows is typed `bash`, NOT named after the tool that ran: `JobType` is
 * exactly `Literal["bash", "task"]` (`harness/jobs.py:216`), a background `eval`
 * registers as `bash` on purpose (`tools/eval.py:938-945`), and a foreground
 * `read` never gets a row at all. The label carries the distinction
 * (`bash: <command>`, `tools/builtin.py:2187`).
 *
 * So `type` is an argument with a default rather than something derived from the
 * label: a helper that read the prefix would let a fixture claim a `read` row the
 * runtime cannot mint, which is what round 3's R3-1 found (it did exactly that).
 *
 * QA's live capture read `c1ccfe6839cb bash running "bash: sleep 150 ; echo
 * child-done"` beside the one real delegated child and the roster painted both
 * (round 1, Q1/U1-4). This is that row, in that shape.
 */
const toolJob = (spec: {
	id: string;
	label: string;
	/**
	 * `JobType` — `bash` for every tool row; `task` would be a child, and
	 * `video` is the video lane's detached job (contract §1.7 G1): still a tool
	 * row (no child conversation to open), the one family the Jobs section
	 * offers its cancel control on.
	 */
	type?: "bash" | "task" | "video";
	status?: string;
	/** `start_time` in epoch seconds, for a row that is still running. */
	startedSecondsAgo?: number;
	/** Its settle instant, for a row that has finished. */
	settledSecondsAgo?: number;
}): Record<string, unknown> => ({
	id: spec.id,
	type: spec.type ?? "bash",
	status: spec.status ?? "running",
	queued: false,
	label: spec.label,
	agent: "core",
	agent_role: null,
	latest_details: null,
	error_text: "",
	result_text: "",
	session_id: null,
	model_label: null,
	context_window: null,
	usage: null,
	direct_cost: null,
	start_time:
		spec.startedSecondsAgo === undefined ? 0 : at(spec.startedSecondsAgo),
	settled_at:
		spec.settledSecondsAgo === undefined ? null : at(spec.settledSecondsAgo),
});

/**
 * The wire that produces the roster's membership question (`§ 4`).
 *
 * Five rows, four of which are NOT top-level children: two `bash` tool jobs (the
 * root session's own, and the running child's own), and one nested `task` row
 * (`parent_job_id: "job-audit"`) that the child launched itself. The
 * roster must paint exactly the two members — `job-audit` and `job-summarise` —
 * and count only those.
 *
 * The shapes are the live ones: the tool rows came off the wire in QA's capture,
 * and the nested row is the shape `frontend_state._with_lineage` mints for a
 * launch from inside a child (`comms.job_rows()` resolves the parent through the
 * shared graph).
 */
export const rosterMembers = (): RunDetailsInput => ({
	nowMs: FIXTURE_NOW_MS,
	jobs: [
		child({
			id: "job-audit",
			label: "Audit the March invoices against the ledger export",
			role: "reviewer",
			status: "running",
			startedSecondsAgo: 150,
			progress: "bash: sleep 150 ; echo child-done",
			model: "claude-sonnet-4-5",
			tokens: 92_000,
			window: 200_000,
			cost: 0.31,
		}),
		// The running child's OWN tool call, and the row the roster used to paint as
		// a peer sub-agent — sorted above the child it belongs to.
		toolJob({
			id: "c1ccfe6839cb",
			label: "bash: sleep 150 ; echo child-done",
			startedSecondsAgo: 131,
		}),
		child({
			id: "job-summarise",
			label: "Summarise the findings",
			role: "writer",
			status: "running",
			startedSecondsAgo: 18,
			progress: "Drafting the summary",
			tokens: 12_400,
			window: 200_000,
			cost: 0.02,
		}),
		// A GRANDCHILD: launched from inside `job-audit`, so its parent is a job row
		// that IS on the wire. It belongs to the child's own `1 child` control rather
		// than to the top level (`§ 4`, `§ 5.5`).
		{
			...child({
				id: "job-verify",
				label: "Verify the totals",
				role: "task",
				status: "done",
				startedSecondsAgo: 120,
				settledSecondsAgo: 40,
				sessionId: "bb11cc22dd33",
			}),
			parent_job_id: "job-audit",
		},
		// The ROOT session's own tool job, which is on the same list and is no more a
		// sub-agent than the child's bash call is. Typed `bash` like every tool row:
		// the runtime has no other word for one (`harness/jobs.py:216`), and a
		// fixture that named the tool here would be describing a wire that does not
		// exist (round 3, R3-1).
		toolJob({
			id: "7a41d0e2f9c3",
			label: "bash: wc -l invoices/march.csv",
			status: "succeeded",
			startedSecondsAgo: 240,
		}),
	],
	todos: [],
});

/**
 * One child with a durable launch turn, a brief long enough to fold, and a name
 * taken from the launch map.
 *
 * `launch_prompts` carries the CONCISE authored prompt against the launch
 * turn's entry id, so the reader can replace the durable row — which holds the
 * full role/team/system preamble — instead of opening on a wall of wrapper text
 * (`§ 5.1`). `launch_message_id` is the launch turn in the REAL transcript file
 * the reader fetches; a story's fixture page carries that id.
 */
export const readerChild = (
	over: Partial<JobSpec> = {},
): Record<string, unknown> => ({
	/*
	 * `session_id` comes from `child()` and can be overridden to `null` through
	 * `over.sessionId` — the row the wire leaves unaddressable, which the roster
	 * must not offer to open and the reader must not sit on `Loading…` for.
	 */
	...child({
		id: "job-reader",
		label: "Re-check the pending rows against the ledger",
		role: "reviewer",
		status: "running",
		startedSecondsAgo: 96,
		/*
		 * A STATED INTENT, which is the shape `tool_activity(display, intent)` returns
		 * when the model said something (`intent.py:310-324` — the intent wins and the
		 * tool name is dropped), emitted by the relay's `ToolExecutionStartEvent` arm
		 * (`subagent.py:1327`). Capitalised on purpose: an intent is model-authored
		 * prose, and this fixture must not read like a command line — the fallback
		 * shape is lowercase (`f"running {display}"`) and is what
		 * `reader-live-floor` carries, so the pair shows both arms.
		 */
		progress: "Auditing the pending ledger rows",
		tokens: 23_100,
		window: 200_000,
		cost: 0.08,
		...over,
	}),
	prompt: LONG_BRIEF,
	launch_message_id: "subagent-launch:job-reader",
	launch_prompts: {
		"subagent-launch:job-reader":
			"Re-check the pending rows against the ledger.",
	},
});

/**
 * A delegation tree three levels below the roster's one member: the shape the
 * reader's own subagents section exists for (`docs/run-sidebar.md` § 5).
 *
 * `job-reader` is the only MEMBER — `§ 4` keeps every descendant of a member on
 * the lineage without a roster row of its own — and the four rows under it are the
 * levels a reader can now walk: `job-scan` and `job-verify` are `job-reader`'s
 * children, `job-totals` is `job-verify`'s, `job-check` is `job-totals`'.
 *
 * The stories built on it take one page each, and that is the reason it is one
 * fixture rather than three: `reader-descendants` opens the member's page (two
 * rows, one carrying `1 child`), `reader-deep-children` opens the GRANDCHILD's
 * page that itself has a child, and `reader-childless` opens the leaf, where the
 * section is absent rather than empty.
 *
 * Every session id is distinct. Two rows sharing one would address one child's
 * transcript from two pages, which is a wire state the fixture must not invent —
 * and `childOpenable` is what makes it visible, since a row with no id at all is
 * the unlit case the roster already carries.
 */
export const readerDescendants = (): RunDetailsInput => ({
	nowMs: FIXTURE_NOW_MS,
	jobs: [
		readerChild(),
		{
			...child({
				id: "job-scan",
				label: "Scan the ledger export for duplicate rows",
				status: "running",
				startedSecondsAgo: 54,
				progress: "grep -c '^INV' ledger/q1.csv",
				sessionId: "5c9a1e73b204",
			}),
			parent_job_id: "job-reader",
		},
		{
			...child({
				id: "job-verify",
				label: "Verify the totals",
				role: "reviewer",
				status: "done",
				startedSecondsAgo: 88,
				settledSecondsAgo: 21,
				result: "All four unpaid rows match the ledger; the totals stand.",
				sessionId: "bb11cc22dd33",
			}),
			parent_job_id: "job-reader",
		},
		{
			...child({
				id: "job-totals",
				label: "Re-total the unpaid rows by customer",
				status: "running",
				startedSecondsAgo: 40,
				progress: "pandas: groupby('customer').sum()",
				tokens: 6_400,
				window: 200_000,
				cost: 0.01,
				sessionId: "cc22dd33ee44",
			}),
			parent_job_id: "job-verify",
		},
		{
			...child({
				id: "job-check",
				label: "Check the April export the same way",
				status: "queued",
				queued: true,
				sessionId: "ee44ff550066",
			}),
			parent_job_id: "job-totals",
		},
	],
	todos: [],
});

/** One durable transcript entry, in the wire's own shape. */
const entry = (
	id: string,
	ts: number,
	role: "user" | "assistant" | "tool",
	text: string,
	extra: Record<string, unknown> = {},
): DesktopChildTranscriptPage["entries"][number] => ({
	id,
	ts: FIXTURE_NOW_MS / 1000 - ts,
	type: "message",
	payload: {
		kind: "message",
		role,
		id,
		content: text ? [{ type: "text", text }] : [],
		tool_calls: [],
		...extra,
	},
});

/**
 * A settled child's result, at a length that makes the reader's foot the subject.
 *
 * Two values rather than one, and the relationship between them IS the fixture's
 * claim: `LONG_RESULT` is what the child's own transcript holds — the text a
 * reader sees as the conversation's last message — and `CLIPPED_RESULT` is what
 * the WIRE carries of it (`frontend_state.py:143-164`, `JOB_RESULT_WIRE_CHARS =
 * 2_000`), cut mid-word because the runtime truncates by character count and not
 * at a sentence. A story that set only the clipped value could not show the
 * duplication the reader used to paint, and a story that set only the long one
 * would be a fixture for a wire that does not exist.
 *
 * THE WIRE'S CLIP IS MARKED, and the first cut of this fixture was not: it was
 * `LONG_RESULT.slice(0, 2_000)`, which is what a length-only reading of
 * `_bound_job_text_in_place` gives and is NOT what the runtime sends. The clip
 * appends an ellipsis (`job[key] = value[:limit] + "…"`,
 * `frontend_state.py:2829-2841`), and that mark is the only evidence a renderer
 * has that a value was shortened — which is why the reader's own label and
 * honesty line are gated on it (`run-child-reader.tsx`'s `WIRE_CLIP_MARKER`) and
 * why the cut and uncut fixtures have to differ by more than their length. The
 * truncation here is against the tighter of the field's 2_000 and the row's
 * share of the frame budget, so a clipped value is `limit + 1` characters and
 * NOT necessarily 2_001: the fixture states the field's own bound.
 *
 * The length is not decoration either: the removed block was unbounded, and its
 * takeover needed a result that could not fit the pane. This one does not fit in
 * the 160px the bounded preview allows, which is the point of both frames that
 * use it.
 */
const RESULT_PARAGRAPHS = [
	"Four of the 412 March invoices are unpaid, and I checked each one against the ledger rather than against the export's own status column, because the two disagree about one of them.",
	"Northwind has two: INV-2031, 44 days old, and INV-2077, 12 days old. Contoso has one, INV-2044, 31 days old. Fabrikam has one, INV-2069, 19 days old, and it is the only one whose due date has already passed twice, once before the payment run and once after it.",
	"The outstanding total across those four is $18,420 against $1,204,880 invoiced for the month, so 1.5% of the month's value is open. Two of the four have reminder emails on record, and two do not; the two without are the two oldest, which is the pattern I would expect if a reminder is what moves a customer to pay.",
	"I could not confirm any of the four from the export alone, which is why each figure above comes from the ledger. The export's own column disagrees on INV-2077, where it reads paid while the ledger shows the payment applied to the February invoice instead. I have left that row untouched rather than correcting it in either direction, because which of the two documents is wrong is not a question this export can answer at all.",
	"For the other three the ledger and the export agree, and the amounts I have quoted are the ledger's, which is the one the reminders are generated from. If the ledger is the billing truth, the export is a reporting view of it and its status column is the thing to fix; if it is the other way round, then the reminder run is chasing customers who have already paid and the fix is on the collections side instead.",
	"One more thing worth stating, because it decides what a reader should do with the total: three of the four carry part payments against earlier invoices, so the outstanding figure here is the current balance rather than the invoiced amount. INV-2077's part payment is the February application above; INV-2044 was paid down in January and again in February; and INV-2069 carries a credit from a returned order that nobody applied until the February run.",
	"Nothing in the March export shows those part payments, which is the second reason I am quoting the ledger. If the two are reconciled by hand each month then this is where the time goes, and a matching rule that applied credits to the invoice they name would take that work off the list; that is a change to the ledger's own tooling and not something I can do from here.",
	"Recommended next step: reissue INV-2031 and INV-2044, and check the February application on INV-2077 before anything is sent.",
];
export const LONG_RESULT = RESULT_PARAGRAPHS.join("\n\n");
/**
 * What `JOB_RESULT_WIRE_CHARS` leaves of it on the roster frame: the first
 * 2_000 characters and the marker `_bound_job_text_in_place` appends, so the
 * value says for itself that it is a prefix.
 */
export const CLIPPED_RESULT = `${LONG_RESULT.slice(0, 2_000)}…`;

/**
 * A result the wire left WHOLE: under `JOB_RESULT_WIRE_CHARS` (2_000), with no
 * marker on it — which is the only state in which a renderer may call a value
 * whole.
 *
 * The two values above are about what the clip does; this one is about the half
 * of the same rule that is easiest to get backwards, and `run-child-reader.tsx`
 * is explicit that length is not the discriminator: a value the runtime never
 * truncated must NOT be announced as a shortened copy, and the reader keeps the
 * two apart by the wire's own marker rather than by counting characters. It is a
 * self-contained answer on purpose — a prefix of `LONG_RESULT` would read to a
 * person as a cut paragraph, which is the ambiguity the component already
 * discloses and the one thing a frame for this branch must not add to.
 */
export const WHOLE_RESULT =
	"Four of the 412 March invoices are unpaid: INV-2031, INV-2044, INV-2077 and INV-2069, $18,420 against $1,204,880 invoiced for the month. The two oldest carry no reminder email; the export's status column disagrees with the ledger on INV-2077, which I have left alone rather than correcting in either direction. Reissue INV-2031 and INV-2044, and check the February application on INV-2077 before anything is sent.";

/**
 * A child's transcript page, as the reader's route answers one (`§ 10.1`).
 *
 * The story set needs these because a fixture cannot prove the PULSE, but it can
 * and must prove every rendering of a page: the reader's own loader is exercised
 * against a real backend in the live frame, and the STATES are photographed from
 * here so they are reproducible without one.
 */
export const childPage = ({
	state = "ready",
	launchTurn = false,
	includeTool = false,
	includeImage = false,
	includeOperatorRow = false,
	historyTurns = 0,
	finalResult,
}: {
	state?: "ready" | "pending" | "gone";
	launchTurn?: boolean;
	includeTool?: boolean;
	includeImage?: boolean;
	/**
	 * A row the OPERATOR sent to the child from a composer
	 * (`docs/SUBAGENT_COMPOSER.md` § 3.2): a user-role row whose text is the
	 * model-facing `<operator-message>` envelope and whose
	 * `provider_payload.hub_receipt` marker carries `actor: "operator"` and the
	 * surface — the exact shape the core's `_stamp_operator_message` writes. The
	 * reader labels it "You", never "Parent · Steered" (agent review round 1, M1).
	 */
	includeOperatorRow?: boolean;
	/** Older turns for exercising overflow without changing the pinned tail. */
	historyTurns?: number;
	/**
	 * A closing assistant message, which is where a result actually lives.
	 *
	 * A settled child's last durable row IS its result — that is the premise of
	 * the reader's rule — so a frame that means to show a result on the page has
	 * to append one rather than point the row's own `result_text` at the reader.
	 */
	finalResult?: string;
} = {}): DesktopChildTranscriptPage => ({
	state,
	has_more: false,
	cursor_missing: false,
	entries: [
		...(launchTurn
			? [
					entry(
						"subagent-launch:job-reader",
						400,
						"user",
						"ROLE: reviewer\nTEAM: core\nSYSTEM: You are a subagent of the Local Operator harness…\n\nRe-check the pending rows against the ledger.",
					),
				]
			: []),
		...Array.from({ length: historyTurns }, (_, index) => {
			const secondsAgo = 440 + 40 * (historyTurns - index);
			return [
				entry(
					`c-history-u-${index}`,
					secondsAgo,
					"user",
					"Check the next batch against the ledger.",
				),
				entry(
					`c-history-a-${index}`,
					secondsAgo - 20,
					"assistant",
					"The export and the ledger agree on the paid balances in this batch. I kept the unconfirmed rows separate so they will not enter the final reconciliation.",
				),
			];
		}).flat(),
		entry("c-u1", 380, "user", "Continue the reconciliation."),
		entry(
			"c-a1",
			360,
			"assistant",
			"The March export has four rows whose status is not `paid`. I am checking them against the ledger before I total anything.",
		),
		...(includeTool
			? [
					entry("c-a2", 340, "assistant", "", {
						tool_calls: [
							{
								id: "c-tool-1",
								name: "bash",
								arguments: { command: "wc -l invoices/march.csv" },
							},
						],
					}),
					entry("c-tool-1", 330, "tool", "412 invoices/march.csv", {
						tool_name: "bash",
						tool_call_id: "c-tool-1",
					}),
				]
			: []),
		...(includeImage
			? [
					entry("c-u2", 320, "user", "", {
						/*
						 * An IMAGE CONTENT BLOCK, which is where a message keeps its
						 * pictures — not a top-level `images` key. The encoder dumps with
						 * `exclude_defaults=True`, so `type` is absent on durable rows
						 * and the reducer identifies an image by the `attachment` key
						 * (`isImageBlock`, `transcript-reducer.ts:305-318`). The first
						 * cut of this block had both of those wrong (a `kind`/`digest`
						 * object on an `images` key), which renders as a text-less user
						 * row with NO image at all — unnoticed because no story used the
						 * fixture until `reader-image` did.
						 *
						 * The digest is what the row carries and the bytes come back over
						 * the media relay, scoped to THIS child (`subagents.attachment`,
						 * `§ 10.3`): the reader hands `CanonicalTranscript` an attachment
						 * scope naming the child, so this row resolves through the
						 * child-scoped route rather than the parent's, which refuses it
						 * because a child session is not a user session.
						 */
						content: [
							{
								attachment: "0f1e2d3c4b5a69788796a5b4c3d2e1f0",
								mime_type: "image/png",
							},
						],
					}),
				]
			: []),
		...(includeOperatorRow
			? [
					entry(
						"c-op1",
						310,
						"user",
						"<operator-message>\nThe operator — the human this session ultimately serves — is speaking to you directly, not your parent agent. Apply it from now on.\n\nSkip Fabrikam for now; the ledger row is being corrected.\n</operator-message>",
						{
							provider_payload: {
								hub_receipt: {
									direction: "to_child",
									expects_reply: false,
									steer: true,
									body: "Skip Fabrikam for now; the ledger row is being corrected.",
									actor: "operator",
									surface: "desktop",
								},
							},
						},
					),
				]
			: []),
		entry(
			"c-a3",
			300,
			"assistant",
			"Three of the four match the ledger. The fourth has no counterpart, so I cannot confirm it from this export alone.",
		),
		/*
		 * The result, in its own chronological place: last, because that is where a
		 * child's result is. `ts` 280 is the newest instant on this page (the
		 * readings count BACK from `FIXTURE_NOW_MS`, so a smaller number is later).
		 */
		...(finalResult ? [entry("c-a4", 280, "assistant", finalResult)] : []),
	],
});

/**
 * One row of an `mcp.list` payload, in the WIRE's own field names.
 *
 * `owned_scope` and `tool_count` rather than the model's `scope`/`toolCount`: the
 * fixtures are payloads and the model folds them, which is what keeps the story
 * set honest about the one part of this section that has a wire contract (`§ 10`).
 */
type McpWireRow = Record<string, unknown>;

/** The MCP server sets `§ 11.3` asks for, in the wire's own field names. */
export const mcpAllConnected = (): McpWireRow[] => [
	{ name: "files", status: "connected", tool_count: 12, owned_scope: "global" },
	{
		name: "notion",
		status: "connected",
		tool_count: 24,
		owned_scope: "project",
	},
	{ name: "linear", status: "connected", tool_count: 7, source: "~/mcp.json" },
];

/** One row of an `mcp.list` payload's `operations`, in the wire's own names. */
type McpWireOperation = Record<string, unknown>;

export const mcpAuthRequired = (): McpWireRow[] => [
	{ name: "files", status: "connected", tool_count: 12, owned_scope: "global" },
	{
		name: "notion",
		status: "auth-required",
		transport: "http",
		owned_scope: "project",
	},
];

/**
 * Two problem rows, for the frame that proves one grant locks the other.
 *
 * `transport_oauth_supported` is deliberately left off both: `None` is the
 * NORMAL answer for an http server (`public_server_config` publishes `False`
 * only for a definite refusal), so both rows are offered the grant and the
 * disabled state on the second one is the subject of the frame.
 */
export const mcpTwoProblems = (): McpWireRow[] => [
	{ name: "files", status: "connected", tool_count: 12, owned_scope: "global" },
	{ name: "hubspot", status: "auth-required", transport: "http" },
	{
		name: "notion",
		status: "auth-required",
		transport: "http",
		owned_scope: "project",
	},
];

/**
 * The servers whose remedy is a CREDENTIAL rather than a grant.
 *
 * Three cases in one payload, because the row's control is decided from them:
 * a stdio child declaring an `env` name, an http server declaring a `header` name
 * (its transport refuses OAuth — `transport_oauth_supported: false` is the only
 * value that means a definite refusal), and a server that declares NOTHING, which
 * keeps the sentence pointing at the surface that owns its configuration.
 * `environment_keys`/`header_keys` carry names only — the backend publishes what
 * a config references and never a value.
 */
export const mcpKeyAuth = (): McpWireRow[] => [
	{ name: "files", status: "connected", tool_count: 12, owned_scope: "global" },
	{
		name: "google-workspace",
		status: "auth-required",
		transport: "stdio",
		environment_keys: ["GOOGLE_CLIENT_SECRET"],
		owned_scope: "global",
	},
	{
		name: "legacy-stdio",
		status: "auth-required",
		transport: "stdio",
		owned_scope: "global",
	},
	{
		name: "slack",
		status: "auth-required",
		transport: "http",
		transport_oauth_supported: false,
		header_keys: ["Authorization"],
		owned_scope: "global",
	},
];

/** A grant the backend says is RUNNING, which must never read as complete. */
export const mcpGrantRunning = (): McpWireOperation[] => [
	{
		id: "1".repeat(32),
		name: "notion",
		action: "reauth",
		status: "running",
		created_at: 1_760_000_000,
		credential_removed: false,
	},
];

/** The same grant after the backend reported a failure. */
export const mcpGrantFailed = (): McpWireOperation[] => [
	{ ...mcpGrantRunning()[0], status: "failed" },
];

/**
 * A cancelled grant that took the credential with it.
 *
 * `grants.py:168-175`: a cancel between the grant's delete and its reconnect
 * leaves the server with NO credential, which is the one thing that separates
 * "cancelled, try again" from "cancelled, and your credential is gone".
 */
export const mcpGrantCancelledRemoved = (): McpWireOperation[] => [
	{ ...mcpGrantRunning()[0], status: "cancelled", credential_removed: true },
];

/**
 * Two operations the backend FINISHED earlier in this session.
 *
 * The case the fold has to refuse: settled operations stay in `mcp.list` for the
 * rest of the session (the backend evicts only at 64), so these sit beside servers
 * that are problems AGAIN — `hubspot`'s credential expired after a successful
 * grant, `slack`'s transport dropped after a successful connect. Neither settled
 * op may be rendered as the row's state, and neither may delete the row's remedy
 * (code review round 1, finding 1).
 */
export const mcpGrantSettled = (): McpWireOperation[] => [
	{
		...mcpGrantRunning()[0],
		id: "2".repeat(32),
		name: "hubspot",
		status: "complete",
		created_at: 1_760_000_100,
	},
	{
		...mcpGrantRunning()[0],
		id: "3".repeat(32),
		name: "slack",
		action: "connect",
		status: "complete",
		created_at: 1_760_000_200,
	},
];

/** The two servers those completed operations were about, problem again. */
export const mcpProblemAgain = (): McpWireRow[] => [
	{ name: "files", status: "connected", tool_count: 12, owned_scope: "global" },
	{
		name: "hubspot",
		status: "auth-required",
		transport: "http",
		owned_scope: "global",
	},
	{
		name: "slack",
		status: "disconnected",
		transport: "http",
		owned_scope: "global",
	},
];

export const mcpDisconnected = (): McpWireRow[] => [
	{ name: "files", status: "connected", tool_count: 12, owned_scope: "global" },
	{ name: "playwright", status: "disconnected", source: "~/.claude.json" },
];

/** A word this build has never been taught, beside one it has. */
export const mcpUnknownStatus = (): McpWireRow[] => [
	{ name: "files", status: "connected", tool_count: 12, owned_scope: "global" },
	{ name: "homeassistant", status: "reticulating", owned_scope: "global" },
];

/** The cold facade's payload: `cold` on every row, no runtime attached. */
export const mcpCold = (): McpWireRow[] => [
	{ name: "files", status: "cold", owned_scope: "global" },
	{ name: "notion", status: "cold", owned_scope: "project" },
];

/** One server coming up, which is not a problem and must not light the dot. */
export const mcpConnecting = (): McpWireRow[] => [
	{ name: "files", status: "connected", tool_count: 12, owned_scope: "global" },
	{ name: "notion", status: "connecting", owned_scope: "project" },
];

/* ------------------------------------------------------------------ */
/* Wakes (`docs/composer-wakes.md`)                                    */
/* ------------------------------------------------------------------ */

/**
 * One armed wake schedule in `WakeState`'s own shape.
 *
 * `next_due_at` is epoch MILLISECONDS — deliberately NOT `at()` above it, which
 * mints epoch SECONDS for the job rows. Getting this wrong is a factor of 1000
 * with nothing on screen to say so: the label would simply print a 1970 date, so
 * the two helpers are kept apart rather than sharing one `toWireInstant`.
 */
const wakeSchedule = (spec: {
	id: string;
	message: string;
	/** Minutes from the fixture's now, so a frame's labels are reproducible. */
	dueInMinutes: number;
	/** `every_ms`: the recurrence interval, in MINUTES for legibility. */
	everyMinutes?: number;
	/**
	 * `limit`: how many deliveries the schedule was created to make.
	 *
	 * The bounded clause is rendered from `limit - fired_count`, NOT from a
	 * `remaining` written here, because that is what the wire carries: `remaining`
	 * is declared on `WakeState` and unpopulated by both publishing paths, which was
	 * measured against a live backend and is why `run-detail-model.ts` falls back to
	 * the scheduler's own arithmetic. A fixture that filled `remaining` would render
	 * the bounded clause off a field the product never sends.
	 */
	limit?: number;
	firedCount?: number;
}): Record<string, unknown> => ({
	id: spec.id,
	message: spec.message,
	next_due_at: FIXTURE_NOW_MS + spec.dueInMinutes * 60_000,
	created_at: FIXTURE_NOW_MS - 3_600_000,
	every_ms: spec.everyMinutes === undefined ? null : spec.everyMinutes * 60_000,
	remaining: null,
	limit: spec.limit ?? null,
	fired_count: spec.firedCount ?? 0,
});

/** The long prompt, for the row that has to clamp one and keep the whole text. */
const LONG_WAKE_MESSAGE =
	"Reconcile the March invoices against the payments ledger, group the unpaid rows by customer, confirm what 'pending' means with finance (two rows need a decision), then write reports/unpaid-march.md from the reconciled totals before the month closes";

/**
 * One single-shot wake and nothing else: the wake chip alone, at the row's start.
 *
 * The state the chip's COUNT gate exists for is the one with no wakes at all
 * (`idle`), and this is its opposite: a session whose only pending thing is a
 * schedule, which is exactly what nothing in this app could show before.
 */
export const wakesOnly = (): RunDetailsInput => ({
	nowMs: FIXTURE_NOW_MS,
	jobs: [],
	todos: [],
	wakes: [
		wakeSchedule({
			id: "w1",
			message: "Check the 09:00 deploy finished",
			dueInMinutes: 34,
		}),
	],
});

/**
 * One engine-owned row beside one ordinary one: the two verdicts the wakes
 * control model draws differently, on one list.
 *
 * `aida-cadence` is the id `local_operator/aida/proactive.py` owns (its
 * `ROW_PREFIX` is `aida-`, and `is_aida_row` is the one reader), so the row
 * carries the managed state and NO control: the engine re-arms it, and the
 * desktop route refuses the id (its `WakeId` pattern is `^w\\d{1,4}$`) before any
 * handler. The `w1` beside it is the operator's own schedule, which is why it
 * keeps its one-press `Cancel`.
 */
export const wakesManaged = (): RunDetailsInput => ({
	nowMs: FIXTURE_NOW_MS,
	jobs: [],
	todos: [],
	wakes: [
		wakeSchedule({
			id: "aida-cadence",
			message: "Aida's daily check-in",
			dueInMinutes: 540,
			everyMinutes: 1_440,
		}),
		wakeSchedule({
			id: "w1",
			message: "4-hourly proactive check-in (operator-set cadence)",
			dueInMinutes: 12,
			everyMinutes: 240,
		}),
	],
});

/**
 * The three cadences on one list, and published OUT of due order.
 *
 * `frontend.wakes` is the backend's own schedule order — `w1`..`w16`, which is
 * creation order — so a fixture in due order would hide the sort the section
 * does. Here `w3` fires first, then the unbounded `every 1h30m` `w2`, then the
 * off-day `once` `w1`, and the limit-bounded `w4` last: four DATED rows, in the
 * order the committed frame prints. (An earlier version of this sentence claimed
 * the fourth row was undated and skipped `w1`; agent review round 1's nit 4 is
 * right that this fixture has four dated rows and no undated one. The undated
 * case is real and is covered where it belongs — `run-detail-model.test.mjs`'s
 * "a row with no readable instant sorts last" — rather than by a claim about a
 * fixture that does not contain it.)
 */
export const wakesRecurring = (): RunDetailsInput => ({
	nowMs: FIXTURE_NOW_MS,
	jobs: [],
	todos: [],
	wakes: [
		wakeSchedule({
			id: "w2",
			message: "Sweep the ingest queue for stuck rows",
			dueInMinutes: 90,
			everyMinutes: 90,
		}),
		wakeSchedule({
			id: "w1",
			message: "One-shot: ping the staging cluster",
			dueInMinutes: 240,
		}),
		wakeSchedule({
			id: "w4",
			message: "Summarise the day's failed jobs",
			dueInMinutes: 1_500,
			everyMinutes: 360,
			limit: 3,
		}),
		wakeSchedule({
			id: "w3",
			message: "Stand-up reminder",
			dueInMinutes: 12,
		}),
	],
});

/**
 * Nine schedules — all nine drawn, because the cap IS the wire's own ceiling.
 *
 * `WAKE_ROW_CAP` is `MAX_WAKE_SCHEDULES = 16`, so nine is an ordinary full
 * scheduler and this fixture renders nine rows with no overflow marker. (It said
 * "six rows and its marker" until round 2: that was written against the six-row
 * cap and was falsified by the frame it feeds the moment UX round 1's U1 moved
 * the number. A payload past 16 — which no fixture here can produce, and which
 * `run-detail-model.test.mjs` builds by hand for the marker's own case — is what
 * the marker is for.)
 */
export const wakesMany = (): RunDetailsInput => ({
	nowMs: FIXTURE_NOW_MS,
	jobs: [],
	todos: [],
	wakes: Array.from({ length: 9 }, (_, index) =>
		wakeSchedule({
			id: `w${index + 1}`,
			message: `Wake ${index + 1}: ${WAKE_MANY_MESSAGES[index]}`,
			dueInMinutes: (index + 1) * 45,
			everyMinutes: index % 3 === 0 ? 1_440 : undefined,
		}),
	),
});

/** Nine distinct prompts, so no two rows in that frame read alike. */
const WAKE_MANY_MESSAGES = [
	"poll the build queue",
	"check the nightly import",
	"re-read the ledger",
	"ping the staging cluster",
	"sweep the ingest queue",
	"verify the backups",
	"refresh the exchange rates",
	"reconcile the card statement",
	"summarise the failed jobs",
];

/** The long prompt, and its single-shot cadence beside the truncation claim. */
export const wakeLongMessage = (): RunDetailsInput => ({
	nowMs: FIXTURE_NOW_MS,
	jobs: [],
	todos: [],
	wakes: [
		wakeSchedule({
			id: "w1",
			message: LONG_WAKE_MESSAGE,
			dueInMinutes: 45,
		}),
	],
});

/**
 * A plan and an armed wake together.
 *
 * The pair the composer's row has to hold: the plan chip and the wake chip on
 * one line (the FIRST_CHIP rule's two-leading-chips case, with the goal absent),
 * and the pane's To-dos and Wakes sections in one scroll region.
 */
export const wakesAndPlan = (): RunDetailsInput => ({
	nowMs: FIXTURE_NOW_MS,
	jobs: [],
	todos: longPlan(),
	wakes: [
		wakeSchedule({
			id: "w1",
			message: "Stand-up reminder",
			dueInMinutes: 12,
		}),
		wakeSchedule({
			id: "w2",
			message: "Sweep the ingest queue for stuck rows",
			dueInMinutes: 90,
			everyMinutes: 90,
		}),
	],
});

/* ------------------------------------------------------------------ */
/* Monitors (the monitor design doc § 12)                              */
/* ------------------------------------------------------------------ */

/**
 * One armed monitor in `MonitorState`'s own shape — the spec's identity fields
 * joined with the health counters, which is exactly what the scheduler's
 * `index_rows()` publishes (design § 10.2).
 *
 * `next_due_at` and `last_check_at` are epoch MILLISECONDS — deliberately NOT
 * `at()` above, which mints epoch SECONDS for the job rows. Getting either wrong
 * is a factor of 1000 with nothing on screen to say so: the label would simply
 * print a 1970 date, so the units are spelled on the fields rather than left to
 * the reader's sense of which clock a field came off.
 *
 * `disabled_reason` is the wire's own shape — the check's last error line, which
 * the scheduler copies into the counters when the failure ladder trips
 * (`scheduler.py`: `counters["disabled_reason"] = counters["last_error"]`) — so
 * a fixture states a plausible stderr line rather than a sentence about being
 * disabled that no writer would produce.
 */
const monitorWatch = (spec: {
	id: string;
	name: string;
	/** Minutes from the fixture's now; `null` for a monitor with no due slot. */
	dueInMinutes: number | null;
	/** `every_ms`: the check interval, in MINUTES for legibility. */
	everyMinutes?: number;
	/** Minutes since the last check, when one has run. */
	lastCheckMinutesAgo?: number;
	checks?: number;
	description?: string;
	consecutiveFailures?: number;
	disabled?: boolean;
	disabledReason?: string;
}): Record<string, unknown> => ({
	id: spec.id,
	name: spec.name,
	tool: "bash",
	arguments: { command: "gh pr view 1710 --json state,reviews" },
	every_ms: (spec.everyMinutes ?? 1) * 60_000,
	until_at: null,
	description: spec.description ?? "",
	notify: false,
	sort_lines: false,
	ignore: [],
	cwd: "/tmp/fixture",
	created_at: FIXTURE_NOW_MS - 3_600_000,
	next_due_at:
		spec.dueInMinutes === null
			? null
			: FIXTURE_NOW_MS + spec.dueInMinutes * 60_000,
	last_check_at:
		spec.lastCheckMinutesAgo === undefined
			? 0
			: FIXTURE_NOW_MS - spec.lastCheckMinutesAgo * 60_000,
	checks: spec.checks ?? 0,
	deliveries: 0,
	consecutive_failures: spec.consecutiveFailures ?? 0,
	disabled: spec.disabled ?? false,
	disabled_reason: spec.disabledReason ?? "",
});

/**
 * One watch and nothing else: the monitor chip alone, at the row's start, and
 * the Monitors section as the pane's only section.
 *
 * The state the whole slice exists for — a session whose only standing fact is
 * something being WATCHED, which nothing in this app could show before.
 */
export const monitorsOnly = (): RunDetailsInput => ({
	nowMs: FIXTURE_NOW_MS,
	jobs: [],
	todos: [],
	monitors: [
		monitorWatch({
			id: "m1",
			name: "loom-pr-1710",
			dueInMinutes: 1,
			lastCheckMinutesAgo: 1,
			checks: 41,
			description: "Watch the PR's review state for new reviews",
		}),
	],
});

/**
 * The three health states on ONE list, published out of due order — which is
 * also the section's ordering claim, the twin of `wakesRecurring`'s.
 *
 * Live and simply waiting (`loom-pr-1710`, due soonest, `41 checks` so far),
 * mid-ladder (`ingest-queue`, `3 failed`), and parked by the ladder
 * (`staging-pings`, no due slot — its slot reads `disabled` and its tail is the
 * reason the counters carry). The disabled row arrives LAST on the wire and
 * sorts last here too, because its `next_due_at` is null.
 */
export const monitorsHealth = (): RunDetailsInput => ({
	nowMs: FIXTURE_NOW_MS,
	jobs: [],
	todos: [],
	monitors: [
		monitorWatch({
			id: "m2",
			name: "ingest-queue",
			dueInMinutes: 3,
			lastCheckMinutesAgo: 2,
			checks: 12,
			consecutiveFailures: 3,
			description: "Sweep the ingest queue for stuck rows",
		}),
		monitorWatch({
			id: "m3",
			name: "staging-pings",
			dueInMinutes: null,
			lastCheckMinutesAgo: 9,
			checks: 57,
			disabled: true,
			disabledReason: "connection refused",
			description: "Ping the staging cluster",
		}),
		monitorWatch({
			id: "m1",
			name: "loom-pr-1710",
			dueInMinutes: 1,
			lastCheckMinutesAgo: 1,
			checks: 41,
			description: "Watch the PR's review state for new reviews",
		}),
	],
});

/**
 * Nine monitors — ONE past `MONITOR_ROW_CAP` (8), so the overflow marker is in
 * frame.
 *
 * The cap is the arm path's own `values.monitor.maxMonitors` default, so nine is
 * reachable the way a full session with the setting raised would be, and the
 * marker's wording ("1 more monitor") is what that state has to read like.
 */
export const monitorsMany = (): RunDetailsInput => ({
	nowMs: FIXTURE_NOW_MS,
	jobs: [],
	todos: [],
	monitors: Array.from({ length: 9 }, (_, index) =>
		monitorWatch({
			id: `m${index + 1}`,
			name: `watch-${index + 1}`,
			dueInMinutes: (index + 1) * 2,
			lastCheckMinutesAgo: index + 1,
			checks: 10 * (index + 1),
			everyMinutes: index % 3 === 0 ? 30 : 1,
			description: `Watch ${MONITOR_MANY_DESCRIPTIONS[index]}`,
		}),
	),
});

/** Nine distinct subjects, so no two rows in that frame read alike. */
const MONITOR_MANY_DESCRIPTIONS = [
	"the build queue for a stuck job",
	"the nightly import's row counts",
	"the ledger for the unpaid rows",
	"the staging cluster for a failed ping",
	"the ingest queue for stuck rows",
	"the backup log for last night's run",
	"the exchange-rate feed for a stale quote",
	"the card statement for a new charge",
	"the failed-jobs list for a retry",
];

/** The long prose, for the row that has to clamp one and keep the whole text. */
const LONG_MONITOR_DESCRIPTION =
	"Watch the pull request's review state for anything that moves: new review comments, a changed approval, the merge queue position, and the check runs against the head commit, then report only what changed since the last look before the release window closes";

/**
 * One watch whose description is longer than the row can show.
 *
 * The truncation claim: the description is the one unbounded, authored string on
 * a monitor row, so it clamps at two lines while the whole text stays readable
 * on hover and in the accessible name. The pair is `monitorsOnly` above,
 * whose description fits — an ellipsis with nothing beside it is not a
 * comparison.
 */
export const monitorLongDescription = (): RunDetailsInput => ({
	nowMs: FIXTURE_NOW_MS,
	jobs: [],
	todos: [],
	monitors: [
		monitorWatch({
			id: "m1",
			name: "release-gate",
			dueInMinutes: 2,
			lastCheckMinutesAgo: 1,
			checks: 8,
			description: LONG_MONITOR_DESCRIPTION,
		}),
	],
});

/**
 * Wakes and watches together: both standing-fact sections in one scroll region
 * and both count chips on the row above them, the wakes first.
 *
 * The pair order is the TUI band's ("wake rows first, then a monitor section"),
 * and this fixture is what the pane's section order and the chip group's order
 * are read against.
 */
export const monitorsAndWakes = (): RunDetailsInput => ({
	nowMs: FIXTURE_NOW_MS,
	jobs: [],
	todos: [],
	wakes: [
		wakeSchedule({
			id: "w1",
			message: "Stand-up reminder",
			dueInMinutes: 12,
		}),
		wakeSchedule({
			id: "w2",
			message: "Sweep the ingest queue for stuck rows",
			dueInMinutes: 90,
			everyMinutes: 90,
		}),
	],
	monitors: [
		monitorWatch({
			id: "m1",
			name: "loom-pr-1710",
			dueInMinutes: 1,
			lastCheckMinutesAgo: 1,
			checks: 41,
			description: "Watch the PR's review state for new reviews",
		}),
		monitorWatch({
			id: "m2",
			name: "ingest-queue",
			dueInMinutes: 3,
			lastCheckMinutesAgo: 2,
			checks: 12,
			consecutiveFailures: 3,
			description: "Sweep the ingest queue for stuck rows",
		}),
	],
});
