/**
 * The credential-transfer sign-in band, in place and in every state.
 *
 * WHY FRAMES AND NOT ONLY THE TEST. The claims a review has to see are register
 * and placement: a quiet info band at the top of the Team Bridge reading column
 * (the slot the default-on notice uses), one primary action on its trailing
 * edge, no dismiss, and a band that keeps its shape from a 390px column to a
 * wide one while its label changes under the member's own press.
 *
 * `In page` frames mount the REAL `TeamBridgeTransferSigninBanner` inside the
 * real `TeamBridgePageView` with a status read saying `signin_required`, over a
 * stub sign-in transport (the browser step cannot run in a frame). The state
 * frames render the band's view directly, because `finishing` and the
 * post-sign-in states are moments of a running flow no story can arrange.
 *
 * No English furniture copy: every sentence here is product copy, so a non-en
 * capture contains only translated text.
 */

import { resetSignInSessions } from "@features/providers/sign-in-sessions";
import { t } from "@shared/i18n";
import type { Meta, StoryObj } from "@storybook/react";
import { expect, userEvent, within } from "@storybook/test";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { type ReactNode, useState } from "react";
import statusFixture from "../../../../../../scripts/fixtures/agent-messages-status.json";
import {
	type AgentMessagesStatus,
	agentMessagesStatusSchema,
} from "../../../../../shared/agent-messages-contract";
import { TeamBridgePageView } from "../team-bridge-page";
import pageMeta from "../team-bridge-page.stories";
import {
	TeamBridgeTransferSigninBanner,
	TransferSigninBannerView,
	type TransferSigninBannerViewProps,
	type TransferSigninDeps,
} from "./transfer-signin-banner";

const signinRequired: AgentMessagesStatus = agentMessagesStatusSchema.parse({
	...statusFixture,
	transfer: { state: "signin_required" },
});

/**
 * A sign-in transport whose browser never answers: the flow starts and waits,
 * which is exactly the state a member sees after pressing Sign in.
 */
const waitingDeps = (): TransferSigninDeps => {
	const operation = {
		id: "story-op",
		provider: "radient",
		state: "waiting" as const,
		message: "",
		auth_url: "https://example.invalid/authorize",
		instructions: null,
		input_required: false,
		prompt_id: null,
		expires_in: 600,
	};
	return {
		start: async () => operation,
		read: async () => operation,
		cancel: async () => ({}),
		open: async () => {},
		poll: () => () => {},
	};
};

function InPage({ width }: { width?: number }) {
	const [client] = useState(() => {
		// The sign-in session registry is module-level; a previous frame's flow
		// must not leak into this one.
		resetSignInSessions();
		return new QueryClient({
			defaultOptions: { queries: { retry: false, gcTime: 0 } },
		});
	});
	return (
		<QueryClientProvider client={client}>
			<div
				className="flex h-dvh flex-col"
				style={width ? { width } : undefined}
			>
				<TeamBridgePageView
					{...pageMeta.args}
					notice={
						<TeamBridgeTransferSigninBanner
							status={signinRequired}
							deps={waitingDeps}
						/>
					}
				/>
			</div>
		</QueryClientProvider>
	);
}

/** The reading column's ground, at a chosen width, with the band at its top. */
const Stage = ({
	width,
	children,
}: {
	width?: number;
	children: ReactNode;
}) => (
	<div
		className="flex h-dvh flex-col bg-canvas pt-4"
		style={width ? { width } : undefined}
	>
		{children}
		<div className="flex min-h-0 grow" />
	</div>
);

const noop = () => {};
const view = (
	state: TransferSigninBannerViewProps["view"],
	width?: number,
): StoryObj => ({
	render: () => (
		<Stage width={width}>
			<TransferSigninBannerView
				view={state}
				onSignIn={noop}
				onCancel={noop}
				onReopen={noop}
			/>
		</Stage>
	),
});

const meta: Meta = {
	title: "Team Bridge/Transfer sign-in",
	parameters: { layout: "fullscreen" },
};
export default meta;

export const InPageOffer: StoryObj = {
	name: "In page, offer",
	render: () => <InPage />,
};

export const InPageOfferNarrow: StoryObj = {
	name: "In page, offer, 900px window",
	render: () => <InPage width={900} />,
};

/** The member's own press, through the real container and a waiting browser. */
export const InPageSigningIn: StoryObj = {
	name: "In page, signing in",
	render: () => <InPage />,
	play: async ({ canvasElement }) => {
		const canvas = within(canvasElement);
		const band = await canvas.findByRole("region", {
			name: t("ui.teamBridge.vault.transfer_signin.label"),
		});
		const button = within(band).getByRole("button", {
			name: t("ui.teamBridge.vault.transfer_signin.sign_in"),
		});
		await userEvent.click(button);
		await expect(
			await within(band).findByRole("button", {
				name: t("ui.teamBridge.vault.transfer_signin.signing_in"),
			}),
		).toHaveAttribute("aria-disabled", "true");
	},
};

const idle = { kind: "idle", failure: null, notCleared: false } as const;
export const Offer = view(idle);
export const OfferNarrow = { ...view(idle, 390), name: "Offer, 390px column" };
export const SigningIn = view({ kind: "signing_in", openFailed: false });
export const SigningInNarrow = {
	...view({ kind: "signing_in", openFailed: false }, 390),
	name: "Signing in, 390px column",
};
export const BrowserDidNotOpen = view({ kind: "signing_in", openFailed: true });
export const BrowserDidNotOpenNarrow = {
	...view({ kind: "signing_in", openFailed: true }, 390),
	name: "Browser did not open, 390px column",
};
export const Finishing = view({ kind: "finishing" });
export const NotCleared = view({
	kind: "idle",
	failure: null,
	notCleared: true,
});
export const Failed = view({
	kind: "idle",
	// A flow-terminal sentence, rendered verbatim as every sign-in surface does.
	failure: t("ui.providers.sign_in.expired_gone"),
	notCleared: false,
});
