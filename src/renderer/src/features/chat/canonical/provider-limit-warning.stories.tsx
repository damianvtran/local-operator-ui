/**
 * Account-limit warnings rendered by the production CanonicalTranscript.
 * Fixtures pass through the real reducer so these stories cover the same
 * metadata validation and incident-head matching as live and reloaded rows.
 */

import type { Meta, StoryObj } from "@storybook/react";
import { useRef } from "react";
import "../../../styles/index.css";
import { CanonicalTranscript } from "./canonical-transcript";
import {
	EMPTY_TRANSCRIPT,
	type ProviderLimitEvidence,
	type TranscriptState,
	applyHistoryPage,
} from "./transcript-reducer";

const OBSERVED_AT = 1_760_000_000_000;

const evidence = (
	overrides: Partial<ProviderLimitEvidence> = {},
): ProviderLimitEvidence => ({
	version: 1,
	provider: "deepseek",
	model_id: "deepseek-chat",
	brand: "DeepSeek",
	state: "depleted",
	kind: "balance",
	resets_at_ms: null,
	observed_at_ms: OBSERVED_AT,
	evidence_at_ms: OBSERVED_AT,
	source: "incident",
	...overrides,
});

const warningState = ({
	id,
	category = "rate-limit",
	provider = "deepseek/deepseek-chat",
	raw = "rate limit or quota exceeded (HTTP 429)",
	providerLimit,
}: {
	id: string;
	category?: string;
	provider?: string;
	raw?: string;
	providerLimit?: ProviderLimitEvidence;
}): TranscriptState =>
	applyHistoryPage(EMPTY_TRANSCRIPT, {
		entries: [
			{
				id,
				ts: OBSERVED_AT / 1000,
				type: "message",
				payload: {
					kind: "custom",
					custom_type: "session_incident",
					details: {
						text: `[session incident (${provider})] ${category}: ${raw}`,
						raw,
						...(providerLimit ? { provider_limit: providerLimit } : {}),
					},
				},
			},
		],
		has_more: false,
		cursor_missing: false,
	});

const Frame = ({
	transcript,
	height = 280,
}: {
	transcript: TranscriptState;
	height?: number;
}) => {
	const containerRef = useRef<HTMLDivElement>(null);
	return (
		<div className="overflow-y-auto p-6" style={{ height }} ref={containerRef}>
			<CanonicalTranscript
				transcript={transcript}
				gate={null}
				waiting={false}
				starting={false}
				loadingOlder={false}
				onLoadOlder={async () => true}
				containerRef={containerRef}
				isSmallView={false}
				status="live"
				failure={null}
				awaitingHydration={false}
				onReconnect={() => {}}
			/>
		</div>
	);
};

const meta: Meta = {
	title: "Chat/Canonical provider limit warnings",
	parameters: { layout: "fullscreen" },
};
export default meta;

type Story = StoryObj;

export const SubscriptionLimitWithReset: Story = {
	render: () => (
		<Frame
			transcript={warningState({
				id: "story-subscription-reset",
				providerLimit: evidence({
					kind: "subscription",
					state: "limit_reached",
					resets_at_ms: Date.now() + 59 * 60_000,
				}),
			})}
		/>
	),
};

export const SubscriptionLimitWithoutReset: Story = {
	render: () => (
		<Frame
			transcript={warningState({
				id: "story-subscription-no-reset",
				providerLimit: evidence({
					kind: "subscription",
					state: "depleted",
				}),
			})}
		/>
	),
};

export const DeepSeekBalance: Story = {
	render: () => (
		<Frame
			transcript={warningState({
				id: "story-deepseek-balance",
				providerLimit: evidence(),
			})}
		/>
	),
};

export const PlainThrottleFallback: Story = {
	render: () => (
		<Frame transcript={warningState({ id: "story-plain-throttle" })} />
	),
};

export const LegacyUncertainQuota: Story = {
	render: () => (
		<Frame
			transcript={warningState({
				id: "story-legacy-quota",
				raw: "You exceeded your current quota.",
			})}
		/>
	),
};
