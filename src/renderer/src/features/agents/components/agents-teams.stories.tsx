import "../../../styles/index.css";
// The live composer reads `window.electron` from a mount effect (the platform it
// renders the send chord for); the shim has to exist before it renders, which
// is why it is a side-effect import and not a wrapper.
import "../../chat/components/story-electron-shim";
import { AgentsPage } from "@features/agents/components/agents-page";
import { useConfigRunStore } from "@features/agents/config-run/config-run-store";
import type { ReusableTeam } from "@shared/api/local-operator/profile-hooks";
import { GlobalScrollbarStyles } from "@shared/components/common/global-scrollbar-styles";
import { cn } from "@shared/lib/utils";
import type { Meta, StoryObj } from "@storybook/react";
import {
	type FC,
	type ReactNode,
	useEffect,
	useLayoutEffect,
	useRef,
} from "react";
import type {
	DesktopRequest,
	DesktopResponse,
} from "../../../../../shared/desktop-contract";
import {
	CAPABILITIES,
	HoldShutterUntil,
	RouteTo,
	type WorldProfile,
	installBridge,
	makeProfile,
} from "./agent-class.stories";

/**
 * The Agents and Teams page as an operator with a real catalogue sees it:
 * seventeen agents, eleven teams, a long team brief, and a LIVE docked composer.
 *
 * WHY THIS FILE EXISTS. `agent-class.stories.tsx` photographs one control on a
 * three-agent, zero-team world with the composer switched off, which is the
 * wrong world to judge the page's layout in: the operator's report is about the
 * Teams tab at ~1024x725 with a long Collaboration brief and the composer
 * docked under the detail, and none of those exist there. This file is the
 * measuring rig for that report — the same real `AgentsPage`, the same stubbed
 * `window.api.desktop.request` bridge (imported from the class stories, not
 * forked), a catalogue big enough to overflow every scroller, and the
 * capabilities that turn the composer on.
 *
 * REAL HERE: `AgentsPage`, the roster, `TeamDetail`/`AgentDetail`, the docked
 * `ConfigComposer` and the desktop transport. STAND-IN: the backend. The
 * catalogue is read-only — nothing in these frames writes — so the world is
 * plain data rather than the class stories' mutable one.
 *
 * THE PRESS FOR EDIT BELONGS TO THE STORY, unlike the class stories' switch.
 * The class stories leave their press to `capture-evidence.mjs` because the
 * pressed control stays on screen and a script click would leave a focus ring
 * on it. Team `Edit` unmounts the moment it is pressed (the form's footer
 * replaces it), so there is no control left to carry a ring, and the story can
 * press it itself and hold the shutter until the form is up. That also keeps
 * the frame reachable from any rig, not only one that knows this selector.
 */

/* ------------------------------------------------------------- the world -- */

const agent = (
	name: string,
	description: string,
	over: Partial<WorldProfile> = {},
) => makeProfile({ name, description, ...over });

/**
 * Seventeen agents, mixed on every axis the roster draws: the three source
 * words (Built-in, Installed, Custom), the proactive badge, a role and a
 * specialist, and descriptions from one clause to two sentences so row heights
 * are not uniform by accident of the fixture.
 */
const AGENTS: WorldProfile[] = [
	agent(
		"aida",
		"Your chief of staff: orchestrates agents and teams on your behalf, keeps an eye on everything in flight, and reports back.",
		{ source: "builtin", agent_id: null, action_class: "proactive" },
	),
	agent("manager", "Plans the work, delegates it, and merges the results.", {
		source: "builtin",
		agent_id: null,
		delegate: true,
	}),
	agent(
		"reviewer",
		"Reviews a diff for correctness, contract drift and missing evidence.",
		{ source: "builtin", agent_id: null },
	),
	agent("coder", "Implements one bounded slice and reports what changed.", {
		source: "builtin",
		agent_id: null,
	}),
	agent("architect", "Weighs structural trade-offs before anyone codes.", {
		source: "builtin",
		agent_id: null,
		kind: "specialist",
	}),
	agent("designer", "Judges rendered UI against the design contract.", {
		source: "installed",
	}),
	agent("qa-tester", "Exercises a change end to end on a clean checkout.", {
		source: "installed",
	}),
	agent(
		"scout",
		"Reads a codebase or a topic and reports what is there, not what to do.",
		{ source: "installed" },
	),
	agent(
		"trend-scout",
		"Watches a handful of sources and writes a short brief on what moved.",
		{ source: "custom", agent_id: null, action_class: "proactive" },
	),
	agent(
		"post-analyst",
		"Reads how recent posts performed and says which angle earned the attention.",
		{ source: "custom", agent_id: null },
	),
	agent(
		"content-writer",
		"Drafts a post from a brief, in the voice the brand guide describes, and flags every claim it could not source.",
		{ source: "custom", agent_id: null },
	),
	agent(
		"content-designer",
		"Turns a draft into a layout and the image requests that go with it.",
		{ source: "custom", agent_id: null },
	),
	agent("copy-reviewer", "Edits copy for clarity, tone and house style.", {
		source: "custom",
		agent_id: null,
	}),
	agent(
		"data-analyst",
		"Profiles a dataset, finds what is wrong with it, and writes the query that shows it.",
		{ source: "installed" },
	),
	agent(
		"researcher",
		"Collects primary sources on a person or company and cites each one.",
		{ source: "installed" },
	),
	agent(
		"support-triage",
		"Sorts an inbound ticket and drafts the first reply.",
		{
			source: "installed",
			action_class: "proactive",
		},
	),
	agent("release-notes", "", { source: "custom", agent_id: null }),
];

const member = (role: string) => ({ role, count: 1, kind: "agent" as const });

const team = (
	name: string,
	description: string,
	manager: string,
	members: string[],
	over: Partial<ReusableTeam> = {},
): ReusableTeam => ({
	id: `team-${name}`,
	name,
	description,
	manager,
	members: members.map(member),
	instructions: "",
	...over,
});

/**
 * The Content team's brief, as an operator writes one: several paragraphs, a
 * numbered hand-off, and a closing rule — long enough that the read view's
 * `max-h-64` bound is exceeded at every width these frames use, so the nested
 * scroller is on screen rather than assumed.
 */
