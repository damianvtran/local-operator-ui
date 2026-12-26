import assert from "node:assert/strict";
import { join } from "node:path";
import { test } from "node:test";
import { build } from "esbuild";

/*
 * THE CODE REVIEW PANE'S DERIVATIONS, over the REAL wire shapes (agent review
 * round 1, F3).
 *
 * Every payload below is the shape PR1b (#2112, `02d35709cc`) actually answers
 * with, copied from the source that produces it:
 *
 * - CI rows: `code_requests/adapters/gitlab.py` `ci()` returns
 *   `{status, passed: None, failed: None, pending: None, total: None, url,
 *   raw_status}` for a pipeline with state - the four counters are ALWAYS null
 *   on GitLab; `adapters/github.py` `ci()` keeps counters it counted.
 * - Lanes: `code_requests/rounds.py` `LaneState.to_payload()` - `round` is
 *   OMITTED when the parser could not place one, `state_copy` is the backend's
 *   derived sentence, `verdict_class` the parser's class.
 * - Rows: `service.view_row()` + `server/routes/desktop_code_requests.py`
 *   `_row_payload()` - `link_only_hint` is the per-forge remedy sentence,
 *   `reason` the verbatim cause, `summary.comments` a number or null,
 *   `cooling` a host-to-epoch map, `scan_state` `ready`|`refreshing`|`missing`.
 *
 * These are the tests whose absence let F1 (`null/null passed`) and F2 (`Round
 * undefined`) ship: the model is pure, so an absence of coverage is the whole
 * reason they were invisible to a green suite.
 */

const bundle = await build({
	stdin: {
		contents: [
			'export { ciClause, laneStateClause, roundSegments, laneLines, commentClause, linkOnlyRemedy, toolOutputNote, forgeSigil, identityLabel, repoName, pathLineFor, rowAriaLabel, rowTag, attentionCause, needsAttention, rowHasPendingCi, chipClause, coolingClauses, groupRows, laneSegmentTone, refreshCaption, rowNotice, fetchStateOf, rowIsLoading, PENDING_REVEAL_MS } from "./src/renderer/src/features/code-review/code-review-model";',
			'export { intervalFor, SCAN_POLL_MS, codeRequestsEnabled, appliedAfterFrame, chipState } from "./src/renderer/src/features/code-review/hooks/use-code-requests";',
			'export { populatedRows, linkOnlyList, couldNotRefreshList, pendingList, staleList, rateLimitedList, viaRows } from "./src/renderer/src/features/code-review/code-review-fixtures";',
			'export { t } from "./src/i18n/messages";',
		].join("\n"),
		resolveDir: process.cwd(),
		loader: "ts",
	},
	bundle: true,
	format: "esm",
	platform: "node",
	write: false,
	alias: {
		// The renderer's own path aliases, restated because esbuild reads the ROOT
		// tsconfig by default and the renderer's mapping lives in `tsconfig.app.json`.
		"@shared": join(process.cwd(), "src/renderer/src/shared"),
		"@features": join(process.cwd(), "src/renderer/src/features"),
		"@assets": join(process.cwd(), "src/renderer/src/assets"),
	},
	logLevel: "silent",
});
const mod = await import(
	`data:text/javascript;base64,${Buffer.from(bundle.outputFiles[0].text).toString("base64")}`
);
const {
	ciClause,
	laneStateClause,
	roundSegments,
	laneLines,
	commentClause,
	linkOnlyRemedy,
	toolOutputNote,
	forgeSigil,
	identityLabel,
	repoName,
	pathLineFor,
	rowAriaLabel,
	rowTag,
	attentionCause,
	needsAttention,
	rowHasPendingCi,
	rowNotice,
	fetchStateOf,
	rowIsLoading,
	PENDING_REVEAL_MS,
	chipClause,
	coolingClauses,
	groupRows,
	refreshCaption,
	intervalFor,
	SCAN_POLL_MS,
	codeRequestsEnabled,
	appliedAfterFrame,
	chipState,
	populatedRows,
	linkOnlyList,
	couldNotRefreshList,
	pendingList,
	staleList,
	rateLimitedList,
	viaRows,
} = mod;

/*
 * Hoisted from the `assert.match` call sites: a regex literal inside a test
 * callback reads as newly compiled per run and trips `useTopLevelRegex`
 * (agent review round 2, m3). One name per assertion role.
 */
const ROW_ARIA_FULL =
	/^damianvtran\/local-operator #1904: feat: a thing, open, Round 2 · remediation posted · awaiting re-review, opens in your browser$/;
