import type { Meta, StoryObj } from "@storybook/react";
import type { FC, ReactNode } from "react";
import { ActiveBrowserFavicon } from "./active-browser-favicon";
import { IntentShimmer } from "./intent-shimmer";
import { setSiteFaviconBridgeForTests } from "./site-favicon-cache";

/**
 * Bounded inline PNG data URL (self-contained, CSP-safe) used as the resolved
 * favicon for these stories via the injectable site-favicon bridge.
 */
const STORY_FAVICON_PNG =
	"data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAABAAAAAQCAYAAAAf8/9hAAAAKklEQVR4nGP8z8DAwMDAxMDEwMCAA8wGhoYGBkYGM2gGDQ0NAwMDA8MhDAwAAP//AwA+" +
	"Z97QwQAAABlJREFUEJVjYGAY+MOAAwMDAxOGBh4GAAD//wMAA1sEAS8pSJgAAAAASUVORK5CYII=";

// Storybook has no Electron preload bridge; inject a deterministic local
// resolver so stories never make network requests for favicons.
setSiteFaviconBridgeForTests(async ({ urls }) => {
	const icons: Record<string, string> = {};
	for (const url of urls) {
		try {
			icons[new URL(url).origin] = STORY_FAVICON_PNG;
		} catch {
			// ignore non-URL fixtures
		}
	}
	return { icons };
});

const meta = {
	title: "Chat/Trace/ActiveBrowserFavicon",
	component: ActiveBrowserFavicon,
	parameters: { layout: "centered" },
} satisfies Meta<typeof ActiveBrowserFavicon>;

export default meta;
type Story = StoryObj<typeof meta>;

const RowShell: FC<{
	label: string;
	children: ReactNode;
}> = ({ label, children }) => (
	<div
		style={{
			minWidth: 360,
			padding: "8px 10px",
			borderRadius: 8,
			background: "var(--color-bg-elevated, #1b1d21)",
			color: "var(--color-text-primary, #f4f4f5)",
		}}
	>
		<div className="flex min-w-0 items-center">
			{children}
			<IntentShimmer text={label} active={true} />
		</div>
	</div>
);

// Fixed clock shared with webActivityAtMs so hold/cooldown states never drift
// against wall time while a story stays open on screen.
const STORY_NOW_MS = 1_800_000_000_000;

/** Active `web_fetch` — resolved target site favicon in the leading slot. */
export const WebQueryFaviconActive: Story = {
	args: { active: true, isBrowsing: false },
	render: () => (
		<RowShell label="Reading CDIC failure FAQ">
			<ActiveBrowserFavicon
				active={true}
				isBrowsing={false}
				webActive={true}
				webTargetUrls={[
					"https://www.cdic.ca/en/faq/failed-financial-institutions",
				]}
				webActivityAtMs={STORY_NOW_MS}
				nowMs={STORY_NOW_MS}
			/>
		</RowShell>
	),
};

/** Interleaved non-web `bash`/`read` inside the 12s cooldown holds the icon. */
export const WebQueryFaviconHoldAcrossTools: Story = {
	args: { active: true, isBrowsing: false },
	render: () => (
		<RowShell label="Running checks between fetches">
			<ActiveBrowserFavicon
				active={true}
				isBrowsing={false}
				webActive={false}
				webTargetUrls={["https://www.wealthsimple.com/en-ca/cdic"]}
				webActivityAtMs={STORY_NOW_MS - 1_500}
				nowMs={STORY_NOW_MS}
			/>
		</RowShell>
	),
};

/**
 * Side-by-side geometry reference: held icon inside cooldown vs after cooldown
 * has elapsed with no new web query (icon collapsed/unmounted, label flush left).
 */
export const WebQueryFaviconCooldownExit: Story = {
	args: { active: true, isBrowsing: false },
	render: () => (
		<div style={{ display: "grid", gap: 12 }}>
			<RowShell label="Within 12s cooldown (icon held)">
				<ActiveBrowserFavicon
					active={true}
					isBrowsing={false}
					webActive={false}
					webTargetUrls={["https://www.cdic.ca/"]}
					webActivityAtMs={STORY_NOW_MS - 2_000}
					nowMs={STORY_NOW_MS}
				/>
			</RowShell>
			<RowShell label="After 12s cooldown (icon faded away)">
				<ActiveBrowserFavicon
					active={true}
					isBrowsing={false}
					webActive={false}
					webTargetUrls={["https://www.cdic.ca/"]}
					webActivityAtMs={STORY_NOW_MS - 30_000}
					nowMs={STORY_NOW_MS}
				/>
			</RowShell>
		</div>
	),
};