const CONTENT_INSTRUCTIONS = `Content is a small editorial line. The manager owns the calendar and the final call; the five members each own one stage and nothing outside it. Work moves left to right through the stages below, and a stage never reaches back to redo the one before it: if its input is not good enough, it says so and sends it back with a reason.

1. trend-scout runs first and runs on its own schedule. It reads the sources listed in the brief, ranks what moved by how far it moved and how close it is to what the audience already cares about, and hands over at most five topics. It does not propose angles and it does not write copy.
2. post-analyst reads how the last thirty days of posts performed and answers one question per topic: which angle earned attention before, and which did not. It reports numbers with their denominators, and says "not enough data" rather than rounding a guess up.
3. content-writer takes one topic and the analyst's note and writes the draft. Every factual claim carries a source in a trailing list; a claim the writer could not source is marked, not softened. The draft stays inside the length the brief gives.
4. content-designer receives the draft and returns a layout and the list of image requests. It does not change the words; if a line cannot be laid out, it names the line and says why.
5. copy-reviewer reads last. It edits for clarity, tone and house style, and returns a diff rather than a rewrite so the writer can see what moved.

The manager decides what ships. Before it does, it checks three things: that every topic traces back to the scout's list, that the analyst's note is cited in the draft's framing, and that the reviewer's diff was applied. A draft that fails any of the three goes back to the stage that owns the miss, with the missing item named.

Handling disagreement: when the analyst's note and the writer's instinct disagree, the draft follows the note and the writer records the disagreement in a line at the end for the manager to read. When two members disagree on a fact, neither edits the other's section; both attach their source and the manager picks.

Tone of every hand-off: short, specific, no praise and no apology. Say what was done, what was not, and what the next stage needs. If a stage finishes with nothing to hand over, it says that in one sentence instead of producing filler.

Never publish. This team prepares drafts and layouts and stops. Publishing, scheduling and anything that touches an account the team does not own stays with the operator.`;

const TEAMS: ReusableTeam[] = [
	team(
		"content",
		"Turns what is moving in the market into reviewed posts, from the first signal to the finished layout.",
		"manager",
		[
			"trend-scout",
			"post-analyst",
			"content-writer",
			"content-designer",
			"copy-reviewer",
		],
		{ label: "Content", instructions: CONTENT_INSTRUCTIONS },
	),
	team(
		"data-investigations",
		"Looks into a dataset or an entity until the question has a sourced answer.",
		"manager",
		["researcher", "data-analyst", "scout", "reviewer"],
		{ label: "Data Investigations" },
	),
	team(
		"data-quality",
		"Finds and fixes what is wrong with a dataset before anyone builds on it.",
		"manager",
		["data-analyst", "qa-tester", "reviewer"],
		{ label: "Data Quality" },
	),
	team(
		"helpdesk",
		"Answers inbound questions and escalates the ones that need a person.",
		"support-triage",
		["support-triage", "scout", "reviewer"],
	),
	team(
		"hyperplane-development",
		"Builds and ships changes to the Hyperplane codebase.",
		"manager",
		["architect", "coder", "reviewer", "qa-tester", "designer"],
		{ label: "Hyperplane Development" },
	),
	team(
		"local-operator-development",
		"Builds and ships changes to the Local Operator harness and its desktop app.",
		"manager",
		[
			"architect",
			"coder",
			"reviewer",
			"qa-tester",
			"designer",
			"scout",
			"release-notes",
		],
		{ label: "Local Operator Development" },
	),
	team(
		"minerva-development",
		"Builds and ships changes to the Minerva services and dashboards.",
		"manager",
		[
			"architect",
			"coder",
			"reviewer",
			"qa-tester",
			"designer",
			"scout",
			"data-analyst",
			"release-notes",
		],
		{ label: "Minerva Development" },
	),
	team(
		"pergamon-research",
		"Researches people and companies for the Pergamon watchlists and cites every source.",
		"manager",
		["researcher", "scout", "data-analyst", "reviewer"],
		{ label: "Pergamon Research" },
	),
	team("radient-net", "", "manager", ["coder", "reviewer", "qa-tester"], {
		label: "Radient Net",
	}),
	team(
		"radient-development",
		"Builds and ships changes to the Radient apps.",
		"manager",
		["architect", "coder", "reviewer", "qa-tester", "designer"],
		{ label: "Radient Development" },
	),
	team(
		"support-desk",
		"Triages the support queue and drafts replies in the house voice.",
		"support-triage",
		["support-triage", "scout", "copy-reviewer", "reviewer"],
		{ label: "Support Desk" },
	),
];

/**
 * The capability answer with the composer's two gates on.
 *
 * `agents_config` and `session_interrupt` are what `configRunEnabled` reads
 * beyond the two catalogue keys; the class stories leave them off (their subject
 * is the switch), so their composer prints the "needs a newer backend" sentence.
 * The operator's screen has the live composer, and the box under review is that
 * one.
 */
const LIVE_CAPABILITIES = {
	...CAPABILITIES,
	features: {
		...CAPABILITIES.features,
		agents_config: 1,
		session_interrupt: 1,
	},
};

/* ------------------------------------------------- waiting proposals -- */

/** A proposal summary as `profileProposals.list` sends it. */
type WaitingProposal = {
	id: string;
	kind: "agent" | "team" | "skill";
	name: string;
	label?: string | null;
	operation: string;
	fields: string[];
	state: "pending" | "stale";
	stale: boolean;
	origin: { trust: "agent" | "owner" | "untrusted"; session_id?: string };
	created_at: number;
};

const waiting = (
	over: Partial<WaitingProposal> &
		Pick<WaitingProposal, "id" | "kind" | "name">,
): WaitingProposal => ({
	operation: "update",
	fields: ["instructions"],
	state: "pending",
	stale: false,
	origin: { trust: "agent", session_id: "synthetic-conversation" },
	created_at: 1794232800,
	...over,
});

/**
 * Answer the proposal reads and decisions over the bridge `installBridge` just put in place,
 * delegating every other op to it. The detail read builds a one-paragraph diff
 * per field, enough for the review panel a Review press opens to draw its card.
 */