const ROW_ARIA_DEEP_PATH = /^minervaai\/services\/core !276: /;
const COOLING_GITHUB_LINE = /^GitHub rate-limited until /;

/* ------------------------------------------------------------------ shapes */

const gitlabCi = (status) => ({
	status,
	passed: null,
	failed: null,
	pending: null,
	total: null,
	url: "https://gitlab.com/minervaai/minerva-skills/-/pipelines/2924686797",
	raw_status: status,
});

const githubCi = (over = {}) => ({
	status: "success",
	passed: 23,
	failed: 0,
	pending: 0,
	total: 23,
	url: null,
	...over,
});

/** `LaneState.to_payload()` with a round; the value-fields appear only when set. */
const lane = (over = {}) => ({
	lane: "agent",
	state: "clean",
	state_copy: "clean, fresh",
	freshness: "fresh",
	verdict_class: "clean",
	...over,
});

const row = (over = {}) => ({
	key: "gh:1904",
	url: "https://github.com/damianvtran/local-operator/pull/1904",
	forge: "github",
	host: "github.com",
	project: "damianvtran/local-operator",
	number: 1904,
	relation: "opened",
	relations: ["opened"],
	acted: [],
	mention: { sources: ["tool_create"], count: 1, first_at: 1, last_at: 2 },
	link_only: false,
	first_at: 1,
	last_at: 2,
	...over,
});

const list = (rows, over = {}) => ({
	session_id: "a1b2c3d4e5f6",
	revision: 7,
	rows,
	tool_output_only_count: 0,
	tool_output_truncated: false,
	cooling: {},
	scan_state: "ready",
	updated_at: 1791554400,
	...over,
});

/* ---------------------------------------------------------------- CI clause */

test("GitLab's null counts read as status words, never `null/null passed`", () => {
	assert.deepEqual(ciClause(gitlabCi("success")), {
		text: "CI passed",
		tone: "plain",
	});
	assert.deepEqual(ciClause(gitlabCi("failure")), {
		text: "CI failing",
		tone: "danger",
	});
	assert.deepEqual(ciClause(gitlabCi("pending")), {
		text: "CI pending",
		tone: "muted",
	});
});

test("a failure with counts keeps the count and outranks the status word", () => {
	assert.deepEqual(
		ciClause(githubCi({ status: "failure", passed: 22, failed: 2, total: 24 })),
		{ text: "2 failing", tone: "danger" },
	);
	assert.deepEqual(
		ciClause(githubCi({ status: "pending", failed: 1, passed: 0, total: 4 })),
		{ text: "1 failing", tone: "danger" },
	);
});

test("numeric success reads N/N passed, and a pending count reads CI running", () => {
	assert.deepEqual(ciClause(githubCi()), {
		text: "23/23 passed",
		tone: "plain",
	});
	assert.deepEqual(
		ciClause(
			githubCi({
				status: "pending",
				passed: 0,
				failed: 0,
				pending: 3,
				total: 3,
			}),
		),
		{ text: "CI running", tone: "muted" },
	);
});

test("no checks and missing CI are distinct absences", () => {
	assert.deepEqual(
		ciClause(githubCi({ status: "none", total: 0, passed: 0 })),
		{
			text: "No checks yet",
			tone: "muted",
		},
	);
	assert.equal(ciClause(null), null, "a missing ci record renders no clause");
	assert.equal(ciClause(undefined), null);
});

/* ------------------------------------------------------------------- lanes */

test("an absent round prints the state without a number, never `Round undefined`", () => {
	assert.equal(laneStateClause(lane()), "clean", "no round -> no number");
	assert.equal(laneStateClause(lane({ round: 1 })), "Round 1 · clean");
	assert.equal(
		laneStateClause(lane({ round: 2, state: "remediation_posted" })),
		"Round 2 · remediation posted · awaiting re-review",
	);
	assert.equal(
		laneStateClause(lane({ state: "awaiting_review", round: null })),
		"No agent review yet",
	);
});

test("no known round paints no segments; earlier rounds are neutral; a stale clean is muted", () => {
	assert.deepEqual(roundSegments(lane()), [], "round absent -> no segments");
	assert.deepEqual(
		roundSegments(lane({ round: 2 })).map((s) => s.tone),
		["muted", "success"],
	);
	assert.deepEqual(
		roundSegments(
			lane({ round: 2, freshness: "stale", reviewed_head: "a3ffd2b6" }),
		).map((s) => s.tone),
		["muted", "muted"],
		"a stale clean must not paint success",
	);
	assert.deepEqual(
		roundSegments(lane({ round: 1, state: "findings_open" })).map(
			(s) => s.tone,
		),
		["warning"],
	);
});

