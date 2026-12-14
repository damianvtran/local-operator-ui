/**
 * Onboarding Modal Component
 *
 * The first-run setup experience: a full-window stage (`OnboardingStage`) that
 * opens on the brand mark and helix, hands the helix up into the sign-in step,
 * and walks the steps `onboardingSequence` derives - sign in, default model,
 * web search (only without Radient) and Meet Aida (only when she is available).
 *
 * Provider connection is registry-backed: a stored credential in the backend
 * AuthStore is what counts as connected - not a renderer-held OAuth session.
 *
 * SETUP ENDS IN A CONVERSATION WITH AIDA (first-run onboarding, U1/A2). The
 * operator's rule: after setup the user lands INSIDE her conversation and SHE
 * speaks first. The last step's primary button is "Meet <her name>", and its
 * press is the attended wizard request (`greet`) that ensures her session and
 * arms her hidden greeting (while `useAidaFirstRunAutoGreet` handles fresh
 * installs whose provider was connected outside the wizard). Every other way
 * out (Skip, Escape, a backend without her) lands in the chat as before.
 *
 * DROP-OFF IS MEASURED (stage refresh): every step reports
 * `onboarding_step_viewed` when it becomes the visible one and
 * `onboarding_step_completed` when the user leaves it forward
 * (`onboarding-analytics.ts`).
 */

import {
	AIDA_DISABLED_CODE,
	aidaGreetFailure,
	aidaGreetHeldNotice,
	aidaOwesGreeting,
} from "@features/aida/aida-control";
import {
	markAidaGreetingRequested,
	useAidaControl,
	useAidaTarget,
} from "@features/aida/use-aida-target";
import { openConversation } from "@features/chat/open-conversation";
import { RECOMMENDED_PROVIDER_ID } from "@features/providers/provider-catalog";
import { useDefaultModel } from "@features/providers/use-provider-status";
import { openSettings } from "@features/settings/settings-dialog-store";
import {
	desktopFeatureEnabled,
	useDesktopCapabilities,
	useDesktopProviders,
} from "@shared/api/local-operator/desktop-hooks";
import {
	Alert,
	AlertDescription,
	AlertTitle,
	Button,
	Tooltip,
} from "@shared/components/ui";
import {
	hasConfiguredLocalHosting,
	hasConnectedProvider,
} from "@shared/hooks/first-time-user";
import { t } from "@shared/i18n";
import { useI18nLocale } from "@shared/i18n/use-locale";
import { cn } from "@shared/lib/utils";
import {
	OnboardingStep,
	useOnboardingStore,
} from "@shared/store/onboarding-store";
import { showInfoToast } from "@shared/utils/toast-manager";
import type { FC } from "react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useNavigate } from "react-router-dom";
import {
	type SearchChoice,
	trackOnboardingStepCompleted,
	trackOnboardingStepViewed,
} from "./onboarding-analytics";
import { OnboardingStage } from "./onboarding-dialog";
import { onboardingFooter } from "./onboarding-footer";
import { type IntroMode, useStageIntro } from "./onboarding-intro";
import {
	canNavigateToTrackStep,
	decideIncludeSearch,
	fallbackStep,
	onboardingSequence,
	radientConnected,
	showsTelemetryConsent,
} from "./onboarding-sequence";
import { OnboardingTelemetryConsent } from "./onboarding-telemetry-consent";
import {
	ConnectProviderStep,
	connectedSubscriptionBrands,
	stageConnected,
} from "./steps/connect-provider-step";
import { DefaultModelStep } from "./steps/default-model-step";
import { meetAidaCopy } from "./steps/meet-aida-step";
import { SearchApiStep } from "./steps/search-api-step";

/**
 * The name each step is read under on the progress track (its segments' accessible
 * names and tooltips). One table, so the track and the stage cannot disagree
 * about what a step is called.
 */