const answerProposals = (
	proposals: readonly WaitingProposal[],
	staleOnAccept?: string,
) => {
	const page = window as unknown as {
		api: {
			desktop: { request: (r: DesktopRequest) => Promise<DesktopResponse> };
		};
	};
	const inner = page.api.desktop.request;
	const ok = (result: unknown): DesktopResponse => ({
		status: 200,
		body: { result },
	});
	// Per-mount state: the live mutation and invalidation hooks run unchanged,
	// but no click can affect another story or a real definition.
	const records = proposals.map((p) => ({
		...p,
		state: p.state as WaitingProposal["state"] | "accepted" | "rejected",
		changes: p.fields.map((field) => ({
			field,
			label: field,
			before_text: "Be direct and cite sources.",
			after_text: "Be concise and cite primary sources.",
			format: "text",
		})),
	}));
	page.api.desktop.request = async (request) => {
		if (request.op === "profileProposals.list")
			return ok({
				proposals: records.filter(
					(p) => p.state === "pending" || p.state === "stale",
				),
				counts: {},
			});
		if (
			request.op === "profileProposals.get" ||
			request.op === "profileProposals.accept" ||
			request.op === "profileProposals.reject"
		) {
			const hit = records.find((p) => p.id === request.proposalId);
			if (!hit) return { status: 404, body: {} };
			if (request.op === "profileProposals.get") return ok(hit);
			if (
				request.op === "profileProposals.accept" &&
				(hit.stale || hit.id === staleOnAccept)
			) {
				hit.stale = true;
				hit.state = "stale";
				return {
					status: 409,
					body: {
						detail: {
							code: "profile_proposal_stale",
							message: "The base changed.",
						},
					},
				};
			}
			hit.state =
				request.op === "profileProposals.accept" ? "accepted" : "rejected";
			return ok({ proposal: hit });
		}
		return inner(request);
	};
};

/**
 * Answer `skills.list` from a list of names, over whatever bridge is in place
 * (the proposal answerer included), delegating every other op to it.
 */
const answerSkills = (names: readonly string[]) => {
	const page = window as unknown as {
		api: {
			desktop: { request: (r: DesktopRequest) => Promise<DesktopResponse> };
		};
	};
	const inner = page.api.desktop.request;
	page.api.desktop.request = async (request) => {
		if (request.op !== "skills.list") return inner(request);
		const named = (request as { name?: string }).name;
		if (named && !names.includes(named))
			return {
				status: 404,
				body: { detail: { code: "not_found", message: `No skill ${named}.` } },
			};
		return {
			status: 200,
			body: {
				result: {
					data: {
						skills: names.map((name) => ({
							name,
							description: `What ${name} does.`,
							source: "installed",
							editable: true,
							installed: true,
						})),
					},
				},
			},
		};
	};
};

/** A skill CREATE proposal: no library card exists for its name yet. */
const SKILL_CREATE_PROPOSAL = [
	waiting({
		id: "pp_skill_new",
		kind: "skill",
		name: "press-digest",
		operation: "create",
		fields: ["description", "body"],
	}),
];

/** The operator's case: one TEAM proposal, read from the Agents tab. */
const ONE_TEAM_PROPOSAL = [
	waiting({
		id: "pp_team_content",
		kind: "team",
		name: "content",
		label: "Content",
	}),
];

/** Every kind, a stale one, a create, and more than the three rows shown collapsed. */
const MIXED_PROPOSALS = [
	waiting({
		id: "pp_agent_scout",
		kind: "agent",
		name: "trend-scout",
		fields: ["instructions", "tools"],
		created_at: 1794232900,
	}),
	waiting({
		id: "pp_team_content",
		kind: "team",
		name: "content",
		label: "Content",
		state: "stale",
		stale: true,
		fields: ["members"],
		created_at: 1794232850,
	}),
	waiting({
		id: "pp_agent_new",
		kind: "agent",
		name: "press-officer",
		operation: "create",
		fields: ["description", "instructions"],
		created_at: 1794232800,
	}),
	waiting({
		id: "pp_skill_research",
		kind: "skill",
		name: "research-brief",
		fields: ["body"],
		created_at: 1794232700,
	}),
	waiting({
		id: "pp_team_helpdesk",
		kind: "team",
		name: "helpdesk",
		fields: ["instructions"],
		created_at: 1794232600,
	}),
];

/* --------------------------------------------------------------- the rig -- */

/**
 * The page's own shell and world.
 *
 * A `h-screen` flex COLUMN, which is what the app's own outlet is
 * (`<main className="flex grow flex-col overflow-hidden">` in `app.tsx`): the
 * page's root has `h-full` and no width, so it is the column's STRETCH that gives
 * it the window's width. The class stories' `Scene` is a row, which shrink-wraps
 * the root to its content - harmless for a populated pane, but the empty hero's
 * content is narrow, so under a row it collapsed to 48px (measured) and the frame
 * was a picture of the rig rather than the page. Over the catalogue above. Built once per mount for the same reason theirs is: a
 * capture sweep re-renders the story once per theme.
 */
