import { cn } from "@shared/lib/utils";
import type { Meta, StoryObj } from "@storybook/react";
import type { FC, ReactNode } from "react";
import type { DesktopCodeRequestRow } from "../../../../../shared/desktop-contract";
import { MarkdownRenderer } from "../../chat/components/markdown-renderer";
import { parseCodeRequestUrl } from "../code-request-url";
import { CodeRequestsProvider } from "../code-requests-context";
import { FIXTURE_NOW_MS } from "../code-review-fixtures";
import { CodeRequestPill } from "./code-request-pill";

const at = (minutesAgo: number): number =>
	Math.floor((FIXTURE_NOW_MS - minutesAgo * 60_000) / 1000);

const makeRow = (
	partial: Partial<DesktopCodeRequestRow> &
		Pick<DesktopCodeRequestRow, "key" | "url" | "forge" | "project" | "number">,
): DesktopCodeRequestRow => ({
	relation: "opened",
	via: null,
	acted: [],
	mention: { sources: ["assistant"], count: 1, last_at: at(5) },
	link_only: false,
	lanes: [],
	fetched_at: at(1),
	stale: false,
	refresh_error: null,
	fetch_state: "ready",
	summary: null,
	...partial,
});

const RICH_OPEN_ROW = makeRow({
	key: "github.com/damianvtran/local-operator-ui#2176",
	url: "https://github.com/damianvtran/local-operator-ui/pull/2176",
	forge: "github",
	host: "github.com",
	project: "damianvtran/local-operator-ui",
	number: 2176,
	summary: {
		state: "open",
		draft: false,
		title:
			"feat(chat): collapse canonical PR and MR links into inline pills with hover preview cards",
		head_sha: "9d29452c1100",
		head_ref: "feat/code-request-pills",
		base_ref: "main",
		author: "damianvtran",
		body_excerpt:
			"Replaces bare pull request and merge request URLs in markdown prose with compact 18px inline pills that show status, branch, author, CI checks and a short excerpt on hover.",
		ci: { status: "success", total: 14, passed: 14, failed: 0, pending: 0 },
		updated_at: at(4),
		comments: 3,
	},
});

const MERGED_GITLAB_ROW = makeRow({
	key: "gitlab.com/minervaai/minerva-skills!57",
	url: "https://gitlab.com/minervaai/minerva-skills/-/merge_requests/57",
	forge: "gitlab",
	host: "gitlab.com",
	project: "minervaai/minerva-skills",
	number: 57,
	summary: {
		state: "merged",
		draft: false,
		title: "chore(skills): align release gate checks with prod-2 workflow",
		head_sha: "4b7c2e10",
		head_ref: "chore/release-gate",
		base_ref: "main",
		author: "damiantran",
		body_excerpt:
			"Updates the MR review gate checklist and aligns environment validation before staging releases.",
		ci: {
			status: "success",
			total: null,
			passed: null,
			failed: null,
			pending: null,
		},
		updated_at: at(25),
		comments: null,
	},
});

const DRAFT_ROW = makeRow({
	key: "github.com/damianvtran/local-operator#4112",
	url: "https://github.com/damianvtran/local-operator/pull/4112",
	forge: "github",
	host: "github.com",
	project: "damianvtran/local-operator",
	number: 4112,
	summary: {
		state: "open",
		draft: true,
		title: "wip: include body_excerpt on desktop code_requests summary payload",
		head_sha: "11aa22bb",
		head_ref: "feat/code-request-excerpt",
		base_ref: "main",
		author: "damianvtran",
		ci: { status: "failure", total: 12, passed: 10, failed: 2, pending: 0 },
		updated_at: at(9),
		comments: 1,
	},
});

