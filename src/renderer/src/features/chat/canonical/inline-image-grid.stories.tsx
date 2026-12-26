import "../components/story-electron-shim";
import { useCanonicalSessionsStore } from "@shared/store/canonical-sessions-store";
import type { Meta, StoryObj } from "@storybook/react";
import { waitFor } from "@storybook/test";
import { useMemo, useRef } from "react";
import { CanonicalTranscript } from "./canonical-transcript";
import { EMPTY_TRANSCRIPT, applyHistoryPage } from "./transcript-reducer";

/**
 * `image_grid` stories run through the REAL `CanonicalTranscript` placement path:
 * each story's Markdown basis contains the exact fallback `F` that core puts in
 * `text`, and the sidecar placement carries `[offset, offset + F.length)` as its
 * `span`. What the frame photographs is therefore also proof that the grid
 * REPLACES the fallback rather than painting above a second copy of it.
 *
 * Bytes arrive through a module-level `window.api.readFileBytes` stand-in (set
 * before React runs child effects on mount) returning real SVG bytes as blobs,
 * so `useFileBlobUrl` → blob cache → `<img>` decode → `ImageLightbox` all execute
 * unmocked in Chromium. Paths containing `missing` refuse with `not-found`,
 * `too-large` with `too-large`, and `unreadable` with `unreadable`.
 */

type ScreenSpec = {
	label: string;
	subtitle: string;
	badge: string;
	accent: string;
	w: number;
	h: number;
	mobile?: boolean;
	after?: boolean;
};

const SCREENS: Record<string, ScreenSpec> = {
	"/tmp/image-grid/before-desktop.svg": {
		label: "Desktop dashboard",
		subtitle: "Revenue · Q3 overview",
		badge: "Before",
		accent: "#64748b",
		w: 1440,
		h: 900,
	},
	"/tmp/image-grid/after-desktop.svg": {
		label: "Desktop dashboard",
		subtitle: "Revenue · Q3 overview",
		badge: "After",
		accent: "#0d9488",
		w: 1440,
		h: 900,
		after: true,
	},
	"/tmp/image-grid/before-mobile.svg": {
		label: "Mobile checkout",
		subtitle: "Step 2 of 3",
		badge: "Before",
		accent: "#64748b",
		w: 390,
		h: 844,
		mobile: true,
	},
	"/tmp/image-grid/after-mobile.svg": {
		label: "Mobile checkout",
		subtitle: "Step 2 of 3",
		badge: "After",
		accent: "#0d9488",
		w: 390,
		h: 844,
		mobile: true,
		after: true,
	},
	"/tmp/image-grid/before-ultrawide.svg": {
		label: "Split comparison",
		subtitle: "21:9 ultrawide capture",
		badge: "Before",
		accent: "#475569",
		w: 1720,
		h: 720,
	},
	"/tmp/image-grid/after-ultrawide.svg": {
		label: "Split comparison",
		subtitle: "21:9 ultrawide capture",
		badge: "After",
		accent: "#0284c7",
		w: 1720,
		h: 720,
		after: true,
	},
	"/tmp/image-grid/gallery-portrait.svg": {
		label: "Settings · Notifications",
		subtitle: "Portrait panel",
		badge: "Settings",
		accent: "#7c3aed",
		w: 640,
		h: 960,
		mobile: true,
	},
	"/tmp/image-grid/gallery-square.svg": {
		label: "Latency heatmap",
		subtitle: "Square export",
		badge: "1:1",
		accent: "#ea580c",
		w: 800,
		h: 800,
	},
	"/tmp/image-grid/gallery-landscape.svg": {
		label: "Run timeline",
		subtitle: "Landscape trace",
		badge: "Trace",
		accent: "#2563eb",
		w: 1600,
		h: 900,
	},
};