const Scene: FC<{
	at: string;
	children?: ReactNode;
	/** Teams appended to the shared catalogue for ONE story, so the other frames'
	 *  rosters stay exactly what the before frames photographed. */
	extraTeams?: ReusableTeam[];
	/** The capabilities the stub backend advertises; live (composer on) by default. */
	capabilities?: typeof LIVE_CAPABILITIES;
	/** Refuse `teams.effective` with this status, for the frame with no reading. */
	effectiveFails?: number;
	/**
	 * Patch a catalogue row for this story alone.
	 *
	 * The frame that shows the pin's reach needs an agent that HAS an effort pin, and
	 * the shared fixture deliberately has none: giving one to the module's rows would
	 * change every other frame this world draws, so the patch is per story.
	 */
	agentOverrides?: Record<string, Partial<WorldProfile>>;
	/**
	 * Profile proposals waiting for the operator. Present (even empty), the
	 * backend advertises `profile_proposals` and answers the proposal reads from
	 * this list; omitted, the capability is off, as in every other frame here.
	 */
	proposals?: readonly WaitingProposal[];
	/** Simulate a base changing between list and accept. */
	staleOnAccept?: string;
	/**
	 * Skill names the library lists. Present, the backend advertises
	 * `skill_library` and answers `skills.list` from it (a named read for a
	 * name it lacks is core's 404); omitted, there is no Skills tab.
	 */
	skills?: readonly string[];
	/**
	 * The frame's height in px instead of the whole viewport: the 600 px
	 * window minimum (`WINDOW_MIN_HEIGHT`, `src/main/window-mode.ts`) is a
	 * height a default Storybook canvas never has (PR #2026 round 1, D1).
	 */
	frameHeight?: number;
}> = ({
	at,
	children,
	extraTeams = [],
	capabilities = LIVE_CAPABILITIES,
	effectiveFails,
	agentOverrides,
	proposals,
	staleOnAccept,
	skills,
	frameHeight,
}) => {
	const rows = useRef<WorldProfile[] | null>(null);
	rows.current ??= AGENTS.map((row) => ({
		...row,
		...(agentOverrides?.[row.name] ?? {}),
	}));
	// A LAYOUT effect so the bridge exists before any query effect reads it.
	useLayoutEffect(() => {
		installBridge(rows.current as WorldProfile[], {
			teams: [...TEAMS, ...extraTeams],
			capabilities: {
				...capabilities,
				features: {
					...capabilities.features,
					...(proposals ? { profile_proposals: 1 } : {}),
					...(skills ? { skill_library: 1 } : {}),
				},
			},
			effectiveFails,
		});
		if (proposals) answerProposals(proposals, staleOnAccept);
		if (skills) answerSkills(skills);
	}, [
		extraTeams,
		capabilities,
		effectiveFails,
		proposals,
		staleOnAccept,
		skills,
	]);
	return (
		<div
			className={cn(
				"flex flex-col overflow-hidden bg-canvas",
				frameHeight === undefined && "h-screen",
			)}
			style={frameHeight === undefined ? undefined : { height: frameHeight }}
		>
			{/*
			 * THE APP'S REAL 8 PX SCROLLBAR SHEET (`main.tsx` mounts it for every
			 * window). The pane's 24 px edge is `px-4` plus a stable 8 px gutter on each
			 * side, and a headless host reports overlay scrollbars of width 0, so
			 * without this sheet the arithmetic reads 16 and the frame is a picture of
			 * the rig, not the page. The capture rig also drops `--hide-scrollbars` for
			 * the same reason.
			 */}
			<GlobalScrollbarStyles />
			<RouteTo path={at}>
				<AgentsPage />
			</RouteTo>
			{children}
		</div>
	);
};

/**
 * Press the team's `Edit` button once it exists, then hold the shutter until the
 * form (its pinned footer) is on screen.
 *
 * Found by its words because the button has no test id and this file does not
 * change product code; the observer re-runs the lookup on every mutation since
 * the detail arrives after two reads.
 */
const PressEdit: FC = () => {
	useEffect(() => {
		document.documentElement.dataset.capturePending = "1";
		let pressed = false;
		const settle = () => {
			if (!pressed) {
				const edit = Array.from(
					document.querySelectorAll<HTMLButtonElement>(
						"[data-agents-pane] header button",
					),
				).find((button) => button.textContent?.trim() === "Edit");
				if (edit) {
					pressed = true;
					edit.click();
				}
			}
			if (document.querySelector('[data-testid="edit-footer"]'))
				document.documentElement.removeAttribute("data-capture-pending");
		};
		const observer = new MutationObserver(settle);
		observer.observe(document.body, { childList: true, subtree: true });
		settle();
		return () => {
			observer.disconnect();
			document.documentElement.removeAttribute("data-capture-pending");
		};
	}, []);
	return null;
};

const meta: Meta = {
	title: "Agents/Teams page",
	parameters: { layout: "fullscreen" },
};
export default meta;

type Story = StoryObj;

/**
 * The shutter waits for the thing each frame is ABOUT, so a frame is never the
 * skeleton or a half-read roster.
 */
const paneSays = (text: string) => () =>
	Boolean(
		document.querySelector("[data-agents-pane]")?.textContent?.includes(text),
	);
const rowExists = (name: string) => () =>
	Boolean(document.querySelector(`[data-testid="roster-row-${name}"]`));

/** TEAM SELECTED: Content, five members, the long brief. The operator's screen. */
export const TeamSelected: Story = {
	render: () => (
		<Scene at="/agents?kind=team&name=content">
			<HoldShutterUntil done={paneSays("Collaboration instructions")} />
		</Scene>
	),
};

/** TEAMS TAB, nothing selected: the hero that leads with the composer. */
export const TeamsEmptyHero: Story = {
	render: () => (
		<Scene at="/agents?kind=team">
			<HoldShutterUntil done={rowExists("content")} />
		</Scene>
	),
};

/** AGENT SELECTED: a custom, proactive agent. */
export const AgentSelected: Story = {
	render: () => (
		<Scene at="/agents?kind=agent&name=trend-scout">
			<HoldShutterUntil done={paneSays("Watches a handful of sources")} />
		</Scene>
	),
};

/**
 * THE PIN'S OWN FRAME: the same agent pane, on a world where the agent CARRIES an
 * effort pin. The note beside the pin is the reach of a tier that is machine-wide,
 * and a reach has to have a source: with no pin the pane says nothing there at all
 * (design round 1, D9), which is the pair `agent-pin-reach` in the base tree shows.
 */
export const AgentPinReachPinned: Story = {
	render: () => (
		<Scene
			at="/agents?kind=agent&name=trend-scout"
			agentOverrides={{ "trend-scout": { effort: "high" } }}
		>
			<HoldShutterUntil done={paneSays("Effort tier")} />
		</Scene>
	),
};

/** AGENTS TAB, nothing selected. */
export const AgentsEmptyHero: Story = {
	render: () => (
		<Scene at="/agents?kind=agent">
			<HoldShutterUntil done={rowExists("aida")} />
		</Scene>
	),
};

