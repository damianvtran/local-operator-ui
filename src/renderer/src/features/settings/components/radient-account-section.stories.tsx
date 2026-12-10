/**
 * Settings -> Radient account, in the states the signup grant can be in.
 *
 * WHAT THESE FRAMES ARE FOR. The verify-to-claim line is a PROMPT, and a prompt
 * is judged by what it says and by when it is ABSENT. The account read carries
 * an optional `verification` block (Radient's own Turnstile-gated claim state,
 * never the OAuth identity's), and the three states it drives are:
 *
 *  - `verify-pending`: unclaimed, waiting on the inbox - the callout, with the
 *    amount from the backend's own capture;
 *  - `verify-expired`: the link is dead, so the copy points at asking for a new
 *    one;
 *  - `claimed`: nothing at all. This frame is the ABSENCE, which is also what a
 *    backend that predates the field renders - which is why `verification` is
 *    optional end to end and its absence is photographed rather than described.
 *
 * The section is the PRODUCT's, wrapped in the same `SettingsSection` header
 * the settings page gives it, so the frame is the page's own arrangement.
 *
 * The desktop transport is stubbed the way `backend-settings.stories.tsx` stubs
 * it (`window.api.desktop.request`, the bridge `desktop-api.desktopRequest`
 * prefers): without it every frame would photograph a transport error.
 */

import { RadientAccountSection } from "@features/settings/components/radient-account-section";
import { SettingsSection } from "@features/settings/components/settings-section";
import type { Meta, StoryObj } from "@storybook/react";
import type { FC } from "react";
import "../../../styles/index.css";

type BridgeRequest = {
	op?: string;
	control?: { operation?: string };
	expected_account_id?: string;
	tenant_id?: string;
};
type DesktopResponse = { status: number; body: unknown };

type GrantState = "pending" | "expired" | "none" | "claimed";
type VaultFixture = "paid" | "multiple" | "paused" | "old-core";
const PAID = {
	tenant_id: "957b902e-bc3b-4e74-a992-2a33d3b3165f",
	name: "Northwind",
};
const TRIAL = {
	tenant_id: "8a240760-866c-48bc-bbd6-2e254800f14d",
	name: "Contoso",
};
type MediaRequest = { op?: string; expectedAccountId?: string };
type MediaResponse = { status: number; kind: "json"; body: unknown };

const ACCOUNT = {
	id: "acc_storybook_verify",
	tenant_id: "ten_storybook_verify",
	email: "verify@example.test",
	name: "Verification Fixture",
	role: "owner",
	status: "active",
	created_at: "2026-01-02T03:04:05Z",
	updated_at: "2026-01-02T03:04:05Z",
};

const IDENTITY = {
	email: "verify@example.test",
	provider: "google",
	provider_id: "google-verify-fixture",
};

/**
 * The account payload for one grant state, as the backend reports it.
 *
 * The amounts are the constants the flow promises ($5.00 captured at issue),
 * shaped exactly like `desktop_radient.py` forwards them - the desktop envelope
 * around the upstream `{msg, result}` one - so a frame that renders an amount
 * is rendering the transport's own path rather than a convenience object.
 */
const accountBody = (grant: GrantState) => ({
	status: 200,
	body: {
		result: {
			data: {
				msg: "ok",
				result: {
					account: ACCOUNT,
					identity: IDENTITY,
					verification: {
						email_verified: grant === "claimed",
						signup_grant: grant,
						/*
						 * The frozen contract attaches `grant_amount` only to the pending and
						 * expired arms - there is no grant to price on `none` - so the
						 * fixture must not hand one over (UX round 1, U1).
						 */
						grant_amount: grant === "none" ? undefined : 5,
						claim_url: "https://console.radienthq.com/dashboard/verification",
					},
				},
			},
		},
	},
});

let bridge: ((request: BridgeRequest) => Promise<DesktopResponse>) | null =
	null;
/** Whether the daemon advertises `account_profile` (the human editor). */
let profileEnabled = false;

/**
 * The human profile read, for the `account_profile` frame (design round 1 on
 * #1593, D5). Same account id as `ACCOUNT`, so the editor's owner check and
 * the authority settled by the account read agree; the scope is the opaque
 * 64-hex token the relay returns. No photo, so the frame shows the initial and
 * "Choose photo" without needing an image request.
 */
const profileBody = (): MediaResponse => ({
	status: 200,
	kind: "json",
	body: {
		result: {
			scope: "c".repeat(64),
			profile: {
				account_id: ACCOUNT.id,
				display_label: ACCOUNT.name,
				display_name: ACCOUNT.name,
				title: "Operations lead",
				description: "Keeps the agents pointed at the right problems.",
				timezone: "America/Los_Angeles",
			},
		},
	},
});