test("the lane line joins the clause with the stale caption and keeps lane order", () => {
	const lines = laneLines(
		row({
			summary: {
				state: "open",
				draft: false,
				title: "t",
				head_sha: "9d29452c11",
				updated_at: 1,
			},
			lanes: [
				lane({ round: 2, freshness: "stale", reviewed_head: "3f2a91b7" }),
				lane({ lane: "qa", round: 1 }),
			],
		}),
	);
	assert.equal(lines.length, 2);
	assert.equal(lines[0].name, "Code");
	assert.equal(
		lines[0].clause,
		"Round 2 · clean · stale — reviewed 3f2a91b, head 9d29452",
	);
});

/* ------------------------------------------------------- rows and captions */

test("link_only_hint is rendered verbatim, per forge; the fallback is plain", () => {
	assert.equal(
		linkOnlyRemedy(
			row({
				link_only: true,
				link_only_hint:
					"Link only — sign in with the gh CLI to track this one.",
			}),
		),
		"Link only — sign in with the gh CLI to track this one.",
	);
	assert.equal(
		linkOnlyRemedy(
			row({
				forge: "gitea",
				link_only: true,
				link_only_hint: "Link only — this host isn't tracked yet.",
			}),
		),
		"Link only — this host isn't tracked yet.",
	);
	assert.equal(
		linkOnlyRemedy(
			row({
				forge: "gitlab",
				link_only: true,
				link_only_hint:
					"Link only — sign in with the glab CLI to track this one.",
			}),
		),
		"Link only — sign in with the glab CLI to track this one.",
	);
	assert.equal(linkOnlyRemedy(row({ link_only: true })), "Link only");
});

test("comments: null renders no clause, a number renders the count", () => {
	assert.equal(commentClause(null), null);
	assert.equal(commentClause(undefined), null);
	assert.equal(commentClause(6), "6 comments");
	assert.equal(commentClause(1), "1 comment");
});

test("a truncated tool-output count carries a +", () => {
	assert.equal(toolOutputNote(2, false), "2 more seen in tool output");
	assert.equal(toolOutputNote(700, true), "700+ more seen in tool output");
});

test("the attention cause names what is actually wrong", () => {
	const checksFailing = row({
		summary: {
			state: "open",
			draft: false,
			title: "t",
			head_sha: "a",
			updated_at: 1,
			ci: gitlabCi("failure"),
		},
		lanes: [lane({ round: 1 })],
	});
	assert.equal(attentionCause([checksFailing]), "checks failing");
	const findingsOpen = row({
		summary: {
			state: "open",
			draft: false,
			title: "t",
			head_sha: "a",
			updated_at: 1,
			ci: githubCi(),
		},
		lanes: [lane({ round: 1, state: "findings_open" })],
	});
	assert.equal(attentionCause([findingsOpen]), "findings open");
	assert.equal(
		attentionCause([
			row({
				...findingsOpen,
				summary: { ...findingsOpen.summary, ci: gitlabCi("failure") },
			}),
		]),
		"findings open · checks failing",
	);
	assert.equal(
		attentionCause([
			row({ summary: { ...findingsOpen.summary, ci: githubCi() } }),
		]),
		null,
	);
	assert.equal(
		attentionCause([row({ ...findingsOpen, relation: "mentioned" })]),
		null,
		"a mentioned row is not this session's work",
	);
	assert.equal(needsAttention([checksFailing]), true);
});

test("a row with a pending CI is the poll rule's second term", () => {
	assert.equal(
		rowHasPendingCi(
			row({
				summary: {
					state: "open",
					draft: false,
					title: "t",
					head_sha: "a",
					updated_at: 1,
					ci: githubCi({
						status: "pending",
						passed: 0,
						failed: 0,
						pending: 2,
						total: 2,
					}),
				},
			}),
		),
		true,
	);
	assert.equal(
		rowHasPendingCi(
			row({
				summary: {
					state: "open",
					draft: false,
					title: "t",
					head_sha: "a",
					updated_at: 1,
					ci: githubCi(),
				},
			}),
		),
		false,
	);
	assert.equal(rowHasPendingCi(row()), false, "no summary -> not pending");
});