/** TEAM EDITING: Content, after `Edit` — the form and its pinned footer. */
export const TeamEditing: Story = {
	render: () => (
		<Scene at="/agents?kind=team&name=content">
			<PressEdit />
		</Scene>
	),
};

/** TEAM CREATE: the blank form behind "Add team manually". */
export const TeamCreate: Story = {
	render: () => (
		<Scene at="/agents?create=team">
			<HoldShutterUntil
				done={() =>
					Boolean(document.querySelector('[data-testid="team-name-input"]'))
				}
			/>
		</Scene>
	),
};

/* ------------------------------------------------------ composer states -- */

/**
 * Put the page's module-scope configuration run in a named state BEFORE the page
 * renders, through the store's own actions (the same ones the hook calls), so the
 * docked composer shows the state a live run would put it in.
 *
 * WHY THE STORE AND NOT A LIVE RUN. A real run needs a backend session, a stream
 * and a settle probe; the frames are about the composer's CHROME in each state,
 * and the store is the one thing that chrome reads. The run has no session in
 * the stub bridge, so `Watch` (which needs the run's transcript) is not reachable
 * from here - that disclosure is exercised by the node:test files, not by a frame.
 *
 * A LAYOUT effect, so the state exists on the first paint and the shutter never
 * photographs an idle row that then changes.
 */
const LONG_ANSWER = Array.from(
	{ length: 28 },
	(_, line) =>
		`${line + 1}. Content now hands every draft to copy-reviewer before content-designer sees it, and the manager keeps the calendar.`,
).join("\n");

/** A provider-style failure: real ones run to a few hundred characters. */
const LONG_ERROR =
	"The model provider rejected the request: the account has exceeded its rate limit for this model, and the retry-after header asked for 3600 seconds. The request was never delivered to the run, so nothing was started. Check the provider's status page, wait for the limit to reset, or choose a different default model in Settings and send the request again.";

const SeedRun: FC<{
	state:
		| "running"
		| "settled"
		| "settled-long"
		| "error"
		| "error-long"
		| "stop-refused";
}> = ({ state }) => {
	useLayoutEffect(() => {
		const store = useConfigRunStore.getState();
		store.adopt("story-run", "Add the coder twice to content", null);
		// Backdated so the elapsed clock reads like a run that has been going
		// a while, and the row carries its elapsed slot in every state.
		useConfigRunStore.setState({ startedAt: Date.now() - 42_000 });
		store.noteTouched({ kind: "team", name: "content" });
		if (state === "settled" || state === "settled-long")
			store.settle(
				[
					{
						target: { kind: "team", name: "content" },
						created: false,
						changes: [
							{
								label: {
									key: "ui.agents.config.summary.change.members",
									params: { before: 1, after: 1 },
								},
								before: "agent:coderx1",
								after: "agent:coderx2",
							},
						],
					},
				],
				"done",
				state === "settled-long"
					? LONG_ANSWER
					: "Added a second coder to content.",
			);
		if (state === "error" || state === "error-long")
			useConfigRunStore
				.getState()
				.failUnsent(
					state === "error-long"
						? LONG_ERROR
						: "The request could not be sent. Check the connection.",
				);
		if (state === "stop-refused")
			useConfigRunStore
				.getState()
				.stopFailed("The backend did not acknowledge the interrupt.");
		return () => useConfigRunStore.getState().dismiss();
	}, [state]);
	return null;
};

/** "Ask for a change" pressed: the box is now about this row. */
const SeedAbout: FC = () => {
	useLayoutEffect(() => {
		useConfigRunStore.getState().setAbout({ kind: "team", name: "content" });
		return () => useConfigRunStore.getState().setAbout(null);
	}, []);
	return null;
};

/**
 * Press Edit, then type into the description so the form is DIRTY, which is what
 * makes the page hold the composer ("Finish or cancel your edit first.").
 */
const PressEditAndType: FC = () => {
	useEffect(() => {
		document.documentElement.dataset.capturePending = "1";
		let pressed = false;
		let typed = false;
		const settle = () => {
			if (!pressed) {
				const edit = Array.from(
					document.querySelectorAll<HTMLButtonElement>(
						"[data-agents-pane] header button",
					),
				).find((button) => button.textContent?.trim() === "Edit");
				if (edit) {
					pressed = true;
					edit.click();
				}
			}
			const field =
				document.querySelector<HTMLInputElement>("#team-description");
			if (field && !typed) {
				typed = true;
				// The native setter, because React tracks the value property and a plain
				// assignment would not raise its onChange.
				Object.getOwnPropertyDescriptor(
					HTMLInputElement.prototype,
					"value",
				)?.set?.call(
					field,
					"Turns what is moving into reviewed posts, edited.",
				);
				field.dispatchEvent(new Event("input", { bubbles: true }));
			}
			if (
				typed &&
				document
					.querySelector('[data-testid="config-composer"] textarea')
					?.getAttribute("placeholder")
					?.includes("Finish or cancel")
			)
				document.documentElement.removeAttribute("data-capture-pending");
		};
		const observer = new MutationObserver(settle);
		// `attributes` too: the blocked placeholder arrives as an ATTRIBUTE change on a
		// node that already exists, which a childList-only observer never sees.
		observer.observe(document.body, {
			childList: true,
			subtree: true,
			attributes: true,
			attributeFilter: ["placeholder"],
		});
		settle();
		return () => {
			observer.disconnect();
			document.documentElement.removeAttribute("data-capture-pending");
		};
	}, []);
	return null;
};

const stripSays = (text: string) => () =>
	Boolean(
		document
			.querySelector('[data-testid="config-run-strip"]')
			?.textContent?.includes(text),
	);

/** ABOUT SET: "Ask for a change" has named the open team. */
export const TeamAboutSet: Story = {
	render: () => (
		<Scene at="/agents?kind=team&name=content">
			<SeedAbout />
			<HoldShutterUntil
				done={() =>
					paneSays("Collaboration instructions")() &&
					Boolean(
						document.querySelector('[data-testid="config-composer-about"]'),
					)
				}
			/>
		</Scene>
	),
};

/** BLOCKED: a dirty edit holds the composer. */
export const TeamBlockedByEdit: Story = {
	render: () => (
		<Scene at="/agents?kind=team&name=content">
			<PressEditAndType />
		</Scene>
	),
};