function renderMockScreen(spec: ScreenSpec): string {
	const { w, h, accent, mobile, after } = spec;
	const bg = "#f8fafc";
	const card = "#ffffff";
	const ink = "#0f172a";
	const muted = "#64748b";
	const pad = mobile ? 22 : 36;
	const headerH = mobile ? 64 : 88;
	const barBase = after
		? [0.62, 0.84, 0.74, 0.95, 0.88]
		: [0.78, 0.52, 0.69, 0.44, 0.58];
	const bars = barBase
		.map((v, i) => {
			const bw = mobile ? 38 : Math.round((w - pad * 4) / 7.5);
			const gap = mobile ? 12 : 22;
			const bh = (mobile ? 170 : 210) * v;
			const x = pad + 20 + i * (bw + gap);
			const y = (mobile ? 470 : 650) - bh;
			return `<rect x="${x}" y="${Math.round(y)}" width="${bw}" height="${Math.round(bh)}" rx="8" fill="${i === 3 && after ? accent : "#cbd5e1"}"/>`;
		})
		.join("");
	const body = mobile
		? `<rect x="${pad}" y="110" width="${w - pad * 2}" height="170" rx="16" fill="${card}" stroke="#e2e8f0"/>
		   <rect x="${pad + 20}" y="136" width="160" height="16" rx="8" fill="${accent}" opacity="0.85"/>
		   <rect x="${pad + 20}" y="166" width="${w - pad * 2 - 40}" height="12" rx="6" fill="#e2e8f0"/>
		   <rect x="${pad + 20}" y="190" width="${w - pad * 2 - 80}" height="12" rx="6" fill="#e2e8f0"/>
		   <rect x="${pad}" y="300" width="${w - pad * 2}" height="210" rx="16" fill="${card}" stroke="#e2e8f0"/>${bars}
		   <rect x="${pad}" y="536" width="${w - pad * 2}" height="64" rx="14" fill="${accent}" opacity="${after ? 1 : 0.55}"/>
		   <rect x="${pad + 40}" y="534" width="${w - pad * 2 - 80}" height="64" rx="14" fill="${accent}"/>`
		: `<rect x="${pad}" y="120" width="${w * 0.22}" height="${h - 160}" rx="16" fill="${card}" stroke="#e2e8f0"/>
		   <rect x="${pad + 20}" y="150" width="${Math.round(w * 0.14)}" height="14" rx="7" fill="${accent}" opacity="0.8"/>
		   <rect x="${pad + 20}" y="184" width="${Math.round(w * 0.16)}" height="12" rx="6" fill="#e2e8f0"/>
		   <rect x="${pad + 20}" y="212" width="${Math.round(w * 0.12)}" height="12" rx="6" fill="#e2e8f0"/>
		   <rect x="${Math.round(pad * 1.3 + w * 0.24)}" y="120" width="${Math.round(w * 0.66)}" height="${Math.round(h * 0.34)}" rx="16" fill="${card}" stroke="#e2e8f0"/>
		   <rect x="${Math.round(pad * 1.3 + w * 0.24 + 28)}" y="152" width="220" height="18" rx="9" fill="${accent}" opacity="0.85"/>
		   <rect x="${Math.round(pad * 1.3 + w * 0.24)}" y="${Math.round(h * 0.38)}" width="${Math.round(w * 0.66)}" height="${Math.round(h * 0.42)}" rx="16" fill="${card}" stroke="#e2e8f0"/>
		   ${bars.split(`x="${pad + 20}`).join(`x="${Math.round(pad * 1.3 + w * 0.24 + 24)}`)}`;
	return `<svg xmlns="http://www.w3.org/2000/svg" width="${w}" height="${h}" viewBox="0 0 ${w} ${h}">
		<rect width="${w}" height="${h}" fill="${bg}"/>
		<rect width="${w}" height="${headerH}" fill="${card}"/>
		<circle cx="${pad + 8}" cy="${headerH / 2}" r="7" fill="#f87171"/>
		<circle cx="${pad + 30}" cy="${headerH / 2}" r="7" fill="#fbbf24"/>
		<circle cx="${pad + 52}" cy="${headerH / 2}" r="7" fill="#34d399"/>
		<text x="${pad + 80}" y="${headerH / 2 - 2}" font-family="system-ui, sans-serif" font-size="${mobile ? 18 : 24}" font-weight="600" fill="${ink}">${spec.label}</text>
		<text x="${pad + 80}" y="${headerH / 2 + 20}" font-family="system-ui, sans-serif" font-size="${mobile ? 12 : 15}" fill="${muted}">${spec.subtitle}</text>
		<rect x="${w - (mobile ? 128 : 210)}" y="${headerH / 2 - 19}" width="${mobile ? 106 : 172}" height="38" rx="19" fill="${accent}"/>
		<text x="${w - (mobile ? 75 : 124)}" y="${headerH / 2 + 7}" text-anchor="middle" font-family="system-ui, sans-serif" font-size="20" font-weight="600" fill="#ffffff">${spec.badge}</text>
		${body}
	</svg>`;
}