test("the chip shows only with a host and a visible row; count is rows.length", () => {
	const rows = [
		row({ key: "gh:1", number: 1 }),
		row({ key: "gl:57", number: 57, forge: "gitlab", relation: "mentioned" }),
		row({ key: "gh:2", number: 2, relation: "mentioned" }),
	];
	const state = chipState(true, rows);
	assert.equal(state.show, true);
	assert.equal(
		state.count,
		3,
		"every visible row counts, collapsed ones never arrive",
	);
	assert.equal(state.opened, 1);
	assert.equal(state.mentioned, 2);
	assert.equal(
		state.label,
		"Open code review — 3 code requests, 1 opened · 2 mentioned",
	);
	assert.equal(
		chipState(true, rows, true).label,
		"Code review is showing — 3 code requests, 1 opened · 2 mentioned",
		"a showing pane flips the lead (UX round 2, U18)",
	);
	assert.equal(chipState(false, rows).show, false, "no slot -> no door");
	assert.equal(chipState(true, []).show, false, "zero rows -> no chip");
	assert.equal(chipClause(1), "1 code request");
});

test("GitLab identities use !N and the aria name says where the press goes", () => {
	assert.equal(forgeSigil(row()), "#");
	assert.equal(forgeSigil(row({ forge: "gitlab" })), "!");
	assert.equal(
		identityLabel(
			row({ forge: "gitlab", project: "minervaai/minerva-skills", number: 57 }),
		),
		"minervaai/minerva-skills !57",
	);
	const label = rowAriaLabel(
		row({
			summary: {
				state: "open",
				draft: false,
				title: "feat: a thing",
				head_sha: "a",
				updated_at: 1,
				ci: githubCi(),
			},
			lanes: [lane({ round: 2, state: "remediation_posted" })],
		}),
	);
	assert.match(label, ROW_ARIA_FULL);
});

/*
 * THE REPO NAME (the operator's ask): the identity line shows the NAME - the
 * last segment of the forge's project path - because the path truncated at the
 * slot's width cut the name off exactly where the identity began.
 *
 * The path shapes below are the FORGE's, not the app's: GitHub and Gitea carry
 * `owner/repo`, GitLab carries a subgroup path, Azure DevOps carries
 * `org/project/_git/repo`, and Gerrit carries a bare project name. ONE rule -
 * the last segment - has to cover all four, or the pane's own identity means
 * something different on each forge.
 */
test("the repo NAME is the last segment of the forge's project path", () => {
	// GitHub / Gitea: `owner/repo`.
	assert.equal(repoName("owner/repo"), "repo");
	// GitLab with a subgroup: `group/subgroup/project`.
	assert.equal(repoName("group/subgroup/project"), "project");
	// Azure DevOps: `org/project/_git/repo` - `_git` is a segment, not a marker.
	assert.equal(repoName("org/project/_git/repo"), "repo");
	// Gerrit: a bare project name, with no separator at all.
	assert.equal(repoName("platform-core"), "platform-core");
	// A trailing separator names nothing after it.
	assert.equal(repoName("owner/repo/"), "repo");
	// Nothing is nothing - a row with no project has no name to show.
	assert.equal(repoName(""), "");
	assert.equal(repoName("   "), "");
});

/*
 * THE PATH LINE'S PREDICATE (agent review round 1, R1-5).
 *
 * The second line under the identity exists to carry the full path beside
 * the name that identifies the repository. A project with NO separator IS its
 * own name, so the line would repeat the name above it and say nothing - and
 * that rule is a derivation about the same project path as the name above
 * it, so it lives in the model beside `repoName` and is tested here.
 *
 * The trailing-separator case is the one that distinguishes the two
 * derivations: `repoName("owner/repo/")` is `repo`, but the path that would
 * be drawn is the whole `owner/repo/`, which is not the name - so the line
 * IS drawn, and it carries the path as it came.
 */
test("the path line is drawn only when the path says more than the name", () => {
	// A path with a separator: the line carries the whole path.
	assert.equal(pathLineFor("owner/repo"), "owner/repo");
	assert.equal(pathLineFor("group/subgroup/project"), "group/subgroup/project");
	assert.equal(pathLineFor("org/project/_git/repo"), "org/project/_git/repo");
	// A bare name IS its own name: no line, because it would repeat it.
	assert.equal(pathLineFor("platform-core"), null);
	assert.equal(pathLineFor(""), null);
	assert.equal(pathLineFor("   "), null);
	// A trailing separator: the name is `repo`, the path is not - the line
	// is drawn, and it carries the path AS IT CAME.
	assert.equal(repoName("owner/repo/"), "repo");
	assert.equal(pathLineFor("owner/repo/"), "owner/repo/");
});