/** RUNNING: a live run - state dot, title, elapsed, count, Stop. */
export const TeamRunning: Story = {
	render: () => (
		<Scene at="/agents?kind=team&name=content">
			<SeedRun state="running" />
			<HoldShutterUntil
				done={() =>
					paneSays("Collaboration instructions")() && stripSays("42s")()
				}
			/>
		</Scene>
	),
};

/** SETTLED: the run finished and named what it changed. */
export const TeamSettled: Story = {
	render: () => (
		<Scene at="/agents?kind=team&name=content">
			<SeedRun state="settled" />
			<HoldShutterUntil
				done={() =>
					paneSays("Collaboration instructions")() && stripSays("Finished")()
				}
			/>
		</Scene>
	),
};

/** ERROR: the request never reached the run; Retry is offered. */
export const TeamErrorRetry: Story = {
	render: () => (
		<Scene at="/agents?kind=team&name=content">
			<SeedRun state="error" />
			<HoldShutterUntil
				done={() =>
					paneSays("Collaboration instructions")() &&
					Boolean(document.querySelector('[data-testid="config-retry"]'))
				}
			/>
		</Scene>
	),
};

/**
 * SETTLED, LONG ANSWER: a closing message of 28 lines. Unbounded it took the
 * dock to 1,012 px and the box off screen (agent review round 1 #1); bounded it
 * scrolls inside the dock.
 */
export const TeamSettledLong: Story = {
	render: () => (
		<Scene at="/agents?kind=team&name=content">
			<SeedRun state="settled-long" />
			<HoldShutterUntil
				done={() =>
					paneSays("Collaboration instructions")() && stripSays("Finished")()
				}
			/>
		</Scene>
	),
};

/** ERROR, LONG TEXT: a ~330-character provider message, full and scrollable. */
export const TeamErrorLong: Story = {
	render: () => (
		<Scene at="/agents?kind=team&name=content">
			<SeedRun state="error-long" />
			<HoldShutterUntil
				done={() =>
					paneSays("Collaboration instructions")() &&
					Boolean(document.querySelector('[data-testid="config-retry"]'))
				}
			/>
		</Scene>
	),
};

/** STOP REFUSED: the run is still live and says the stop did not take. */
export const TeamStopRefused: Story = {
	render: () => (
		<Scene at="/agents?kind=team&name=content">
			<SeedRun state="stop-refused" />
			<HoldShutterUntil
				done={() =>
					paneSays("Collaboration instructions")() &&
					Boolean(document.querySelector('[data-testid="config-stop-refused"]'))
				}
			/>
		</Scene>
	),
};

/**
 * A team that exercises what the others do not: a member counted twice (the
 * roster and the detail must print the same number, 4 not 3), a member and a
 * manager that resolve to nothing on this machine (the two "Not found" marks), and
 * a name long enough to need truncating beside the header actions.
 */
const AWKWARD_TEAM = team(
	"release-crew-for-the-quarterly-platform-migration-programme-office",
	"Ships the quarterly migration.",
	"former-manager",
	["coder", "reviewer", "no-such-agent"],
	{ instructions: "Ship it carefully." },
);
AWKWARD_TEAM.members = [
	{ role: "coder", count: 2, kind: "agent" },
	{ role: "reviewer", count: 1, kind: "agent" },
	{ role: "no-such-agent", count: 1, kind: "agent" },
];
const AWKWARD_EXTRA = [AWKWARD_TEAM];

/** COUNT AGREEMENT, NOT FOUND, LONG NAME: see `AWKWARD_TEAM`. */
export const TeamAwkward: Story = {
	render: () => (
		<Scene
			at={`/agents?kind=team&name=${AWKWARD_TEAM.name}`}
			extraTeams={AWKWARD_EXTRA}
		>
			<HoldShutterUntil done={paneSays("Ship it carefully")} />
		</Scene>
	),
};

/**
 * A team with a member row that omits its count (the wire's own default is one),
 * so the table must print "x1" where it printed "xundefined", and the header must
 * agree: 3 members. The About name is long enough to ellipsize at `max-w-56`.
 */
const NO_COUNT_TEAM = team(
	"on-call-rotation-with-an-unreasonably-long-and-descriptive-name",
	"",
	"manager",
	["coder", "reviewer"],
	{ instructions: "Page the right person." },
);
NO_COUNT_TEAM.members = [
	{
		role: "coder",
		kind: "agent",
	} as unknown as ReusableTeam["members"][number],
	{ role: "reviewer", count: 2, kind: "agent" },
];
const NO_COUNT_EXTRA = [NO_COUNT_TEAM];

const SeedLongAbout: FC = () => {
	useLayoutEffect(() => {
		useConfigRunStore
			.getState()
			.setAbout({ kind: "team", name: NO_COUNT_TEAM.name });
		return () => useConfigRunStore.getState().setAbout(null);
	}, []);
	return null;
};

/** MEMBER WITHOUT A COUNT, LONG ABOUT NAME, A TEAM WITH NO DESCRIPTION. */
export const TeamNoCountLongAbout: Story = {
	render: () => (
		<Scene
			at={`/agents?kind=team&name=${NO_COUNT_TEAM.name}`}
			extraTeams={NO_COUNT_EXTRA}
		>
			<SeedLongAbout />
			<HoldShutterUntil
				done={() =>
					paneSays("Page the right person")() &&
					Boolean(
						document.querySelector('[data-testid="config-composer-about"]'),
					)
				}
			/>
		</Scene>
	),
};

/**
 * Press Edit, then move focus to "Add member" the way Tab does, so the frame
 * shows the control the sticky footer used to cover (UX review round 1 U1). The
 * focus call scrolls through the scroller's `scroll-padding-bottom`, which is
 * exactly what is under test.
 */