function trackTitle(step: OnboardingStep, aidaName: string): string {
	switch (step) {
		case OnboardingStep.CONNECT_PROVIDER:
			return t("ui.onboarding.modal.title.connect_provider");
		case OnboardingStep.DEFAULT_MODEL:
			return t("ui.onboarding.modal.title.default_model");
		case OnboardingStep.SEARCH:
			return t("ui.onboarding.modal.title.search");
		case OnboardingStep.MEET:
			return t("ui.onboarding.modal.title.meet", { name: aidaName });
		default:
			return t("ui.onboarding.modal.title.fallback");
	}
}

/**
 * Which provider a completed sign-in step reports: Radient when it is connected
 * (the recommendation is the fact worth counting), otherwise the first connected
 * cloud row. Ids only - never a label or anything typed.
 */
function connectedProviderId(
	providers: readonly { id: string; local?: boolean }[],
	isConnected: (id: string) => boolean,
	localHosting?: string | null,
): string | null {
	if (isConnected(RECOMMENDED_PROVIDER_ID)) return RECOMMENDED_PROVIDER_ID;
	return (
		providers.find((row) => isConnected(row.id))?.id ??
		(localHosting?.trim() || null)
	);
}

type OnboardingModalProps = {
	/** Whether setup is showing. */
	open: boolean;
	/**
	 * The intro's behaviour; `auto` in the product. Stories pass `hold` (the intro's
	 * final frame) or `skip` (straight to a step) so a capture is deterministic.
	 */
	introMode?: IntroMode;
};