/*
 * THE FULL PATH IS NEVER LOST (the pin beside the name derivation).
 *
 * The NAME is a DISPLAY derivation: the accessible name and the identity's
 * `title` still carry the whole project path, because "which repository" and
 * "which full path" are different questions and a screen reader is owed the
 * whole of the second. This test is what stops the name from quietly
 * REPLACING the path in the accessible name - the failure a display-only
 * change invites.
 */
test("the row's accessible name keeps the FULL project path, not the repo name", () => {
	const deep = row({
		key: "gl:276",
		forge: "gitlab",
		project: "minervaai/services/core",
		number: 276,
		summary: {
			state: "open",
			draft: false,
			title: "feat(core): a thing",
			head_sha: "a",
			updated_at: 1,
			ci: gitlabCi("success"),
		},
	});
	assert.equal(repoName(deep.project), "core");
	assert.equal(identityLabel(deep), "minervaai/services/core !276");
	const label = rowAriaLabel(deep);
	assert.match(label, ROW_ARIA_DEEP_PATH);
	assert.ok(
		!label.startsWith("core "),
		"the accessible name must not carry the bare repo name in place of the path",
	);
});

/*
 * THE RELATION IS IN THE ROW'S NAME (QA round 2, Q-3).
 *
 * The marker line is a VISUAL line: it yields where the row is tight, and a
 * screen reader that only had the identity, the state and the title could
 * not hear the one word that keeps a row from claiming to be opened when the
 * backend never said so. The marker is therefore carried in the accessible
 * name, in the same words the row draws - and the two come from ONE
 * derivation (`rowTag`), so the row and its name can never state the
 * relation two ways.
 */
/* The regexes live at the top level of the file (biome's `useTopLevelRegex`),
 * and this file already keeps its own above the cases. */
const UNKNOWN_MARKER = /unknown — possibly opened/;
const expectedViaTag = () =>
	mod.t("ui.code_review.relation.subagent_path", {
		path: [mod.t("ui.roles.coder"), mod.t("ui.roles.reviewer")].join(" › "),
	});
const NO_VIA = /via subagent/;

test("the accessible name carries the relation marker the row draws", () => {
	// The truth case: `unknown` is the backend's word, and the pane never
	// re-derives it into `opened`.
	const unknown = row({ key: "gh:1999", relation: "unknown", via: null });
	assert.equal(rowTag(unknown), "unknown — possibly opened");
	assert.match(
		rowAriaLabel(unknown),
		UNKNOWN_MARKER,
		"the accessible name must carry the relation a screen reader would otherwise never hear",
	);
	// The relation in the label is the marker the row DRAWS, not a second
	// statement of it: the one derivation, carried.
	assert.ok(
		rowAriaLabel(unknown).includes(rowTag(unknown)),
		"the accessible name must carry the marker line the row draws, whole",
	);

	// The propagation path is a marker too, and is carried the same way.
	const via = row({
		key: "gh:2201",
		relation: "opened",
		via: { agent_role: "coder", path: ["coder", "reviewer"] },
	});
	assert.equal(rowTag(via), expectedViaTag());
	assert.ok(rowAriaLabel(via).includes(expectedViaTag()));
	assert.ok(
		rowAriaLabel(via).includes(mod.t("ui.roles.coder")) &&
			rowAriaLabel(via).includes(mod.t("ui.roles.reviewer")),
		"the accessible name carries the localized built-in role labels",
	);
	assert.ok(
		rowAriaLabel(via).includes(rowTag(via)),
		"the accessible name must carry the marker line the row draws, whole",
	);

	// A row with no marker carries none: the name is not padded with a
	// relation that does not exist.
	const plain = row({ key: "gh:1904", relation: "opened", via: null });
	assert.equal(rowTag(plain), null);
	assert.doesNotMatch(rowAriaLabel(plain), NO_VIA);
});

test("groupRows survives a null mention.last_at (the F2 NaN class)", () => {
	const sorted = groupRows([
		row({
			key: "a",
			mention: { sources: ["user"], count: 1, first_at: null, last_at: null },
		}),
		row({
			key: "b",
			mention: { sources: ["user"], count: 1, first_at: 1, last_at: 10 },
		}),
	]);
	assert.deepEqual(
		sorted.opened.map((r) => r.key),
		["b", "a"],
	);
});

/* -------------------------------------------------------------- the rules */