const PressEditAndFocusAdd: FC = () => {
	useEffect(() => {
		document.documentElement.dataset.capturePending = "1";
		let pressed = false;
		let focused = false;
		const settle = () => {
			if (!pressed) {
				const edit = Array.from(
					document.querySelectorAll<HTMLButtonElement>(
						"[data-agents-pane] header button",
					),
				).find((button) => button.textContent?.trim() === "Edit");
				if (edit) {
					pressed = true;
					edit.click();
				}
			}
			if (!focused) {
				const add = Array.from(
					document.querySelectorAll<HTMLButtonElement>(
						"[data-agents-pane] form button",
					),
				).find((button) => button.textContent?.trim() === "Add member");
				if (add && document.querySelector('[data-testid="edit-footer"]')) {
					focused = true;
					add.focus();
					document.documentElement.removeAttribute("data-capture-pending");
				}
			}
		};
		const observer = new MutationObserver(settle);
		observer.observe(document.body, { childList: true, subtree: true });
		settle();
		return () => {
			observer.disconnect();
			document.documentElement.removeAttribute("data-capture-pending");
		};
	}, []);
	return null;
};

/** TEAM EDITING, "Add member" reached by keyboard: it clears the sticky footer. */
export const TeamEditingAddMember: Story = {
	render: () => (
		<Scene at="/agents?kind=team&name=content">
			<PressEditAndFocusAdd />
		</Scene>
	),
};

/**
 * Open the agent's "More actions" menu the way a pointer does. Radix opens a
 * dropdown on `pointerdown` (primary button, no ctrl), so that is the event sent;
 * `click` alone would leave it closed.
 */
const OpenMoreActions: FC = () => {
	useEffect(() => {
		document.documentElement.dataset.capturePending = "1";
		let opened = false;
		const settle = () => {
			if (!opened) {
				const trigger = document.querySelector<HTMLButtonElement>(
					'[data-agents-pane] button[aria-label="More actions"]',
				);
				if (trigger) {
					opened = true;
					trigger.dispatchEvent(
						new PointerEvent("pointerdown", {
							bubbles: true,
							button: 0,
							ctrlKey: false,
							pointerType: "mouse",
						}),
					);
				}
			}
			if (document.querySelector('[role="menu"]'))
				document.documentElement.removeAttribute("data-capture-pending");
		};
		const observer = new MutationObserver(settle);
		observer.observe(document.body, { childList: true, subtree: true });
		settle();
		return () => {
			observer.disconnect();
			document.documentElement.removeAttribute("data-capture-pending");
		};
	}, []);
	return null;
};

/**
 * AGENT, "..." MENU OPEN. The Watch list is NOT framed: it renders the run's own
 * tool rows, which come from the session transcript stream, and the stub bridge
 * has no session to stream one from (the node:test files cover that path).
 */
export const AgentMoreActionsOpen: Story = {
	render: () => (
		<Scene at="/agents?kind=agent&name=trend-scout">
			<OpenMoreActions />
		</Scene>
	),
};

/**
 * COMPOSER UNAVAILABLE: a backend without `agents_config`. The only explanation
 * of why the box is dead is a 119-character sentence whose second half is the
 * actionable one (QA review round 1 Q2); it must wrap in full below the row.
 */
export const TeamComposerUnavailable: Story = {
	render: () => (
		<Scene
			at="/agents?kind=team&name=content"
			capabilities={CAPABILITIES as typeof LIVE_CAPABILITIES}
		>
			<HoldShutterUntil done={paneSays("Collaboration instructions")} />
		</Scene>
	),
};

/**
 * A roster that CARRIES per-member model overrides, which none of the shared
 * catalogue's teams do: the shared teams are the world every other frame (and the
 * before frames on the base tree) was photographed in, so the overrides live on a
 * team of their own rather than moving those rosters.
 *
 * `med` IS THE UNCONFIGURED ONE, deliberately. The rig's tier map
 * (`STORY_TIER_MAP` in `agent-class.stories.tsx`) configures `lo` and `hi` only,
 * which is how the editor's unavailable state - the warning the operator must see
 * before a launch fails - gets on screen at all. The other three members cover the
 * three layers in one frame: a tier with an explicit effort, a tier asking for the
 * model's own effort (`auto`), and a slot with no override, which falls through to
 * the session.
 */
const OVERRIDES_TEAM = team(
	"model-overrides",
	"One member on the tier map's strongest model, one asking for the model's own effort, and one on a tier this machine has not configured.",
	"manager",
	[],
	{ label: "Model overrides", instructions: "Work through the list." },
);
OVERRIDES_TEAM.members = [
	{ role: "manager", count: 1, kind: "agent" },
	{ role: "coder", count: 1, kind: "agent", tier: "hi", effort: "xhigh" },
	/*
	 * THE UNCONFIGURED TIER IS THIRD OF FOUR, on purpose (design round 1, D6): the
	 * first frame set put it last, which hid the one thing the reason row can get
	 * wrong - whose member it belongs to.
	 *
	 * AND IT IS THE LONGEST REAL ROLE ON THE MACHINE (design round 2, D13): the
	 * Member column is fixed at 96 px, so `content-designer` is the name that clips
	 * at 480 and proves the tooltip is doing something on a name the fixture really
	 * has (it is a member of the Content team in the same world).
	 */
	{ role: "content-designer", count: 1, kind: "agent", tier: "med" },
	{ role: "reviewer", count: 1, kind: "agent", tier: "hi", effort: "auto" },
];
const OVERRIDES_EXTRA = [OVERRIDES_TEAM];

/**
 * THE EFFECTIVE READING: each member's resolved model and reasoning effort, with
 * the layer that set each one, and the one member whose tier this machine has not
 * configured. The design note calls this the single most important surface of the
 * member-override layers (design §4).
 */
export const TeamMemberOverrides: Story = {
	render: () => (
		<Scene
			at={`/agents?kind=team&name=${OVERRIDES_TEAM.name}`}
			extraTeams={OVERRIDES_EXTRA}
		>
			<HoldShutterUntil done={paneSays("Model and effort")} />
		</Scene>
	),
};

/**
 * NO READING AT ALL: the probe failed with a status that is not the route's absence,
 * so the pane says so instead of drawing an empty table (design round 1, D10 - the
 * copy had no frame, and a sentence nobody has seen is a sentence nobody has read).
 */