const CLOSED_ROW = makeRow({
	key: "github.com/damianvtran/local-operator#3901",
	url: "https://github.com/damianvtran/local-operator/pull/3901",
	forge: "github",
	host: "github.com",
	project: "damianvtran/local-operator",
	number: 3901,
	summary: {
		state: "closed",
		draft: false,
		title: "experiment: legacy sidebar card layout",
		head_sha: "deadbeef",
		head_ref: "exp/sidebar-cards",
		base_ref: "main",
		author: "damianvtran",
		ci: { status: "none", total: 0, passed: 0, failed: 0, pending: 0 },
		updated_at: at(120),
		comments: 0,
	},
});

const OLDER_BACKEND_ROW = makeRow({
	key: "github.com/damianvtran/local-operator#4020",
	url: "https://github.com/damianvtran/local-operator/pull/4020",
	forge: "github",
	host: "github.com",
	project: "damianvtran/local-operator",
	number: 4020,
	summary: {
		state: "open",
		draft: false,
		title: "fix(runtime): keep session stream alive during reconnect",
		head_sha: "77cc88dd",
		ci: { status: "success", total: 8, passed: 8, failed: 0, pending: 0 },
		updated_at: at(15),
		comments: 2,
	},
});

const PENDING_ROW = makeRow({
	key: "github.com/damianvtran/local-operator#4200",
	url: "https://github.com/damianvtran/local-operator/pull/4200",
	forge: "github",
	host: "github.com",
	project: "damianvtran/local-operator",
	number: 4200,
	link_only: true,
	fetch_state: "pending",
	summary: null,
});

const UNAUTHENTICATED_ROW = makeRow({
	key: "gitlab.internal/platform/core!128",
	url: "https://gitlab.internal/platform/core/-/merge_requests/128",
	forge: "gitlab",
	host: "gitlab.internal",
	project: "platform/core",
	number: 128,
	link_only: true,
	fetch_state: "unauthenticated",
	link_only_hint: "Link only — sign in with glab to track this host.",
	summary: null,
});

const COOLING_ROW = makeRow({
	key: "github.com/damianvtran/local-operator#4201",
	url: "https://github.com/damianvtran/local-operator/pull/4201",
	forge: "github",
	host: "github.com",
	project: "damianvtran/local-operator",
	number: 4201,
	link_only: true,
	fetch_state: "cooling",
	reason:
		"Cooling — GitHub is rate-limited until 14:05; nothing was fetched yet.",
	summary: null,
});

const GITEA_OPEN_ROW = makeRow({
	key: "codeberg.org/forgejo/forgejo#42",
	url: "https://codeberg.org/forgejo/forgejo/pulls/42",
	forge: "gitea",
	host: "codeberg.org",
	project: "forgejo/forgejo",
	number: 42,
	summary: {
		state: "open",
		draft: false,
		title: "feat(api): expose pull request body excerpt in summary payload",
		head_sha: "c0de4242",
		head_ref: "feat/pr-summary-excerpt",
		base_ref: "forgejo",
		author: "codeberg-dev",
		body_excerpt:
			"Adds a bounded body_excerpt field to Gitea and Forgejo pull request summaries so desktop hover cards match GitHub and GitLab.",
		ci: { status: "success", total: 6, passed: 6, failed: 0, pending: 0 },
		updated_at: at(11),
		comments: 4,
	},
});

const ALL_STORY_ROWS: DesktopCodeRequestRow[] = [
	RICH_OPEN_ROW,
	MERGED_GITLAB_ROW,
	GITEA_OPEN_ROW,
	DRAFT_ROW,
	CLOSED_ROW,
	OLDER_BACKEND_ROW,
	PENDING_ROW,
	UNAUTHENTICATED_ROW,
	COOLING_ROW,
];