test("the refetch rule: 60 s only for a visible pane on a running turn or pending CI", () => {
	const idle = list([
		row({
			summary: {
				state: "open",
				draft: false,
				title: "t",
				head_sha: "a",
				updated_at: 1,
				ci: githubCi(),
			},
		}),
	]);
	assert.equal(
		intervalFor(idle, { visible: false, sessionLive: false }),
		false,
		"no pane, no timer",
	);
	assert.equal(
		intervalFor(idle, { visible: true, sessionLive: false }),
		false,
		"idle + settled CI costs nothing",
	);
	assert.equal(intervalFor(idle, { visible: true, sessionLive: true }), 60_000);
	const pending = list([
		row({
			summary: {
				state: "open",
				draft: false,
				title: "t",
				head_sha: "a",
				updated_at: 1,
				ci: githubCi({
					status: "pending",
					passed: 0,
					failed: 0,
					pending: 1,
					total: 1,
				}),
			},
		}),
	]);
	assert.equal(
		intervalFor(pending, { visible: true, sessionLive: false }),
		60_000,
	);
	assert.equal(
		intervalFor(pending, { visible: false, sessionLive: false }),
		false,
		"the chip never polls",
	);
});

test("a scan that has not settled polls at the scan cadence regardless of rows", () => {
	const scanning = list([], { scan_state: "refreshing" });
	assert.equal(
		intervalFor(scanning, { visible: true, sessionLive: false }),
		SCAN_POLL_MS,
	);
	assert.equal(
		intervalFor(scanning, { visible: false, sessionLive: false }),
		false,
	);
	assert.equal(
		intervalFor(list([], { scan_state: "ready" }), {
			visible: true,
			sessionLive: false,
		}),
		false,
		"a settled empty list is a fact, not a reason to poll",
	);
	assert.equal(
		intervalFor(list([], { scan_state: "missing" }), {
			visible: true,
			sessionLive: false,
		}),
		false,
	);
});

test("enablement: session AND capability AND the caller's gate AND a real client", () => {
	const yes = {
		sessionId: "s1",
		capable: true,
		pollEnabled: true,
		provided: true,
	};
	assert.equal(codeRequestsEnabled(yes), true);
	assert.equal(codeRequestsEnabled({ ...yes, sessionId: null }), false);
	assert.equal(
		codeRequestsEnabled({ ...yes, capable: false }),
		false,
		"capability off is fail-closed",
	);
	assert.equal(
		codeRequestsEnabled({ ...yes, pollEnabled: false }),
		false,
		"the host's own gate wins",
	);
	assert.equal(
		codeRequestsEnabled({ ...yes, provided: false }),
		false,
		"no provider -> no fetch",
	);
});

test("feed frames: this session invalidates, another session is ignored, a duplicate is free", () => {
	const frame = { sessionId: "s1", revision: 7 };
	assert.deepEqual(
		appliedAfterFrame(null, frame, "s1"),
		frame,
		"first frame applies",
	);
	assert.deepEqual(
		appliedAfterFrame(frame, { sessionId: "s1", revision: 7 }, "s1"),
		frame,
		"duplicate returns the same object",
	);
	assert.deepEqual(
		appliedAfterFrame(frame, { sessionId: "s2", revision: 9 }, "s1"),
		frame,
		"another session's frame does not replace the applied one",
	);
	assert.deepEqual(
		appliedAfterFrame(frame, { sessionId: "s1", revision: 8 }, "s1"),
		{
			sessionId: "s1",
			revision: 8,
		},
	);
	assert.equal(appliedAfterFrame(null, null, "s1"), null);
	assert.equal(
		appliedAfterFrame(null, frame, null),
		null,
		"no session -> nothing to invalidate",
	);
});

test("cooling clauses name the host and the instant, minute-quiet", () => {
	const lines = coolingClauses(
		{ "github.com": 1791554400 },
		1791554400_000 - 60_000,
	);
	assert.equal(lines.length, 1);
	assert.match(lines[0], COOLING_GITHUB_LINE);
});

test("a row's refresh failure surfaces the backend's own sentence (U5)", () => {
	assert.equal(
		refreshCaption(row()),
		null,
		"a cleanly-read row carries no caption",
	);
	assert.equal(
		refreshCaption(
			row({
				refresh_error:
					"credential rejected — sign in again with gh/glab, then refresh.",
			}),
		),
		"Couldn't refresh: credential rejected — sign in again with gh/glab, then refresh.",
	);
});

