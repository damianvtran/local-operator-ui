import { t } from "@shared/i18n";
import { useI18nLocale } from "@shared/i18n/use-locale";
/**
 * @file radient-account-section.tsx
 * @description
 * Body of the Radient account settings section: sign-in prompt when signed out,
 * account details and a sign-out action when signed in. The heading, icon and
 * tour tag belong to the section wrapper the settings page renders around this.
 */

import { GuardSettingsSection } from "@features/guard/guard-settings-section";
import { PhonePairingSettings } from "@features/phone-pairing/paired-phones-section";
import { PhoneAccessBlock } from "@features/providers/phone-access-block";
import { subscribeUrlFor } from "@features/team-bridge-trial/team-bridge-trial-model";
import { DesktopControlError } from "@shared/api/local-operator/desktop-api";
import type { AccountVerification } from "@shared/api/radient";
import { RadientAuthButtons } from "@shared/components/auth";
import { Spinner } from "@shared/components/common/spinner";
import { Badge, Button } from "@shared/components/ui";
import { useRadientAuth } from "@shared/hooks";
import { useRadientPricesQuery } from "@shared/hooks/use-radient-prices-query";
import { isRadientAccountFailure } from "@shared/hooks/use-radient-user-query";
import { useUserStore } from "@shared/store/user-store";
import { formatCalendarDate } from "@shared/utils/date-utils";
import {
	RADIENT_VERIFY_URL,
	consoleUrl,
	freeCreditsText,
	openConsolePage,
	verifyCopy,
} from "@shared/utils/radient-account-copy";
import { Info, LogOut } from "lucide-react";
import { type FC, useCallback } from "react";
import { isOrgMfaRefusalCode } from "../../../../../shared/radient-org-mfa";
import { CloudDefaultsSettings } from "../../remote-compute/cloud-defaults-settings";
import { AccountProfileSection } from "./account-profile-section";
import { InfoGrid, InfoItem } from "./settings-section";

type RadientAccountSectionProps = {
	onAfterCredentialUpdate?: () => void;
};

/**
 * The signup-grant reminder: shown only while the account's email is unverified,
 * and only when the backend reports a verification block at all.
 *
 * WHY THE SECTION OWNS THIS AND NOT A BANNER. The grant is account state and
 * this is the account's own surface; the lifecycle arms say different things
 * (waiting on an inbox vs asking for a new link), which is why one sentence
 * cannot carry both. The amount is the backend's captured `grant_amount` when
 * present, else the advertised default from the prices endpoint - a fallback
 * rather than a source, because the prices value is the constant new accounts
 * are advertised, while the captured amount is what will actually be added.
 *
 * The CTA opens the console's verification page through the preload bridge
 * (`window.api.openExternal`, the same call `use-low-credits-dialog` makes),
 * with the browser fallback for Storybook and any non-Electron host.
 */
const VerifyToClaimCallout: FC<{ verification: AccountVerification }> = ({
	verification,
}) => {
	useI18nLocale();
	const { prices } = useRadientPricesQuery();
	const amount = verification.grant_amount ?? prices?.default_new_credits;
	const { sentence, action } = verifyCopy(
		verification.signup_grant,
		freeCreditsText(amount),
	);
	const claimUrl = consoleUrl(verification.claim_url, RADIENT_VERIFY_URL);

	return (
		<div className="mt-8 flex items-start gap-3 rounded-sm border border-hairline bg-surface p-3">
			<Info
				className="mt-0.5 size-4 shrink-0 text-ink-muted"
				aria-hidden="true"
			/>
			<div className="flex min-w-0 flex-col items-start gap-2">
				<p className="text-body-sm text-ink">{sentence}</p>
				<Button
					variant="secondary"
					size="sm"
					onClick={() => openConsolePage(claimUrl)}
				>
					{action}
				</Button>
			</div>
		</div>
	);
};

