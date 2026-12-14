/**
 * The chat sidebar's Teams section: frecency-first ordering (session count +
 * recency) with alphabetical tie-breaking by visible display label.
 *
 * ## What is stubbed, and what is not
 *
 * The real `ChatSidebar`, its real `useTeams` query, its real
 * `useCanonicalSessionsStore` catalogue state (including per-scope census
 * counts from `session_catalogue_page`), and the real `chat-sidebar-teams.ts`
 * ordering module. Below them, `window.api.desktop.request` answers only the
 * four reads this surface issues: `capabilities`, `sessions.list`,
 * `profiles.list`, and `teams.list`.
 */

import { cn } from "@shared/lib/utils";
import {
	type CatalogueScopeCounts,
	useCanonicalSessionsStore,
} from "@shared/store/canonical-sessions-store";
import { useUiPreferencesStore } from "@shared/store/ui-preferences-store";
import type { Meta, StoryObj } from "@storybook/react";
import { expect, userEvent, waitFor } from "@storybook/test";
import { useQueryClient } from "@tanstack/react-query";
import { useLayoutEffect, useState } from "react";
import type { DesktopResponse } from "../../../../../shared/desktop-contract";
import { DEFAULT_SIDEBAR_VIEW } from "../chat-sidebar-view";
import { ChatSidebar } from "./chat-sidebar";

/* --------------------------------------------------------------- the bridge */

type BridgeRequest = {
	op: string;
	scope_kind?: "team" | "agent";
	scope_name?: string;
	with_counts?: boolean;
};

type BridgeConfig = {
	teams: WireTeam[];
	sessions: WireRow[];
	counts: CatalogueScopeCounts;
};

type WireTeam = {
	name: string;
	label?: string;
};

type WireRow = {
	id: string;
	name: string;
	mtime: number;
	preview: string;
	live_state: string;
	pending: string | null;
	active: boolean;
	binding: { agent: string | null; team: string | null };
	status: { code: string; label: string };
	status_revision: number;
	status_epoch: string;
};

const EPOCH = "4a3b2c1d0e9f8a7b6c5d4e3f2a1b0c9d";
const DAY_SEC = 86_400;

const sessionRow = (
	id: string,
	name: string,
	teamName: string,
	mtime: number,
): WireRow => ({
	id,
	name,
	mtime,
	preview: "",
	live_state: "attached",
	pending: null,
	active: true,
	binding: { agent: null, team: teamName },
	status: { code: "idle", label: "Recent" },
	status_revision: 1,
	status_epoch: EPOCH,
});

/**
 * Reset per-story disclosure storage and canonical session state once on story
 * mount (before `<ChatSidebar>` renders). UI preferences live in
 * `PreferencesReset`'s `useLayoutEffect` so mounting never mutates an ancestor
 * subscriber (`AppearanceThemeProvider`) during render, and Storybook arg
 * updates (such as switching `theme`) never wipe the populated session store.
 */
const resetSessionState = () => {
	try {
		window.localStorage.removeItem("chat-sidebar-disclosures");
	} catch {
		// Ignore restricted storage contexts.
	}
	useCanonicalSessionsStore.setState({
		sessions: [],
		counts: null,
		scopes: {},
		head: {
			pageIds: [],
			tailIds: [],
			nextCursor: null,
			tailCursor: null,
			tailStarted: false,
			frontierMs: null,
			complete: false,
			loading: false,
			error: null,
			at: 0,
		},
		archiveFacts: {},
		pinFacts: {},
		forgotten: {},
		activeSessionId: null,
		activeDraftKey: null,
		error: null,
	});
};

const installBridge = ({ teams, sessions, counts }: BridgeConfig) => {
	const ok = <T,>(result: T): DesktopResponse => ({
		status: 200,
		body: { result },
	});

	const bridge = async (request: BridgeRequest): Promise<DesktopResponse> => {
		switch (request.op) {
			case "capabilities":
				return ok({
					desktop_contract: 1,
					desktop_available: true,
					desktop_auth: "bearer",
					features: {
						session_catalogue: 2,
						session_catalogue_page: 1,
						profile_catalogue: 1,
						team_catalogue: 1,
					},
				});
			case "sessions.list": {
				if (request.scope_kind) {
					const scoped = sessions.filter((row) =>
						request.scope_kind === "team"
							? row.binding.team === request.scope_name
							: !row.binding.team && row.binding.agent === request.scope_name,
					);
					return ok({
						sessions: scoped,
						truncated: false,
						next_cursor: null,
					});
				}
				return ok({
					sessions,
					truncated: false,
					next_cursor: null,
					counts,
				});
			}
			case "profiles.list":
				return ok({
					profiles: [
						{
							name: "coder",
							kind: "role",
							source: "installed",
							agent_id: "agent-coder",
							description: "coder — reusable role.",
							tools: null,
							effort: null,
							delegate: false,
							seed_origin: "coder",
							divergent_fields: [],
						},
					],
				});
			case "teams.list":
				return ok({
					teams: teams.map(({ name, label }) => ({
						id: name,
						name,
						label,
						description: "",
						manager: "coder",
						members: [],
					})),
				});
			default:
				throw new Error(`unexpected desktop op in this story: ${request.op}`);
		}
	};

	const page = window as unknown as {
		api?: {
			desktop?: { request: (r: BridgeRequest) => Promise<DesktopResponse> };
		};
	};
	const api = page.api ?? {};
	page.api = api;
	api.desktop = { request: bridge };
};