const INLINE_PROSE_MARKDOWN = [
	"I opened https://github.com/damianvtran/local-operator-ui/pull/2176, merged https://gitlab.com/minervaai/minerva-skills/-/merge_requests/57, and reviewed https://codeberg.org/forgejo/forgejo/pulls/42.",
	"",
	"See also [PR #4112](https://github.com/damianvtran/local-operator/pull/4112), (https://github.com/damianvtran/local-operator/pull/3901), and uncached https://github.com/damianvtran/local-operator/pull/9999.",
	"",
	"Author-chosen prose like [the auth refactor](https://github.com/damianvtran/local-operator-ui/pull/2176) and deep links like https://github.com/damianvtran/local-operator-ui/pull/2176#issuecomment-12345 stay underlined.",
	"",
	"| Request | Notes |",
	"| --- | --- |",
	"| https://github.com/damianvtran/local-operator-ui/pull/2176 | Inline pill inside a table cell |",
	"| https://gitlab.com/minervaai/minerva-skills/-/merge_requests/57 | Merged GitLab MR |",
	"| https://codeberg.org/forgejo/forgejo/pulls/42 | Open Gitea / Codeberg PR |",
].join("\n");

const SurfaceFrame: FC<{
	children: ReactNode;
	className?: string;
}> = ({ children, className }) => (
	<CodeRequestsProvider rows={ALL_STORY_ROWS}>
		<div className={cn("min-h-[260px] bg-canvas p-6 text-ink", className)}>
			{children}
		</div>
	</CodeRequestsProvider>
);

const meta: Meta = {
	title: "Code request pill",
	parameters: { layout: "fullscreen" },
};

export default meta;

type Story = StoryObj;

export const InlineProseWideAndCompact: Story = {
	render: () => (
		<SurfaceFrame className="space-y-6">
			<section className="max-w-[680px] space-y-2">
				<h3 className="text-meta font-semibold text-ink-dim">
					14px wide prose on canvas
				</h3>
				<MarkdownRenderer content={INLINE_PROSE_MARKDOWN} />
			</section>

			<section className="max-w-[520px] space-y-2">
				<h3 className="text-meta font-semibold text-ink-dim">
					13px compact prose on canvas
				</h3>
				<MarkdownRenderer
					content={INLINE_PROSE_MARKDOWN}
					styleProps={{ fontSize: "13px", lineHeight: 1.5 }}
				/>
			</section>

			<section className="max-w-[560px] space-y-2">
				<h3 className="text-meta font-semibold text-ink-dim">
					User message bubble on messageSurface
				</h3>
				<div className="rounded-lg bg-message-surface px-4 py-3">
					<MarkdownRenderer
						content="Can you review https://github.com/damianvtran/local-operator-ui/pull/2176 and compare it with https://gitlab.com/minervaai/minerva-skills/-/merge_requests/57?"
						credentialCitations
					/>
				</div>
			</section>
		</SurfaceFrame>
	),
};

export const InlineProseLightTheme: Story = {
	...InlineProseWideAndCompact,
	args: { theme: "localOperatorLight" },
};

export const AllStates: Story = {
	render: () => {
		const entries: Array<{
			label: string;
			url: string;
			row: DesktopCodeRequestRow | null;
		}> = [
			{ label: "Open (GitHub)", url: RICH_OPEN_ROW.url, row: RICH_OPEN_ROW },
			{ label: "Open (Gitea)", url: GITEA_OPEN_ROW.url, row: GITEA_OPEN_ROW },
			{ label: "Draft", url: DRAFT_ROW.url, row: DRAFT_ROW },
			{ label: "Merged", url: MERGED_GITLAB_ROW.url, row: MERGED_GITLAB_ROW },
			{ label: "Closed", url: CLOSED_ROW.url, row: CLOSED_ROW },
			{ label: "Pending", url: PENDING_ROW.url, row: PENDING_ROW },
			{
				label: "Unauthenticated",
				url: UNAUTHENTICATED_ROW.url,
				row: UNAUTHENTICATED_ROW,
			},
			{ label: "Cooling", url: COOLING_ROW.url, row: COOLING_ROW },
			{
				label: "Link-only (no row)",
				url: "https://github.com/damianvtran/local-operator/pull/9999",
				row: null,
			},
		];
		return (
			<SurfaceFrame>
				<div className="flex flex-wrap items-center gap-4">
					{entries.map((entry) => {
						const parsed = parseCodeRequestUrl(entry.url);
						if (!parsed) return null;
						return (
							<div
								key={entry.label}
								className="flex items-center gap-2 rounded-md bg-surface px-3 py-2"
							>
								<span className="text-meta text-ink-muted">{entry.label}</span>
								<CodeRequestPill
									href={entry.url}
									parsed={parsed}
									row={entry.row}
								/>
							</div>
						);
					})}
				</div>
			</SurfaceFrame>
		);
	},
};