test("the row notice follows the backend's reason over the sign-in remedy (Q-11)", () => {
	/*
	 * THE LEGACY PIN: these rows carry NO fetch_state, which is the branch an
	 * older backend reaches; its expectations must survive the per-state
	 * switch below byte-for-byte.
	 */
	const cooling =
		"cooling — this host is rate-limited until 2026-10-10T00:45:41Z; nothing was fetched yet";
	assert.equal(
		rowNotice(
			row({
				link_only: true,
				reason: cooling,
				link_only_hint:
					"Link only — sign in with the gh CLI to track this one.",
				cooling_until: 1791612341,
			}),
		),
		cooling,
		"a cold row on a cooling host states the cooling, not a sign-in it cannot take",
	);
	assert.equal(
		rowNotice(
			row({
				link_only: true,
				link_only_hint: "Link only — this host isn't tracked yet.",
			}),
		),
		"Link only — this host isn't tracked yet.",
		"with no reason, the per-forge remedy sentence stands",
	);
	assert.equal(
		rowNotice(
			row({
				refresh_error:
					"credential rejected — sign in again with gh/glab, then refresh.",
				reason: cooling,
			}),
		),
		"Couldn't refresh: credential rejected — sign in again with gh/glab, then refresh.",
		"a tracked row's failed attempt outranks a bare reason",
	);
	assert.equal(
		rowNotice(row({ reason: "backing off — this ref failed twice in a row" })),
		"backing off — this ref failed twice in a row",
		"a bare reason still speaks for a tracked row",
	);
	assert.equal(rowNotice(row()), null, "a cleanly-read row carries no notice");
});

/* ----------------------------------- the fetch state (design §4 / §8) */

const FETCH_STATES = [
	"pending",
	"ready",
	"stale",
	"unauthenticated",
	"cooling",
	"failed",
	"untracked",
];
const SIGN_IN_REMEDY = "Link only — sign in with the gh CLI to track this one.";

test("fetchStateOf: the wire's seven words pass; absent or unknown is the legacy path", () => {
	for (const state of FETCH_STATES) {
		assert.equal(fetchStateOf(row({ fetch_state: state })), state);
	}
	assert.equal(fetchStateOf(row()), null, "absent (older backend) -> legacy");
	assert.equal(fetchStateOf(row({ fetch_state: null })), null);
	assert.equal(fetchStateOf(row({ fetch_state: "" })), null);
	assert.equal(
		fetchStateOf(row({ fetch_state: "refreshing" })),
		null,
		"scan_state's word is not this field's",
	);
});

test("rowIsLoading is exactly the pending state", () => {
	assert.equal(rowIsLoading(row({ fetch_state: "pending" })), true);
	for (const state of FETCH_STATES.filter((s) => s !== "pending")) {
		assert.equal(rowIsLoading(row({ fetch_state: state })), false);
	}
	assert.equal(
		rowIsLoading(row()),
		false,
		"a legacy row never shows a loading line",
	);
});

test("PENDING_REVEAL_MS is the frozen reveal delay", () => {
	assert.equal(typeof PENDING_REVEAL_MS, "number");
	assert.equal(PENDING_REVEAL_MS, 500);
});

test("a pending row renders no notice - even WITH a hint on the wire (THE pin)", () => {
	assert.equal(
		rowNotice(
			row({
				fetch_state: "pending",
				link_only: true,
				link_only_hint: SIGN_IN_REMEDY,
			}),
		),
		null,
		"an in-flight first read must never surface a remedy",
	);
	assert.equal(
		rowNotice(
			row({
				fetch_state: "pending",
				link_only: true,
				reason: "a sentence from a newer backend",
				link_only_hint: SIGN_IN_REMEDY,
			}),
		),
		null,
	);
});

test("the stale state leads with its own words, never the bare remedy", () => {
	assert.equal(
		rowNotice(
			row({
				fetch_state: "stale",
				refresh_error:
					"credential rejected — sign in again with gh/glab, then refresh.",
			}),
		),
		"Stale — last known, not current: credential rejected — sign in again with gh/glab, then refresh.",
	);
	assert.equal(
		rowNotice(row({ fetch_state: "stale" })),
		"Stale — last known state, not current.",
	);
	assert.equal(
		rowNotice(row({ fetch_state: "stale", link_only_hint: SIGN_IN_REMEDY })),
		"Stale — last known state, not current.",
		"a stale row is never the sign-in remedy",
	);
});