/* --------------------------------------------------------------- fixtures */

/**
 * Twelve teams in raw slug-alphabetical order (as `teams.list` returns them),
 * spanning heavy daily teams, moderate teams, tied 1-chat teams with different
 * recency, and six unused teams including `fashiondash` labelled
 * `LooksByHala: Lash Dash`.
 */
const MIXED_TEAMS: WireTeam[] = [
	{ name: "bioinformatics", label: "Bioinformatics" },
	{ name: "botddev", label: "Block of the Dead Development" },
	{ name: "content", label: "Content" },
	{ name: "data-quality", label: "Data Quality" },
	{ name: "fashiondash", label: "LooksByHala: Lash Dash" },
	{ name: "helpdesk", label: "Helpdesk" },
	{ name: "lopdev", label: "Local Operator Development" },
	{ name: "marketing", label: "Marketing" },
	{ name: "minervadev", label: "Minerva Development" },
	{ name: "pergamondev", label: "Pergamon Development" },
	{ name: "radientdev", label: "Radient Development" },
	{ name: "venture-diligence", label: "Venture Diligence" },
];

/**
 * Session timestamps are computed relative to `Date.now()` at mount so the
 * 7-day exponential recency term in `ChatSidebar` (`now: Date.now()`) evaluates
 * authentically regardless of when the story runs.
 */
const mixedSessionsAndCounts = () => {
	const nowSec = Math.floor(Date.now() / 1000);
	const sessions: WireRow[] = [
		sessionRow("s-lopdev", "Ship sidebar teams sort", "lopdev", nowSec - 120),
		sessionRow(
			"s-minerva",
			"Review MR pipeline",
			"minervadev",
			nowSec - DAY_SEC,
		),
		sessionRow(
			"s-radient",
			"Verify billing webhook",
			"radientdev",
			nowSec - 2 * DAY_SEC,
		),
		sessionRow("s-botd", "Tune zombie wave pacing", "botddev", nowSec - 60),
		sessionRow(
			"s-pergamon",
			"Audit runner queue",
			"pergamondev",
			nowSec - 14 * DAY_SEC,
		),
		sessionRow(
			"s-content",
			"Draft release post",
			"content",
			nowSec - 5 * DAY_SEC,
		),
	];
	const counts: CatalogueScopeCounts = {
		total: 581 + 178 + 12 + 2 + 1 + 1,
		active: 6,
		unbound: 0,
		scopes: [
			{ kind: "team", name: "lopdev", total: 581, active: 2 },
			{ kind: "team", name: "minervadev", total: 178, active: 1 },
			{ kind: "team", name: "radientdev", total: 12, active: 1 },
			{ kind: "team", name: "pergamondev", total: 2, active: 0 },
			{ kind: "team", name: "botddev", total: 1, active: 1 },
			{ kind: "team", name: "content", total: 1, active: 1 },
		],
	};
	return { sessions, counts };
};

const UNUSED_TEAMS: WireTeam[] = [
	{ name: "alpha-team", label: "Zeta Ops" },
	{ name: "bioinformatics", label: "Bioinformatics" },
	{ name: "fashiondash", label: "LooksByHala: Lash Dash" },
	{ name: "helpdesk", label: "Helpdesk" },
	{ name: "team-10" },
	{ name: "team-2" },
];

const PreferencesReset = () => {
	const dismissBuiltinOffer = useUiPreferencesStore(
		(state) => state.dismissBuiltinOffer,
	);
	useLayoutEffect(() => {
		useUiPreferencesStore.setState({
			chatSidebarView: DEFAULT_SIDEBAR_VIEW,
			chatSidebarRegions: "both",
			chatSidebarListHeight: null,
			chatSidebarOrder: "entities-first",
		});
		dismissBuiltinOffer("");
	}, [dismissBuiltinOffer]);
	return null;
};