const mustParse = (url: string) => {
	const parsed = parseCodeRequestUrl(url);
	if (!parsed) throw new Error(`Invalid fixture URL: ${url}`);
	return parsed;
};

export const HoverCardRichMetadata: Story = {
	render: () => {
		const parsed = mustParse(RICH_OPEN_ROW.url);
		return (
			<SurfaceFrame className="flex min-h-[320px] items-end pb-10 pl-8">
				<CodeRequestPill
					href={RICH_OPEN_ROW.url}
					parsed={parsed}
					row={RICH_OPEN_ROW}
					open={true}
				/>
			</SurfaceFrame>
		);
	},
};

export const HoverCardRichMetadataLight: Story = {
	...HoverCardRichMetadata,
	args: { theme: "localOperatorLight" },
};

export const HoverCardGiteaMetadata: Story = {
	render: () => {
		const parsed = mustParse(GITEA_OPEN_ROW.url);
		return (
			<SurfaceFrame className="flex min-h-[320px] items-end pb-10 pl-8">
				<CodeRequestPill
					href={GITEA_OPEN_ROW.url}
					parsed={parsed}
					row={GITEA_OPEN_ROW}
					open={true}
				/>
			</SurfaceFrame>
		);
	},
};

export const HoverCardOlderBackendMinimal: Story = {
	render: () => {
		const parsed = mustParse(OLDER_BACKEND_ROW.url);
		return (
			<SurfaceFrame className="flex min-h-[260px] items-end pb-10 pl-8">
				<CodeRequestPill
					href={OLDER_BACKEND_ROW.url}
					parsed={parsed}
					row={OLDER_BACKEND_ROW}
					open={true}
				/>
			</SurfaceFrame>
		);
	},
};

export const HoverCardLoadingAndRemedyFallbacks: Story = {
	render: () => {
		const pendingParsed = mustParse(PENDING_ROW.url);
		const unauthParsed = mustParse(UNAUTHENTICATED_ROW.url);
		const noRowUrl = "https://github.com/damianvtran/local-operator/pull/9999";
		const noRowParsed = mustParse(noRowUrl);
		return (
			<SurfaceFrame className="flex min-h-[460px] flex-col items-start justify-end gap-32 pt-28 pb-10 pl-8">
				<CodeRequestPill
					href={PENDING_ROW.url}
					parsed={pendingParsed}
					row={PENDING_ROW}
					open={true}
				/>
				<CodeRequestPill
					href={UNAUTHENTICATED_ROW.url}
					parsed={unauthParsed}
					row={UNAUTHENTICATED_ROW}
					open={true}
				/>
				<CodeRequestPill
					href={noRowUrl}
					parsed={noRowParsed}
					row={null}
					open={true}
				/>
			</SurfaceFrame>
		);
	},
};

export const HoverCardFlippedNearTopEdge: Story = {
	render: () => {
		const parsed = mustParse(DRAFT_ROW.url);
		return (
			<SurfaceFrame className="min-h-[280px] pt-3 pl-8">
				<CodeRequestPill
					href={DRAFT_ROW.url}
					parsed={parsed}
					row={DRAFT_ROW}
					open={true}
				/>
			</SurfaceFrame>
		);
	},
};