const storyApi = window.api as unknown as Record<string, unknown>;
if (storyApi.__imageGridMockInstalled !== true) {
	storyApi.__imageGridMockInstalled = true;
	const originalRead = storyApi.readFileBytes;
	storyApi.readFileBytes = async (filePath: string) => {
		if (filePath.includes("missing")) {
			return { success: false, code: "not-found", error: "File not found" };
		}
		if (filePath.includes("too-large")) {
			return { success: false, code: "too-large", error: "File too large" };
		}
		if (filePath.includes("unreadable")) {
			return { success: false, code: "unreadable", error: "Unreadable" };
		}
		const spec = SCREENS[filePath];
		if (spec) {
			return {
				success: true,
				data: new TextEncoder().encode(renderMockScreen(spec)),
				previewMimeType: "image/svg+xml",
			};
		}
		if (typeof originalRead === "function") {
			return (originalRead as (p: string) => Promise<unknown>)(filePath);
		}
		return { success: false, code: "not-found", error: "File not found" };
	};
}

type Scenario =
	| "beforeAfter"
	| "gallery"
	| "narrow"
	| "single"
	| "unavailableMixed";

type ScenarioConfig = {
	intro: string;
	outro: string;
	columns: number;
	images: { src: string; label?: string }[];
	width: number;
};

function fallbackMarkdown(
	title: string,
	images: readonly { src: string; label?: string }[],
): string {
	const body = images
		.map((item) => {
			const alt = item.label ?? item.src.split("/").pop() ?? item.src;
			return `![${alt}](<${item.src}>)`;
		})
		.join("\n\n");
	return `**${title}**\n\n${body}`;
}