export const RadientAccountSection: FC<RadientAccountSectionProps> = ({
	onAfterCredentialUpdate,
}) => {
	useI18nLocale();
	const { isAuthenticated, user, isLoading, accountRead, error, signOut } =
		useRadientAuth();
	const isSigningOut = useUserStore((state) => state.isSigningOut);

	const handleSignOut = useCallback(async () => {
		try {
			await signOut();
		} catch (err) {
			console.error("Error signing out:", err);
		}
	}, [signOut]);

	// Not memoized: these bodies call t(), and a memo keyed on data alone would keep the
	// previous language after a live switch (useI18nLocale re-renders but cannot bust it).
	const accountInfoSection = (() => {
		if (!isAuthenticated || !user?.radientUser) return null;

		const { account, identity, verification } = user.radientUser;
		const showVerifyCallout =
			verification != null &&
			!verification.email_verified &&
			verification.signup_grant !== "claimed";

		return (
			<>
				<div className="mb-8">
					<AccountProfileSection />
				</div>
				<InfoGrid>
					<InfoItem
						label={t("ui.settings.account.radient_account_section.status")}
						value={
							<span className="inline-flex items-center gap-2">
								{t("ui.settings.account.radient_account_section.connected")}
								{/* The status string arrives lowercase from the API. */}
								<Badge variant="success" className="capitalize">
									{account.status}
								</Badge>
							</span>
						}
					/>
					<InfoItem
						label={t("ui.settings.account.radient_account_section.name")}
						value={
							account.name ||
							t("ui.settings.account.radient_account_section.not_provided")
						}
					/>
					<InfoItem
						label={t("ui.settings.account.radient_account_section.email")}
						value={account.email}
					/>
					{/* Identifiers are machine voice, so they take the mono step. */}
					<InfoItem
						label={t("ui.settings.account.radient_account_section.account_id")}
						value={<span className="text-mono-sm">{account.id}</span>}
					/>
					<InfoItem
						label={t("ui.settings.account.radient_account_section.tenant_id")}
						value={<span className="text-mono-sm">{account.tenant_id}</span>}
					/>
					<InfoItem
						label={t("ui.settings.account.radient_account_section.provider")}
						value={<span className="capitalize">{identity.provider}</span>}
					/>
					<InfoItem
						label={t("ui.settings.account.radient_account_section.created")}
						value={formatCalendarDate(account.created_at)}
					/>
				</InfoGrid>

				{/*
				 * The reminder sits between the details and the sign-out action:
				 * it is about the account just described above it, and the sign-out
				 * block ends the section the same way it always did.
				 */}
				{showVerifyCallout && verification ? (
					<VerifyToClaimCallout verification={verification} />
				) : null}

				{/*
				 * PHONE ACCESS, the same single block the Radient provider panel mounts.
				 * Signed in here by construction, but this section has no sign-in control
				 * while signed in, so it is the mount that offers the (existing) sign-in
				 * when the backend says the tunnel's own login needs one. Hidden, with no
				 * request sent, unless the backend advertises `tunnel_setup`.
				 */}
				<div className="mt-8">
					<PhoneAccessBlock
						offerSignIn
						diagnostics
						searchRow="radient.phone-access"
					/>
				</div>

				{/*
				 * Turn on phone approvals, then the phones paired by approval (pairing
				 * design v2 §4.2). Beside the block above because it is the same
				 * subject - what a phone can do with this computer - and absent (no
				 * element, no spacing, no request) unless the backend advertises it.
				 */}
				<PhonePairingSettings className="mt-6" />

				{/*
				 * RADIENT GUARD (Team-plan guardrail analytics): the member's own consent
				 * prompt, status, Stop sharing and the non-Team card. It is the desktop's
				 * `/guard` screen and draws nothing on a backend that predates
				 * `features.guard` unless a consent card is waiting. Placed with the
				 * account's other "what does this computer do for others" blocks, above the
				 * plan line and sign-out, because it is account state, not a sign-in action.
				 */}
				{/* The section carries its own top margin, so a section that draws nothing leaves no gap (design D2). */}
				<GuardSettingsSection />

				{/*
				 * THE ONE PLACE THE TEAM PLAN IS DESCRIBED OUTSIDE A GATE (onboarding
				 * audit U8). Every gated surface names the plan where the reader hits
				 * it; this is the single line that lists what the plan covers, for a
				 * reader who went looking in their own account. One sentence and one
				 * link at the section's body ink: no card, no badge, no accent fill,
				 * so it reads as account information rather than a promotion.
				 *
				 * The sentence lists only what this app itself gates on the plan
				 * (Team Bridge, and agents and teams shared inside an organization).
				 * Anything else the plan includes is the console page's to say.
				 */}
				<p
					className="mt-8 text-body-sm text-ink-muted"
					data-testid="radient-team-plan-line"
				>
					{t("ui.settings.account.radient_account_section.team_plan_line")}{" "}
					<Button
						variant="link"
						size="sm"
						onClick={() => openConsolePage(subscribeUrlFor(account.tenant_id))}
					>
						{t("ui.teamBridge.plan.see_plan")}
					</Button>
				</p>

				{/*
				 * A section-tier gap replaces the rule that used to sit here: the
				 * details are a grid and this is a sentence plus a button, so the
				 * space already says they are different things.
				 */}
				<CloudDefaultsSettings />

				<div className="mt-8">
					<p className="text-body-sm text-ink-muted">
						{t(
							"ui.settings.account.radient_account_section.need_to_sign_out_or_switch_accounts",
						)}
					</p>
					<Button variant="danger" className="mt-3" onClick={handleSignOut}>
						<LogOut />
						{t(
							"ui.settings.account.radient_account_section.sign_out_from_radient",
						)}
					</Button>
				</div>
			</>
		);
	})();

	/*
	 * The section's opening sentence, which is the only place this section says
	 * anything about a failed read.
	 *
	 * WHY NOT A SECOND WARNING. One fault used to render two `warning` alerts with
	 * two Retry buttons 3173px apart, and - 16px above this paragraph - the
	 * section's own claim ("Radient refused the account this app is signed in
	 * with") directly above the ordinary signed-out sentence, two opposite
	 * statements in one viewport with nothing saying which to believe (design
	 * round 1, D1, which decided: one alert, and that one in the settings page
	 * where the placeholder data is visible, with its Retry). So the sentence here
	 * is STATE-DEPENDENT rather than additional: the section renders the ordinary
	 * signed-out sentence, or what the failed read means for it, never both, and
	 * its remedy - the sign-in control directly below - stays where it is.
	 *
	 * WHY THE REFUSAL IS ITS OWN SENTENCE, and only for the class that carries
	 * it: a sentence about the ACCOUNT's credential is only true when the backend
	 * said so (`radient_credential_refused`). Every other failure keeps to what
	 * was observed, because a bare 401/403 on this read also means this app's own
	 * bearer was refused - whose remedy is a restart or a re-pair, not a new
	 * Radient sign-in - and only the typed code separates the two. The
	 * classification is the settings page's own (`accountRead`), so the two
	 * surfaces cannot read one answer differently.
	 *
	 * WHY NOT THE RAW MESSAGE, which is what used to render here ("Error checking
	 * account status: Get radient.request request failed: 401"): it names a
	 * transport verb and an HTTP integer, and neither changes what the person
	 * does next - the rule `backend-error.ts` records for the same mistake on the
	 * settings surface.
	 */
	const orgMfaErrorMessage =
		error instanceof DesktopControlError &&
		isOrgMfaRefusalCode(error.code) &&
		error.message.trim()
			? error.message.trim()
			: null;

	const signInLead = (() => {
		if (accountRead === "refused") {
			if (orgMfaErrorMessage) return orgMfaErrorMessage;
			return t(
				"ui.settings.account.radient_account_section.radient_refused_the_sign_in_this_app_is_holding_so_your_account_d",
			);
		}
		if (isRadientAccountFailure(accountRead)) {
			return t(
				"ui.settings.account.radient_account_section.your_radient_account_could_not_be_read_so_this_app_cannot_show_yo",
			);
		}
		return t(
			"ui.settings.account.radient_account_section.you_are_not_currently_signed_in_to_radient",
		);
	})();

	const signInSection = (() => {
		if (isAuthenticated && user) return null;

		return (
			<div>
				<p className="break-words [overflow-wrap:anywhere] text-body-sm text-ink-muted">
					{accountRead === "refused" && orgMfaErrorMessage ? (
						orgMfaErrorMessage
					) : (
						<>
							{signInLead}{" "}
							{t(
								"ui.settings.account.radient_account_section.sign_in_to_access_your_account_details_or_sign_up_to_get_free_cre",
							)}
						</>
					)}
				</p>
				<div className="mt-6">
					<RadientAuthButtons
						titleText=""
						onAfterCredentialUpdate={onAfterCredentialUpdate}
						descriptionText=""
						onSignInSuccess={() => {
							// Nothing to do here: the refresh of models and credentials
							// already runs through onAfterCredentialUpdate.
						}}
					/>
				</div>
			</div>
		);
	})();

	if (isLoading || isSigningOut) {
		return (
			<div className="flex min-h-36 flex-col items-center justify-center gap-3">
				<Spinner
					size="lg"
					label={t(
						"ui.settings.account.radient_account_section.loading_account",
					)}
				/>
				{/*
				 * A caption as well as the ring, in the app's one register for "not
				 * authoritative yet" (`branding.md` section 8: `text-meta text-ink-dim`,
				 * sentence case, no spinner of its own, no icon, no border). The
				 * Spinner's label is `sr-only` by its own contract, so without this a
				 * sighted reader got a bare ring, indefinitely, in a 144px box - the
				 * same ambiguity the page above answers after 4s with a visible
				 * caption, and this is a smaller scope than that one: one query with a
				 * bounded resolution, and the reader already has the page's own
				 * sentence above for the page-wide case. From the first painted frame
				 * rather than on a deadline, because the question here ("whose account
				 * is this?") is open from the first frame, not only after 4s.
				 *
				 * Not rendered while SIGNING OUT: that is not a read in flight, and the
				 * caption would name the wrong state.
				 *
				 * AND ITS WORDS BELONG TO THIS SCOPE (review round 2, m2). The profile
				 * fields two screens above carry the page's own sentence for the same
				 * read ("Checking your Radient account…", design round 1, D2), and two
				 * IDENTICAL sentences for one read is one fault stated twice - the
				 * property D1 decided. This caption says what this box is waiting for;
				 * the page's says what the read means for the fields beside it.
				 */}
				{!isSigningOut && (
					<p className="text-meta text-ink-dim">
						{t(
							"ui.settings.account.radient_account_section.loading_your_radient_account_details",
						)}
					</p>
				)}
			</div>
		);
	}

	if (isAuthenticated && user?.radientUser) {
		return accountInfoSection;
	}

	/*
	 * Not loading and not signed in (or the account payload is missing): the
	 * sign-in prompt, whose opening sentence is what this section says about a
	 * failed read. No alert and no second Retry here by design (D1): one fault
	 * gets one explanation, and it is the settings page's, where the placeholder
	 * data that lies to the reader is on screen with a retry beside it.
	 */
	return <div className="flex flex-col gap-4">{signInSection}</div>;
};