const installBridge = (grant: GrantState, vault: VaultFixture) => {
	const ok = (result: unknown): DesktopResponse => ({
		status: 200,
		body: { result },
	});
	bridge = async (request) => {
		switch (request?.op) {
			case "capabilities":
				return ok({
					desktop_contract: 1,
					desktop_available: true,
					desktop_auth: "bearer",
					// `radient` is the feature gate the account read sits behind;
					// `account_profile` mounts the human profile editor above it.
					features: profileEnabled
						? { radient: 1, account_profile: 1 }
						: { radient: 1 },
				});
			case "vault.onboarding.read": {
				if (vault === "old-core" || request.expected_account_id !== ACCOUNT.id)
					break;
				const workspaces = vault === "multiple" ? [PAID, TRIAL] : [PAID];
				const tenantId =
					request.tenant_id ??
					(workspaces.length === 1 ? PAID.tenant_id : null);
				if (tenantId && !workspaces.some((row) => row.tenant_id === tenantId))
					break;
				const state =
					tenantId === null
						? "select_workspace"
						: vault === "paused"
							? "paused"
							: "enroll_required";
				return ok({
					version: 1,
					account_id: ACCOUNT.id,
					workspaces,
					tenant_id: tenantId,
					state,
					setup:
						state === "enroll_required"
							? "identity_binding_unavailable"
							: "not_applicable",
				});
			}
			case "radient.request":
				if (request?.control?.operation === "account")
					return accountBody(grant);
				if (request?.control?.operation === "prices")
					return ok({
						data: {
							msg: "ok",
							result: {
								default_new_credits: 5,
								default_registration_credits: 25,
							},
						},
					});
				break;
			default:
				break;
		}
		return {
			status: 404,
			body: { detail: { code: "not_implemented", message: request?.op } },
		};
	};
};

if (typeof window !== "undefined") {
	const page = window as unknown as {
		api?: {
			desktop?: { request: (r: BridgeRequest) => Promise<DesktopResponse> };
		};
	};
	const api = page.api ?? {};
	page.api = api;
	api.desktop = {
		request: (request: BridgeRequest) => {
			if (!bridge) throw new Error("no bridge installed for this story");
			return bridge(request);
		},
		// The profile editor reads through the media channel, not `request`.
		media: async (request: MediaRequest): Promise<MediaResponse> => {
			if (
				request?.op === "account.profile" &&
				request.expectedAccountId === ACCOUNT.id
			)
				return profileBody();
			return {
				status: 404,
				kind: "json",
				body: { detail: { code: "not_implemented" } },
			};
		},
	} as unknown as typeof api.desktop;
}

/**
 * The section, installed against one grant state.
 *
 * The bridge is installed as the story RENDERS rather than from an effect,
 * which is `backend-settings.stories.tsx`'s pattern: the page's query can fire
 * before a parent layout effect runs, and a delegate that throws "no bridge
 * installed" would turn that race into a transport error in the frame.
 */
const Section: FC<{
	grant: GrantState;
	profile?: boolean;
	vault?: VaultFixture;
}> = ({ grant, profile = false, vault = "old-core" }) => {
	profileEnabled = profile;
	installBridge(grant, vault);
	return (
		<div className="min-h-screen bg-canvas p-8">
			<div className="mx-auto flex w-full max-w-3xl flex-col gap-8">
				<SettingsSection
					title="Radient account"
					description="Your Radient account, Radient Pass details and credits. To use Radient models, sign in under Model providers."
				>
					<RadientAccountSection />
				</SettingsSection>
			</div>
		</div>
	);
};

const meta: Meta<{ grant: GrantState }> = {
	title: "Settings/Radient account",
	parameters: { layout: "fullscreen" },
};
export default meta;

type Story = StoryObj<{ grant: GrantState }>;

/** Unclaimed and waiting on the inbox: the callout, with the captured amount. */
export const VerifyPending: Story = {
	args: { grant: "pending" },
	render: (args) => <Section grant={args.grant} />,
};

/** The link is dead: the copy states the lapsed window and asks for a new one. */
export const VerifyExpired: Story = {
	args: { grant: "expired" },
	render: (args) => <Section grant={args.grant} />,
};

/**
 * No grant attached: the copy promises nothing and points at the console to
 * check the account (the arm U1 split out of the old expired wording).
 */
export const VerifyNone: Story = {
	args: { grant: "none" },
	render: (args) => <Section grant={args.grant} />,
};

/**
 * Claimed: nothing is rendered, even though the block is present and says so.
 * A backend that sends no `verification` block at all renders the same absence
 * (asserted in `scripts/radient-verify-callout.test.mjs`), so this frame is the
 * one absence both causes share.
 */
export const Claimed: Story = {
	args: { grant: "claimed" },
	render: (args) => <Section grant={args.grant} />,
};

/**
 * Claimed, on a daemon that advertises `account_profile`: the Personal profile
 * editor in its real home, above Status, Name and Email (design round 1 on
 * #1593, D5). This is the arrangement the editor ships in - the heading tier,
 * the gap to the account details and the editor's Display name beside the
 * account's read-only Name - which the editor-only stories cannot show.
 */
export const ClaimedWithProfile: Story = {
	args: { grant: "claimed" },
	render: (args) => <Section grant={args.grant} profile />,
};

export const VaultPaid: Story = {
	args: { grant: "claimed" },
	render: (args) => <Section grant={args.grant} vault="paid" />,
};

export const VaultMultiple: Story = {
	args: { grant: "claimed" },
	render: (args) => <Section grant={args.grant} vault="multiple" />,
};

export const VaultPaused: Story = {
	args: { grant: "claimed" },
	render: (args) => <Section grant={args.grant} vault="paused" />,
};