function configFor(scenario: Scenario): ScenarioConfig {
	if (scenario === "gallery") {
		return {
			intro:
				"Gallery review across viewports — three columns with a long label, an omitted label, and one unreadable capture:",
			outro: "Every tile keeps its caption slot, including the fallback state.",
			columns: 3,
			width: 900,
			images: [
				{
					src: "/tmp/image-grid/gallery-landscape.svg",
					label:
						"End-to-end regression verification across multi-pane split layout after responsive breakpoint alignment fix",
				},
				{
					src: "/tmp/image-grid/gallery-portrait.svg",
					label: "Portrait settings panel (640×960)",
				},
				{
					src: "/tmp/image-grid/gallery-square.svg",
					label: "Latency heatmap · square export",
				},
				{ src: "/tmp/image-grid/after-desktop.svg" },
				{
					src: "/tmp/image-grid/missing-capture.png",
					label: "Missing capture",
				},
				{
					src: "/tmp/image-grid/after-ultrawide.svg",
					label: "Ultrawide trace",
				},
			],
		};
	}
	if (scenario === "narrow") {
		return {
			intro: "Narrow pane (`columns: 4` requested):",
			outro: "Clamped to 2 columns between 240px and 480px.",
			columns: 4,
			width: 340,
			images: [
				{
					src: "/tmp/image-grid/before-desktop.svg",
					label: "Before · Desktop",
				},
				{ src: "/tmp/image-grid/after-desktop.svg", label: "After · Desktop" },
				{ src: "/tmp/image-grid/before-mobile.svg", label: "Before · Mobile" },
				{ src: "/tmp/image-grid/after-mobile.svg", label: "After · Mobile" },
			],
		};
	}
	if (scenario === "single") {
		return {
			intro: "Single capture from the responsive verification run:",
			outro: "One image is a figure, not a carousel.",
			columns: 1,
			width: 820,
			images: [
				{
					src: "/tmp/image-grid/after-desktop.svg",
					label:
						"Desktop dashboard · Revenue Q3 overview with multi-pane layout",
				},
			],
		};
	}
	if (scenario === "unavailableMixed") {
		return {
			intro:
				"Mixed capture availability — readable, missing, too-large and unreadable:",
			outro: "Unavailable slots are non-interactive receipts with a reason.",
			columns: 2,
			width: 900,
			images: [
				{ src: "/tmp/image-grid/after-desktop.svg", label: "After · Desktop" },
				{
					src: "/tmp/image-grid/missing-capture.png",
					label: "Missing capture",
				},
				{
					src: "/tmp/image-grid/too-large-raw-export.png",
					label: "Oversized raw capture export",
				},
				{
					src: "/tmp/image-grid/unreadable-corrupt.png",
					label: "Corrupted scan",
				},
			],
		};
	}
	return {
		intro:
			"Compared the checkout flow before and after the responsive layout pass across desktop and mobile viewports:",
		outro:
			"Portrait screenshots letterbox cleanly into the 16:10 wells, and the desktop and ultrawide captures share their row height.",
		columns: 2,
		width: 820,
		images: [
			{ src: "/tmp/image-grid/before-desktop.svg", label: "Before · Desktop" },
			{ src: "/tmp/image-grid/after-desktop.svg", label: "After · Desktop" },
			{ src: "/tmp/image-grid/before-mobile.svg", label: "Before · Mobile" },
			{ src: "/tmp/image-grid/after-mobile.svg", label: "After · Mobile" },
			{
				src: "/tmp/image-grid/before-ultrawide.svg",
				label: "Before · Ultrawide",
			},
			{
				src: "/tmp/image-grid/after-ultrawide.svg",
				label: "After · Ultrawide",
			},
		],
	};
}

const STORY_ID = "image-grid-story-row";
const CONVERSATION_ID = "image-grid-story-local";
const REMOTE_CONVERSATION_ID = "image-grid-story-remote";

function GridStoryFixture({
	scenario,
	widthOverride,
	remote = false,
}: {
	scenario: Scenario;
	widthOverride?: number;
	remote?: boolean;
	theme?: string;
	glass?: string;
}) {
	const containerRef = useRef<HTMLDivElement>(null);
	const config = configFor(scenario);
	const width = widthOverride ?? config.width;
	const conversationId = remote ? REMOTE_CONVERSATION_ID : CONVERSATION_ID;
	const transcript = useMemo(() => {
		const title =
			scenario === "gallery"
				? "Viewport gallery"
				: scenario === "narrow"
					? "Narrow comparison"
					: scenario === "single"
						? "Single capture"
						: scenario === "unavailableMixed"
							? "Capture availability"
							: "Checkout before and after";
		const fallback = fallbackMarkdown(title, config.images);
		const text = `${config.intro}\n\n${fallback}\n\n${config.outro}`;
		const offset = config.intro.length + 2;
		return applyHistoryPage(EMPTY_TRANSCRIPT, {
			entries: [
				{
					id: STORY_ID,
					type: "message",
					ts: 1700000000,
					payload: {
						id: STORY_ID,
						role: "assistant",
						content: [{ type: "text", text }],
					},
				},
			],
			has_more: false,
			cursor_missing: false,
			inline_ui: {
				version: 1,
				messages: {
					[STORY_ID]: {
						version: 1,
						text,
						widgets: [
							{
								offset,
								span: fallback.length,
								payload: {
									type: "image_grid",
									title,
									columns: config.columns,
									images: config.images,
								},
							},
						],
					},
				},
			},
		});
	}, [scenario, config.intro, config.outro, config.columns, config.images]);

	return (
		<main
			data-glass-region="canvas-backing"
			data-image-grid-story={scenario}
			ref={containerRef}
			className="min-h-screen bg-canvas p-6"
		>
			<div
				data-glass-region="canvas"
				className="mx-auto bg-canvas"
				style={{ width, maxWidth: "100%" }}
			>
				<CanonicalTranscript
					transcript={transcript}
					frontend={null}
					gate={null}
					waiting={false}
					starting={false}
					loadingOlder={false}
					onLoadOlder={async () => true}
					containerRef={containerRef}
					isSmallView={width < 480}
					status="live"
					failure={null}
					awaitingHydration={false}
					onReconnect={() => {}}
					conversationId={conversationId}
				/>
			</div>
		</main>
	);
}