const Page = ({ bridgeConfig }: { bridgeConfig: () => BridgeConfig }) => {
	const queryClient = useQueryClient();
	// Mount-once initializer so Storybook arg updates (e.g. theme toggles) do
	// not wipe the populated session store or mutate Zustand while mounted.
	useState(() => {
		resetSessionState();
		queryClient.clear();
		installBridge(bridgeConfig());
	});
	return (
		<>
			<PreferencesReset />
			<div className={cn("flex h-screen overflow-hidden bg-canvas text-ink")}>
				<div className="w-[360px] shrink-0 border-r border-hairline">
					<ChatSidebar
						selectedConversation={undefined}
						onSelectConversation={() => undefined}
						onStageDraft={() => undefined}
					/>
				</div>
			</div>
		</>
	);
};

const mixedBridgeConfig = (): BridgeConfig => {
	const { sessions, counts } = mixedSessionsAndCounts();
	return { teams: MIXED_TEAMS, sessions, counts };
};

const unusedBridgeConfig = (): BridgeConfig => ({
	teams: UNUSED_TEAMS,
	sessions: [],
	counts: { total: 0, active: 0, unbound: 0, scopes: [] },
});

const drawnTeamRows = () =>
	[...document.querySelectorAll<HTMLElement>('[data-entity-row^="team:"]')].map(
		(node) => node.dataset.entityRow ?? "",
	);

const drawnExpandableTeamKeys = () =>
	[...document.querySelectorAll<HTMLElement>('[data-entity-key^="team:"]')].map(
		(node) => node.dataset.entityKey ?? "",
	);

const drawnTeamLabels = () =>
	[
		...document.querySelectorAll<HTMLElement>(
			'[data-entity="team"] [data-entity-name] span.truncate',
		),
	].map((node) => node.textContent?.trim() ?? "");

const meta: Meta = {
	title: "Chat sidebar/Teams",
	parameters: { layout: "fullscreen" },
};

export default meta;

type Story = StoryObj;

/**
 * Twelve teams: frequently used teams rise above the 8-row section cap while
 * unused teams sort alphabetically by display label behind `Show 4 more`.
 */
export const FrecencyAndAlphabetical: Story = {
	render: () => (
		<Page key="frecency-and-alphabetical" bridgeConfig={mixedBridgeConfig} />
	),
	play: async () => {
		const expectedTopEight = [
			"team:lopdev",
			"team:minervadev",
			"team:radientdev",
			"team:botddev",
			"team:pergamondev",
			"team:content",
			"team:bioinformatics",
			"team:data-quality",
		];
		await waitFor(() => {
			expect(drawnTeamRows()).toEqual(expectedTopEight);
		});
		// Every used team exposes its disclosure button with `data-entity-key`.
		expect(drawnExpandableTeamKeys()).toEqual([
			"team:lopdev",
			"team:minervadev",
			"team:radientdev",
			"team:botddev",
			"team:pergamondev",
			"team:content",
		]);

		const showMore = await waitFor(() => {
			const button = document.querySelector<HTMLButtonElement>(
				'[data-sidebar-section-more="teams"]',
			);
			if (!button) throw new Error("Teams Show more button not drawn yet");
			return button;
		});
		await userEvent.click(showMore);

		const expectedAllTwelve = [
			...expectedTopEight,
			"team:helpdesk",
			"team:fashiondash",
			"team:marketing",
			"team:venture-diligence",
		];
		await waitFor(() => {
			expect(drawnTeamRows()).toEqual(expectedAllTwelve);
		});
		expect(drawnTeamLabels().slice(6)).toEqual([
			"Bioinformatics",
			"Data Quality",
			"Helpdesk",
			"LooksByHala: Lash Dash",
			"Marketing",
			"Venture Diligence",
		]);
	},
};

/**
 * All teams unused (`count = 0`): strictly alphabetical by visible display
 * label, including slug-vs-label differences and natural numeric ordering.
 */
export const AllUnusedAlphabetical: Story = {
	render: () => (
		<Page key="all-unused-alphabetical" bridgeConfig={unusedBridgeConfig} />
	),
	play: async () => {
		await waitFor(() => {
			expect(drawnTeamRows()).toEqual([
				"team:bioinformatics",
				"team:helpdesk",
				"team:fashiondash",
				"team:team-2",
				"team:team-10",
				"team:alpha-team",
			]);
		});
		expect(drawnTeamLabels()).toEqual([
			"Bioinformatics",
			"Helpdesk",
			"LooksByHala: Lash Dash",
			"team-2",
			"team-10",
			"Zeta Ops",
		]);
	},
};