test("per-state notices: unauth and untracked keep the remedy; cooling and failed keep their own copy", () => {
	assert.equal(
		rowNotice(
			row({
				fetch_state: "unauthenticated",
				link_only: true,
				link_only_hint: SIGN_IN_REMEDY,
			}),
		),
		SIGN_IN_REMEDY,
	);
	assert.equal(
		rowNotice(
			row({
				fetch_state: "unauthenticated",
				link_only: true,
				reason: "credential absent — sign in with the gh CLI, then refresh.",
			}),
		),
		"credential absent — sign in with the gh CLI, then refresh.",
	);
	assert.equal(
		rowNotice(
			row({
				fetch_state: "untracked",
				link_only: true,
				link_only_hint: "Link only — this host isn't tracked yet.",
			}),
		),
		"Link only — this host isn't tracked yet.",
	);
	assert.equal(
		rowNotice(
			row({
				fetch_state: "untracked",
				link_only: true,
				reason: "the host is not confirmed by this session",
			}),
		),
		"the host is not confirmed by this session",
	);
	assert.equal(
		rowNotice(
			row({
				fetch_state: "cooling",
				link_only: true,
				reason:
					"cooling — this host is rate-limited until 2026-10-09T14:00:00Z; nothing was fetched yet",
				link_only_hint: SIGN_IN_REMEDY,
			}),
		),
		"cooling — this host is rate-limited until 2026-10-09T14:00:00Z; nothing was fetched yet",
	);
	assert.equal(
		rowNotice(
			row({
				fetch_state: "cooling",
				link_only: true,
				link_only_hint: SIGN_IN_REMEDY,
			}),
		),
		"Cooling — this host is rate-limited; nothing was fetched yet.",
		"cooling never falls back to the sign-in hint",
	);
	assert.equal(
		rowNotice(
			row({
				fetch_state: "failed",
				reason: "refresh failed (server 503); keeping the last known data",
			}),
		),
		"refresh failed (server 503); keeping the last known data",
	);
	assert.equal(
		rowNotice(
			row({ fetch_state: "failed", refresh_error: "connection reset" }),
		),
		"Couldn't refresh: connection reset",
	);
	assert.equal(
		rowNotice(row({ fetch_state: "failed" })),
		"Couldn't fetch this pass — will retry.",
	);
	assert.equal(rowNotice(row({ fetch_state: "ready" })), null);
	assert.equal(
		rowNotice(row({ fetch_state: "ready", refresh_error: "x" })),
		"Couldn't refresh: x",
	);
	assert.equal(
		rowNotice(row({ fetch_state: "ready", reason: "note" })),
		"note",
	);
});

test("a pending row is announced as fetching, never with the sign-in sentence", () => {
	const label = rowAriaLabel(
		row({
			fetch_state: "pending",
			link_only: true,
			link_only_hint: SIGN_IN_REMEDY,
		}),
	);
	assert.ok(label.includes("fetching its current state"));
	assert.ok(
		!label.includes("sign in"),
		"the remedy must not be announced while pending",
	);
	assert.ok(label.endsWith("opens in your browser"));
	assert.ok(
		rowAriaLabel(
			row({
				fetch_state: "unauthenticated",
				link_only: true,
				link_only_hint: SIGN_IN_REMEDY,
			}),
		).includes("sign in"),
		"a resolved no-login row keeps the remedy in its name",
	);
});

test("every fixture row carries a fetch_state, in its own set's state", () => {
	const sets = [
		populatedRows(),
		linkOnlyList().rows,
		couldNotRefreshList().rows,
		pendingList().rows,
		staleList().rows,
		rateLimitedList().rows,
		viaRows(),
	];
	const rows = sets.flat();
	assert.ok(rows.length > 0);
	for (const entry of rows) {
		assert.ok(
			FETCH_STATES.includes(entry.fetch_state),
			`${entry.key} carries a known fetch_state (got ${entry.fetch_state})`,
		);
	}
	assert.deepEqual(
		pendingList().rows.map((entry) => entry.fetch_state),
		["pending", "cooling", "failed"],
		"the pending set is exactly the three un-resolved/un-usable states",
	);
	assert.equal(
		linkOnlyList().rows.find((entry) => entry.forge === "gitea").fetch_state,
		"untracked",
		"the detect-and-link row is untracked, not a no-login outcome",
	);
	assert.ok(
		couldNotRefreshList().rows.every((entry) => entry.fetch_state === "stale"),
	);
	assert.ok(populatedRows().every((entry) => entry.fetch_state === "ready"));
});