export const OnboardingModal: FC<OnboardingModalProps> = ({
	open,
	introMode = "auto",
}) => {
	// Step children subscribe independently; they cannot refresh their parent's
	// retained title/progress elements, including while a step is unmounted.
	const locale = useI18nLocale();
	const {
		currentStep,
		setCurrentStep,
		completeModalOnboarding,
		markMeetAidaDeclined,
	} = useOnboardingStore();
	const navigate = useNavigate();
	const capabilities = useDesktopCapabilities();
	const authCapable = desktopFeatureEnabled(capabilities.data, "auth");
	const authUnavailable = !capabilities.isPending && !authCapable;
	/*
	 * Whether step 1 has done its job. Read from the census AND the configured
	 * default hosting (so a user who clicks "Use Ollama for chats" inside "Other
	 * ways to connect" unlocks Continue instead of being trapped on Step 1).
	 */
	const providers = useDesktopProviders(open && authCapable);
	const defaultModel = useDefaultModel();
	const census = providers.data ?? [];
	const localConnected = hasConfiguredLocalHosting(
		census,
		defaultModel.hosting,
	);
	const connected = hasConnectedProvider(census) || localConnected;
	const radientOn = radientConnected(census);
	/*
	 * Whether setup can end in her conversation: the capability gate (`features.aida`)
	 * AND not explicitly disabled (`enabled !== false`). Keeping Step 4 reachable
	 * on a transient status fetch failure lets the user retry or click "Meet Aida"
	 * directly rather than silently dropping her intro.
	 */
	const aidaCapable = desktopFeatureEnabled(capabilities.data, "aida", 1);
	const aida = useAidaTarget(open && aidaCapable);
	const aidaAvailable = aidaCapable && aida.data?.enabled !== false;
	/*
	 * `.trim() ||` rather than `??`: whitespace is a name the backend can hold
	 * (a rename to "   " is a string), and `??` would render "Meet " on the first
	 * screen a user ever sees (design round 1, D5). An empty or blank name falls
	 * back to the shipped default here, exactly as the sidebar's row does.
	 */
	const aidaName = aida.data?.name?.trim() || "Aida";
	/*
	 * Whether the Meet step may promise that she speaks first. Read from the same
	 * status document as the name, off the ledger's state word; a backend that
	 * predates the field returns `owed`'s behaviour rather than silence.
	 */
	const aidaOwesHello = aidaOwesGreeting(aida.data);
	const aidaControl = useAidaControl();

	/*
	 * THE SEARCH LATCH (`decideIncludeSearch` in `onboarding-sequence.ts`).
	 * Decided once the census first answers - never at mount, which happens at
	 * app start before any census exists (review round 1, R4) - then live on the
	 * first two steps, where Radient connecting legitimately removes the step,
	 * and held from the moment they leave the model step, so a Radient sign-in
	 * completed ON the search step never pulls it out from under them. Undecided
	 * reads as "include" until the census answers.
	 */
	const [searchLatch, setSearchLatch] = useState<boolean | null>(null);
	const censusLoaded = providers.isFetched;
	useEffect(() => {
		setSearchLatch((previous) =>
			decideIncludeSearch(previous, {
				step: currentStep,
				radientOn,
				censusLoaded,
			}),
		);
	}, [currentStep, radientOn, censusLoaded]);
	const includeSearch = searchLatch ?? true;

	const sequence = useMemo(
		() => onboardingSequence({ includeSearch, aidaAvailable }),
		[includeSearch, aidaAvailable],
	);

	// biome-ignore lint/correctness/useExhaustiveDependencies: locale invalidates translations resolved by trackTitle.
	const resolvedTitles = useMemo(
		() =>
			Object.fromEntries(
				sequence.map((step) => [step, trackTitle(step, aidaName)]),
			) as Record<OnboardingStep, string>,
		[sequence, aidaName, locale],
	);
	const [meeting, setMeeting] = useState(false);
	const [meetError, setMeetError] = useState<string | null>(null);
	/** Step 2 or Step 3 registers a flush/write needed on Continue. */
	const beforeContinue = useRef<(() => Promise<void>) | null>(null);
	/*
	 * And what it still needs from the user before Continue can mean anything.
	 * A step that can be walked past with nothing chosen lands the user in a chat
	 * that cannot run (QA round 1 Q3, UX U1), so the step says what is missing
	 * here and Continue is disabled for exactly as long as it is missing it.
	 */
	const [stepBlock, setStepBlock] = useState<string | null>(null);
	const registerStepBlock = useCallback((reason: string | null) => {
		setStepBlock(reason);
	}, []);
	const [stepContinuing, setContinuing] = useState(false);
	/*
	 * Busy is either half: step 2's config write, or "Meet <name>" waiting on
	 * `greet`. One flag, because the footer's rule is the same for both - the
	 * primary is disabled while its own press is in flight.
	 */
	const continuing = stepContinuing || meeting;
	const registerBeforeContinue = useCallback(
		(run: (() => Promise<void>) | null) => {
			beforeContinue.current = run;
		},
		[],
	);
	/** The search step's current answer, reported when it is completed. */
	const searchChoice = useRef<SearchChoice>("free");
	const onSearchChoice = useCallback((choice: SearchChoice) => {
		searchChoice.current = choice;
	}, []);

	/*
	 * A persisted step outside the live sequence - from an older flow, or a
	 * migrated `extras` whose search step Radient has since removed - moves to its
	 * successor (`fallbackStep`). WAITS for the facts the sequence is made of: a
	 * persisted Meet step must not be thrown back to sign-in in the instant
	 * before her status document answers.
	 */
	const sequenceSettled =
		!capabilities.isLoading && !(aidaCapable && aida.isLoading);
	useEffect(() => {
		if (!sequenceSettled) return;
		const next = fallbackStep(currentStep, sequence);
		if (next !== currentStep) setCurrentStep(next);
	}, [currentStep, sequence, sequenceSettled, setCurrentStep]);

	const [visitedSteps, setVisitedSteps] = useState<Set<OnboardingStep>>(
		new Set<OnboardingStep>(),
	);
	useEffect(() => {
		setVisitedSteps((prev) => {
			if (prev.has(currentStep)) return prev;
			const updated = new Set(prev);
			updated.add(currentStep);
			return updated;
		});
	}, [currentStep]);

	/*
	 * THE INTRO plays only when setup opens on its first step: a user resuming on
	 * step 3 is not welcomed into a sign-in they already did.
	 */
	const { phase, skipped } = useStageIntro(
		open,
		currentStep === OnboardingStep.CONNECT_PROVIDER,
		introMode,
	);

	/*
	 * `viewed` once per step the user actually SEES: not while the intro still
	 * hides the steps, and not twice for one visit.
	 */
	const lastViewed = useRef<OnboardingStep | null>(null);
	useEffect(() => {
		if (!open || phase === "intro" || !sequence.includes(currentStep)) return;
		if (lastViewed.current === currentStep) return;
		lastViewed.current = currentStep;
		trackOnboardingStepViewed(currentStep);
	}, [open, phase, currentStep, sequence]);

	/*
	 * Focus follows the step: the heading takes it after the hand-off and on
	 * every step change, so a screen reader announces where the user is and Tab
	 * starts from the top of the step. The body re-enters only on a CHANGE after
	 * the hand-off, never when the hand-off itself settles.
	 */
	const headingRef = useRef<HTMLHeadingElement>(null);
	const [animateStep, setAnimateStep] = useState(false);
	const shownStep = useRef(currentStep);
	useEffect(() => {
		if (phase !== "steps") return;
		if (shownStep.current !== currentStep) {
			shownStep.current = currentStep;
			setAnimateStep(true);
		}
		headingRef.current?.focus({ preventScroll: true });
	}, [phase, currentStep]);

	/**
	 * Leave setup and land in the chat. Used by Finish, by "Skip for now" and
	 * by Escape: all of them end setup, and the empty chat's connect card is
	 * what a user who skipped sees next (design section 6), so skipping is never
	 * a trap (UX U9).
	 */
	const finish = useCallback(() => {
		/*
		 * Only an explicit skip/dismiss ON the Meet Aida step declines proactive
		 * auto-greet for this launch. Skipping Step 1 ("Skip for now") before a
		 * provider is connected leaves `declinedMeetAida` false so Aida still
		 * reaches out once the user connects Radient, a subscription, or an API key.
		 */
		if (currentStep === OnboardingStep.MEET) {
			markMeetAidaDeclined();
		}
		completeModalOnboarding();
		navigate("/chat");
	}, [completeModalOnboarding, currentStep, markMeetAidaDeclined, navigate]);

	/**
	 * "Meet <name>": ask her to say hello, then open her conversation.
	 *
	 * ORDER: `greet` first, then the switch. The answer carries her session id
	 * (`greet` ensures it, so one call is enough), and opening before it answers
	 * would land on a conversation that may not exist yet. Setup is completed in
	 * the same press either way, so the modal closes onto wherever we land.
	 *
	 * THE GREETING ITSELF IS NOT AWAITED: it is a hidden wake whose reply streams
	 * into the conversation on its own, and the trigger never paints
	 * (`wakeIsHidden` in the transcript reducer). What the user sees is her
	 * conversation opening, then her first message arriving in it.
	 *
	 * A REFUSAL NEVER STRANDS THE USER: every failure lands in the chat with the
	 * sentence `aidaGreetFailure` composes for it (see there for the three cases).
	 */
	const meetAida = useCallback(async () => {
		setMeeting(true);
		setMeetError(null);
		try {
			const state = await aidaControl("greet");
			if (!state.session_id) {
				/*
				 * Stay on Step 4 with an actionable inline error rather than closing
				 * setup and dropping the user into `/chat`, so they can retry opening
				 * Aida or explicitly choose "Skip to chat".
				 */
				setMeetError(
					t("ui.onboarding.modal.error.aida_open_failed", { name: aidaName }),
				);
				return;
			}
			markAidaGreetingRequested(state.session_id);
			completeModalOnboarding();
			void openConversation(navigate, state.session_id);
			const notice = aidaGreetHeldNotice(state, aidaName);
			if (notice) showInfoToast(notice);
		} catch (error) {
			const code =
				error !== null && typeof error === "object" && "code" in error
					? String((error as { code?: unknown }).code)
					: "";
			const failure = aidaGreetFailure(error, aidaName);
			if (code === AIDA_DISABLED_CODE) {
				markMeetAidaDeclined();
				completeModalOnboarding();
				navigate("/chat");
				if (failure) showInfoToast(failure.text);
				return;
			}
			// Keep the user on Step 4 with a clear retryable inline alert instead
			// of silently closing onboarding and marking Meet Aida declined.
			setMeetError(
				failure?.text ??
					t("ui.onboarding.modal.error.aida_open_failed", { name: aidaName }),
			);
		} finally {
			setMeeting(false);
		}
	}, [
		aidaControl,
		aidaName,
		completeModalOnboarding,
		markMeetAidaDeclined,
		navigate,
	]);

	const isConnected = useCallback(
		(id: string) => stageConnected(census.find((row) => row.id === id)),
		[census],
	);

	const handleNext = useCallback(async () => {
		const index = sequence.indexOf(currentStep);
		if (
			(currentStep === OnboardingStep.DEFAULT_MODEL ||
				currentStep === OnboardingStep.SEARCH) &&
			beforeContinue.current
		) {
			setContinuing(true);
			try {
				await beforeContinue.current();
			} catch {
				// Step or config mutation already surfaced the failure; stay on the step.
				setContinuing(false);
				return;
			}
			setContinuing(false);
		}
		trackOnboardingStepCompleted(
			currentStep,
			currentStep === OnboardingStep.CONNECT_PROVIDER
				? connectedProviderId(
						census,
						isConnected,
						localConnected ? defaultModel.hosting : null,
					)
				: currentStep === OnboardingStep.SEARCH
					? searchChoice.current
					: null,
		);
		/*
		 * Leaving the model step is the moment the search latch closes (spec § 1).
		 * The sequence is recomputed HERE rather than read from state, because the
		 * state update would land a render after the step we are choosing.
		 */
		let walk = sequence;
		if (currentStep === OnboardingStep.DEFAULT_MODEL) {
			const latched = !radientOn;
			setSearchLatch(latched);
			walk = onboardingSequence({ includeSearch: latched, aidaAvailable });
		}
		const at = walk.indexOf(currentStep);
		if (index >= 0 && at >= 0 && at < walk.length - 1) {
			setCurrentStep(walk[at + 1]);
		} else if (aidaAvailable) {
			await meetAida();
		} else {
			finish();
		}
	}, [
		currentStep,
		sequence,
		census,
		isConnected,
		localConnected,
		defaultModel.hosting,
		radientOn,
		setCurrentStep,
		finish,
		aidaAvailable,
		meetAida,
	]);

	const handleBack = useCallback(() => {
		if (continuing) return;
		setMeetError(null);
		const index = sequence.indexOf(currentStep);
		if (index > 0) setCurrentStep(sequence[index - 1]);
	}, [continuing, currentStep, sequence, setCurrentStep]);

	const listFormat = useCallback(
		(items: string[]) => {
			try {
				return new Intl.ListFormat(locale, {
					type: "conjunction",
				}).format(items);
			} catch {
				return items.join(", ");
			}
		},
		[locale],
	);

	const radientRow =
		census.find((row) => row.id === RECOMMENDED_PROVIDER_ID) ?? null;

	const stepContent = (() => {
		switch (currentStep) {
			case OnboardingStep.CONNECT_PROVIDER:
				return (
					<ConnectProviderStep
						providers={providers.data}
						isLoading={capabilities.isPending || providers.isLoading}
						isError={providers.isError}
						error={providers.error}
						authUnavailable={authUnavailable}
						onRetry={() => void providers.refetch()}
						onOpenSettings={() => {
							finish();
							openSettings({ panel: "models" });
						}}
						onContinue={() => void handleNext()}
						listFormat={listFormat}
					/>
				);
			case OnboardingStep.DEFAULT_MODEL:
				return (
					<DefaultModelStep
						onBeforeContinue={registerBeforeContinue}
						onBlockReason={registerStepBlock}
					/>
				);
			case OnboardingStep.SEARCH:
				return (
					<SearchApiStep
						showCredentialDescription={false}
						radient={radientRow}
						radientConnected={radientOn}
						onChoiceChange={onSearchChoice}
						onBeforeContinue={registerBeforeContinue}
						onBlockReason={registerStepBlock}
					/>
				);
			case OnboardingStep.MEET:
				if (meetError) {
					return (
						<Alert variant="danger" className="text-start">
							<AlertTitle>
								{t("ui.onboarding.meet.error.title", { name: aidaName })}
							</AlertTitle>
							<AlertDescription className="mt-1 flex flex-col gap-3">
								<span>{meetError}</span>
								<div>
									<Button
										type="button"
										variant="secondary"
										size="sm"
										disabled={meeting}
										onClick={() => void meetAida()}
									>
										{t("ui.onboarding.meet.error.try_again")}
									</Button>
								</div>
							</AlertDescription>
						</Alert>
					);
				}
				if (aida.isError && !aida.data) {
					return (
						<Alert variant="neutral" className="text-start">
							<AlertDescription className="flex flex-col gap-3">
								<span>
									{t("ui.onboarding.meet.error.status_failed", {
										name: aidaName,
									})}
								</span>
								<div>
									<Button
										type="button"
										variant="secondary"
										size="sm"
										disabled={aida.isFetching}
										onClick={() => void aida.refetch()}
									>
										{t("ui.onboarding.meet.error.retry_status")}
									</Button>
								</div>
							</AlertDescription>
						</Alert>
					);
				}
				return null;
			default:
				return null;
		}
	})();

	/*
	 * The stage's header per step. Sign-in changes with what is connected (spec
	 * § 5.1): "Build your base of agent operations" until something is, then
	 * "Your base of operations is ready" with a sentence that says what else is worth adding.
	 */
	const brands = connectedSubscriptionBrands(census);
	const header = (() => {
		switch (currentStep) {
			case OnboardingStep.CONNECT_PROVIDER:
				if (radientOn)
					return {
						title: t("ui.onboarding.signin.title_connected"),
						subtitle: t("ui.onboarding.signin.subtitle_radient_connected"),
					};
				if (connected || brands.length > 0)
					return {
						title: t("ui.onboarding.signin.title_connected"),
						subtitle: t("ui.onboarding.signin.subtitle_connected"),
					};
				return {
					title: t("ui.onboarding.signin.title"),
					subtitle: t("ui.onboarding.signin.subtitle"),
				};
			case OnboardingStep.DEFAULT_MODEL:
				return {
					title: t("ui.onboarding.modal.title.default_model"),
					subtitle: t("ui.onboarding.default_model.intro"),
				};
			case OnboardingStep.SEARCH:
				return {
					title: t("ui.onboarding.modal.title.search"),
					subtitle: t("ui.onboarding.search.intro"),
				};
			case OnboardingStep.MEET:
				return meetAidaCopy(aidaName, aidaOwesHello);
			default:
				return { title: t("ui.onboarding.modal.title.fallback"), subtitle: "" };
		}
	})();

	const isFirst = currentStep === OnboardingStep.CONNECT_PROVIDER;
	const isLast = sequence.indexOf(currentStep) === sequence.length - 1;
	const isMeet = currentStep === OnboardingStep.MEET;

	/*
	 * Footer per step (spec § 2.1):
	 * - step 1: ghost "Skip for now" on the left; primary "Continue" on the right
	 *   once something is connected -- never an enabled Next over nothing;
	 * - later steps: ghost "Back" (the bordered secondary Back read as one more
	 *   card), then the primary;
	 * - the last step: ghost "Skip to chat" (or "Skip" without her) beside the
	 *   primary "Meet <name>" (or "Finish"). The ghost names where it goes
	 *   because "Skip" beside "Meet Aida" reads as skipping her, which it is.
	 */
	const footer = onboardingFooter(currentStep, stepBlock, continuing);
	/*
	 * "Skip for now" only while nothing is connected (design D5, UX U5): once a
	 * provider is, it sat beside Continue meaning "finish and skip the model
	 * step", and the footer had two answers to one question.
	 */
	const footerStart = isFirst ? (
		connected ? null : (
			<Button variant="ghost" size="lg" onClick={finish}>
				{t("ui.onboarding.modal.action.skip_for_now")}
			</Button>
		)
	) : (
		<Button
			variant="ghost"
			size="lg"
			onClick={handleBack}
			disabled={continuing}
		>
			{t("ui.onboarding.modal.action.back")}
		</Button>
	);
	const footerEnd = (
		<>
			{/* The ghost exists only beside "Meet <name>", where it means
			    something else; beside Finish it called the same `finish()` and
			    made the user choose between two identical buttons (UX U5). */}
			{isLast && !isFirst && aidaAvailable ? (
				<Button variant="ghost" size="lg" onClick={finish} disabled={meeting}>
					{t("ui.onboarding.modal.action.skip_to_chat")}
				</Button>
			) : null}
			{!isFirst || connected ? (
				<Button
					variant="primary"
					size="lg"
					onClick={() => void handleNext()}
					disabled={footer.primaryDisabled}
				>
					{isLast
						? aidaAvailable
							? meeting
								? t("ui.onboarding.meet.action.opening", { name: aidaName })
								: t("ui.onboarding.modal.action.meet", { name: aidaName })
							: t("ui.onboarding.modal.action.finish")
						: t("ui.onboarding.modal.action.continue")}
				</Button>
			) : null}
		</>
	);

	/*
	 * Progress as a track. Segments stay individually clickable back to visited
	 * steps; "Step N of M" is the list's accessible label rather than visible
	 * text - the track says it, and the stage has enough words already.
	 */
	const activeIndex = sequence.indexOf(currentStep);
	const stepIndicators = (
		<div className="flex items-center">
			<span className="sr-only" id="onboarding-step-of">
				{activeIndex >= 0
					? t("ui.onboarding.modal.step_of", {
							current: activeIndex + 1,
							total: sequence.length,
						})
					: t("ui.onboarding.modal.steps_total", { total: sequence.length })}
			</span>
			{/* `list`, not a bare row of buttons: it has a length, and a screen
			    reader saying "4 items" is the same fact the count states. */}
			<ol
				className="flex items-center gap-1"
				aria-labelledby="onboarding-step-of"
			>
				{sequence.map((step, index) => {
					const isActive = currentStep === step;
					const canNavigate = canNavigateToTrackStep({
						targetStep: step,
						targetIndex: index,
						activeIndex,
						currentStep,
						visitedSteps,
						connected,
						stepBlock,
						busy: continuing,
					});
					// Filled up to and including the current step: distance covered.
					const isCovered = index <= activeIndex;
					return (
						<li key={step} className="flex">
							<Tooltip content={resolvedTitles[step]}>
								{/*
								 * A real button, so the track is tabbable and each step's
								 * name is announced. `aria-disabled` rather than `disabled`:
								 * a disabled button swallows pointer events, and the tooltip
								 * is the only place the name is written.
								 */}
								<button
									type="button"
									aria-label={resolvedTitles[step]}
									aria-current={isActive ? "step" : undefined}
									aria-disabled={!canNavigate}
									onClick={() => {
										if (!canNavigate) return;
										if (index > activeIndex) {
											void handleNext();
										} else {
											setMeetError(null);
											setCurrentStep(step);
										}
									}}
									/* A 24px hit box around a 2px bar. */
									className="flex h-6 w-6 items-center"
								>
									<span
										className={cn(
											"h-0.5 w-full rounded-[2px] transition-colors duration-base ease-out-quart",
											/*
											 * Upcoming segments use `bg-control` (`border-control`), the role
											 * made for non-text UI boundaries: >= 3.13:1 on
											 * canvas in every shipped palette (min rosePineDawn;
											 * 4.15 localOperatorDark). `hairline` measured
											 * 1.44:1 and the track read as one dash, not
											 * "1 of 3" (design round 1, D4).
											 */
											isCovered ? "bg-accent" : "bg-control",
										)}
									/>
								</button>
							</Tooltip>
						</li>
					);
				})}
			</ol>
		</div>
	);

	return (
		<OnboardingStage
			open={open}
			phase={phase}
			skipped={skipped}
			bookend={isMeet}
			title={header.title}
			subtitle={header.subtitle}
			titleSize={isMeet ? "display" : "title"}
			headingRef={headingRef}
			stepKey={currentStep}
			animateStep={animateStep}
			stepIndicators={stepIndicators}
			footerStart={footerStart}
			footerEnd={footerEnd}
			footerNote={footer.reason}
			/* Last step of the live sequence only: Meet, else Search, else Model. */
			footerLead={
				showsTelemetryConsent(currentStep, sequence) ? (
					<OnboardingTelemetryConsent />
				) : null
			}
			onDismiss={finish}
			dismissDisabled={continuing}
		>
			{stepContent}
		</OnboardingStage>
	);
};