export const TeamEffectiveReadFailed: Story = {
	render: () => (
		<Scene
			at={`/agents?kind=team&name=${OVERRIDES_TEAM.name}`}
			extraTeams={OVERRIDES_EXTRA}
			effectiveFails={500}
		>
			<HoldShutterUntil
				done={paneSays("The effective models could not be read")}
			/>
		</Scene>
	),
};

/** THE SAME TEAM, Edit pressed: the two override selects on every member row. */
export const TeamMemberOverridesEditing: Story = {
	render: () => (
		<Scene
			at={`/agents?kind=team&name=${OVERRIDES_TEAM.name}`}
			extraTeams={OVERRIDES_EXTRA}
		>
			<PressEdit />
		</Scene>
	),
};

/*
 * WAITING FOR YOUR APPROVAL (operator report, 2026-11-21): the Agents nav badge
 * counted a pending proposal and the page showed nothing to do. These frames are
 * the page with proposals waiting; `PendingNone` is the control (capability on,
 * nothing waiting: no summary, no marks).
 */
const summaryShows = (text: string) => () =>
	Boolean(
		document
			.querySelector('[data-testid="pending-approvals"]')
			?.textContent?.includes(text),
	);

/** Capability on, nothing waiting: the page is exactly as before. */
export const PendingNone: Story = {
	render: () => (
		<Scene at="/agents" proposals={[]}>
			<HoldShutterUntil done={rowExists("manager")} />
		</Scene>
	),
};

/** One TEAM proposal while the AGENTS tab is open: the operator's screen. */
export const PendingOneTeamOnAgentsTab: Story = {
	render: () => (
		<Scene at="/agents" proposals={ONE_TEAM_PROPOSAL}>
			<HoldShutterUntil done={summaryShows("Content")} />
		</Scene>
	),
};

/** Mixed kinds, a stale one and a create: three rows, then "Show all 5". */
export const PendingMixed: Story = {
	render: () => (
		<Scene at="/agents" proposals={MIXED_PROPOSALS}>
			<HoldShutterUntil done={summaryShows("trend-scout")} />
		</Scene>
	),
};

/** The operator's queue: six teams and two skills, five rows collapsed. */
const batchSkills = ["research-brief", "summarize"];
const batch = [
	...TEAMS.slice(0, 6).map(({ name, label }) =>
		waiting({ id: `pp_team_${name}`, kind: "team", name, label }),
	),
	...batchSkills.map((name) =>
		waiting({ id: `pp_skill_${name}`, kind: "skill", name, fields: ["body"] }),
	),
];
export const PendingAcceptAll: Story = {
	parameters: { toastDuration: Number.POSITIVE_INFINITY },
	render: () => (
		<Scene at="/agents" proposals={batch} skills={batchSkills}>
			<HoldShutterUntil done={summaryShows("Content")} />
		</Scene>
	),
};

/** An early conflict must leave one stale card, not stop the remaining seven. */
export const PendingAcceptAllConflict: Story = {
	parameters: { toastDuration: Number.POSITIVE_INFINITY },
	render: () => (
		<Scene
			at="/agents"
			proposals={batch}
			skills={batchSkills}
			staleOnAccept="pp_team_content"
			frameHeight={600}
		>
			<HoldShutterUntil done={summaryShows("Content")} />
		</Scene>
	),
};

/** Mixed, on the Teams tab: the marked row and the tab's count. */
export const PendingMixedTeamsTab: Story = {
	render: () => (
		<Scene at="/agents?kind=team" proposals={MIXED_PROPOSALS}>
			<HoldShutterUntil done={rowExists("content")} />
		</Scene>
	),
};

/** Where Review lands: the team, its review panel open at the proposal. */
export const PendingReviewOpened: Story = {
	render: () => (
		<Scene
			at="/agents?kind=team&name=content&proposal=pp_team_content"
			proposals={ONE_TEAM_PROPOSAL}
		>
			<HoldShutterUntil done={paneSays("Proposed change to")} />
		</Scene>
	),
};

/*
 * PR #2026 round 1 remediation frames.
 */

/** Press "Show all" once the summary offers it (the expanded geometry). */
const ExpandSummary: FC = () => {
	useEffect(() => {
		const press = () => {
			const more = [
				...document.querySelectorAll<HTMLButtonElement>(
					'[data-testid="pending-approvals"] button[aria-expanded="false"]',
				),
			][0];
			if (!more) return false;
			more.click();
			return true;
		};
		if (press()) return;
		const observer = new MutationObserver(() => {
			if (press()) observer.disconnect();
		});
		observer.observe(document.body, { childList: true, subtree: true });
		return () => observer.disconnect();
	}, []);
	return null;
};

/**
 * D1/U3: five waiting, "Show all" open, in a 600 px frame (the window
 * minimum). The summary stops at its cap and scrolls inside; the roster keeps
 * its floor and "Add agent manually" stays on screen.
 */
export const PendingMixedExpandedAt600: Story = {
	render: () => (
		<Scene at="/agents" proposals={MIXED_PROPOSALS} frameHeight={600}>
			<ExpandSummary />
			<HoldShutterUntil done={summaryShows("Show fewer")} />
		</Scene>
	),
};

/** The same at 600 px, collapsed: the first thing an operator sees. */
export const PendingMixedAt600: Story = {
	render: () => (
		<Scene at="/agents" proposals={MIXED_PROPOSALS} frameHeight={600}>
			<HoldShutterUntil done={summaryShows("trend-scout")} />
		</Scene>
	),
};

/**
 * R2/U1: Review on a skill CREATE proposal, skill library ON. The skill does
 * not exist yet, so the pane is the review panel (Accept / Edit & accept /
 * Reject), not SkillDetail's "couldn't load" error.
 */
export const PendingSkillCreateReview: Story = {
	render: () => (
		<Scene
			at="/agents?kind=skill&name=press-digest&proposal=pp_skill_new"
			proposals={SKILL_CREATE_PROPOSAL}
			skills={["summarize", "web-research"]}
		>
			<HoldShutterUntil
				done={() =>
					Boolean(
						document.querySelector(
							'[data-testid="proposed-new-pane"] [data-proposal-id="pp_skill_new"] button',
						),
					)
				}
			/>
		</Scene>
	),
};