const meta = {
	title: "Chat/Inline image grid",
	component: GridStoryFixture,
	parameters: { layout: "fullscreen" },
	// Declared defaults keep Storybook's URL-arg filter from dropping ?args=theme:…
	args: { theme: "localOperatorDark", glass: "off" },
	// CanonicalTranscript derives localImages from the session placement store
	// (`conversationPlacementKnown && !conversationRemote`): declare the story
	// conversations local/remote per fixture. Seeding in a loader (before the
	// first story render) rather than at module import avoids clobbering other
	// conversation placement facts or racing another story's store state.
	loaders: [
		() => {
			useCanonicalSessionsStore.setState((state) => ({
				placementFacts: {
					...state.placementFacts,
					[CONVERSATION_ID]: {
						locality: "local",
						owner_device: "local",
						at: 1,
					},
					[REMOTE_CONVERSATION_ID]: {
						locality: "remote",
						owner_device: "story-peer-device",
						at: 1,
					},
				},
			}));
		},
	],
} satisfies Meta<typeof GridStoryFixture>;
export default meta;
type Story = StoryObj<typeof meta>;

export const BeforeAfter: Story = {
	args: { scenario: "beforeAfter" },
};

export const GalleryThreeColumn: Story = {
	args: { scenario: "gallery" },
};

export const NarrowPane: Story = {
	args: { scenario: "narrow", widthOverride: 340 },
};

export const SingleImage: Story = {
	args: { scenario: "single", widthOverride: 820 },
};

export const UnavailableNarrow: Story = {
	args: { scenario: "unavailableMixed", widthOverride: 240 },
};

export const UnavailableWide: Story = {
	args: { scenario: "unavailableMixed", widthOverride: 900 },
};

export const UnavailableRemote: Story = {
	args: { scenario: "unavailableMixed", widthOverride: 900, remote: true },
};

export const LightboxSingleOpen: Story = {
	args: { scenario: "single", widthOverride: 820 },
	play: async ({ canvasElement }) => {
		await waitFor(() => {
			const imgs = canvasElement.querySelectorAll(
				'figure[data-grid-tile] img[src^="blob:"]',
			);
			if (imgs.length !== 1) {
				throw new Error(`expected 1 loaded grid image, saw ${imgs.length}`);
			}
		});
		const button = canvasElement.querySelector<HTMLButtonElement>(
			"figure[data-grid-tile] button",
		);
		button?.click();
		await waitFor(() => {
			const viewer = document.querySelector(
				"[data-image-grid-lightbox] [data-image-viewport] img",
			);
			if (!viewer) throw new Error("lightbox image not mounted yet");
		});
	},
};

export const LightboxOpen: Story = {
	args: { scenario: "beforeAfter", widthOverride: 820 },
	play: async ({ canvasElement }) => {
		// Wait until the IPC-backed blob URLs have painted real `<img>` elements.
		await waitFor(() => {
			const imgs = canvasElement.querySelectorAll(
				'figure[data-grid-tile] img[src^="blob:"]',
			);
			if (imgs.length !== 6) {
				throw new Error(`expected 6 loaded grid images, saw ${imgs.length}`);
			}
		});
		const tiles = canvasElement.querySelectorAll("figure[data-grid-tile]");
		const thirdButton = tiles[2]?.querySelector("button");
		thirdButton?.click();
		await waitFor(() => {
			const viewer = document.querySelector(
				"[data-image-grid-lightbox] [data-image-viewport] img",
			);
			if (!viewer) throw new Error("lightbox image not mounted yet");
		});
	},
};
