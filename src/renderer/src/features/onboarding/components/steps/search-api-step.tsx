/**
 * Search API Step Component
 *
 * Onboarding's web search step: three answers, in the order the operator set
 * (2026-11-24) - Free (recommended, preselected), a Radient account (higher-
 * volume search plus the account's other benefits, signed in right here), or
 * your own search API keys.
 *
 * The step only appears when Radient is NOT connected (`onboarding-sequence.ts`):
 * a Radient account already is the search backend. If the user connects Radient
 * from the middle option, the step stays (it never disappears from under them)
 * and shows its satisfied state instead.
 *
 * WHY "FREE" IS THE DEFAULT AND THE RECOMMENDATION. Search already works out of
 * the box: the runtime rotates free providers when no key is stored
 * (duckduckgo, Tavily's keyless tier, Exa and Parallel, under shared rate
 * limits). The step used to present only a single-key form with Tavily
 * labelled "(recommended)", which read as a key requirement rather than as the
 * opt-in upgrade it is. Free is now a visible, preselected choice, and adding
 * keys is the second branch.
 *
 * The free pool is described accurately and never oversold: Perplexity is
 * deliberately absent from the free copy (its endpoint is best-effort and
 * sometimes walled) and appears only in the key list, where the manifest's own
 * description says so.
 *
 * Keys are saved one per provider, on blur, through the same mutation the
 * settings credential surface uses; a stored key shows as a Saved badge rather
 * than as a sentence, because several rows each saying "saved" is a wall of text
 * that answers nothing.
 */

import { ProviderDetail } from "@features/providers/provider-detail";
import { ProviderMark } from "@features/providers/provider-row";
import {
	SEARCH_CREDENTIALS,
	type SearchCredential,
} from "@features/settings/components/credential-manifest";
import {
	type DesktopProvider,
	userFacingMessage,
} from "@shared/api/local-operator/desktop-api";
import { Spinner } from "@shared/components/common/spinner";
import { Badge, Button, Input, Label } from "@shared/components/ui";
import { useCredentials } from "@shared/hooks/use-credentials";
import { useUpdateCredential } from "@shared/hooks/use-update-credential";
import { t } from "@shared/i18n";
import { cn } from "@shared/lib/utils";
import { CircleCheck, ExternalLink } from "lucide-react";
import type { FC, ReactNode } from "react";
import { useCallback, useEffect, useRef, useState } from "react";
import type { SearchChoice } from "../onboarding-analytics";

/**
 * The three ways this step can set search up. `free` is the default; it writes
 * nothing, because the free rotation IS the runtime's resting state - choosing
 * it is choosing not to add anything. `radient` writes nothing either: the
 * account, once signed in, is the search backend.
 */
type SearchMode = SearchChoice;

const MODE_RADIO_NAME = "onboarding-search-mode";
const FREE_RADIO_ID = "onboarding-search-mode-free";
const RADIENT_RADIO_ID = "onboarding-search-mode-radient";
const KEYS_RADIO_ID = "onboarding-search-mode-keys";
const MODE_GROUP_LABEL_ID = "onboarding-search-mode-label";

const keyInputId = (credentialKey: string) =>
	`onboarding-search-key-${credentialKey.toLowerCase()}`;

/**
 * One selectable mode row: a visually hidden native radio (so arrow keys,
 * space and screen readers behave like the radio group it is) whose mark is
 * drawn by the label. Selection is the mark alone - the old filled row ground
 * read as one more card (design spec § 5.3).
 *
 * THE LABEL DRAWS THE FOCUS RING for the hidden input, which is the one
 * sanctioned use of a wrapper ring in this tree (styles/index.css): an
 * `sr-only` input's own outline is clipped to nothing, so without this a
 * keyboard user would tab into an invisible control.
 *
 * `extra` renders BELOW the label, not inside it: a button inside a `<label>`
 * would toggle the radio on every press of its own.
 */
const ModeOption: FC<{
	id: string;
	title: string;
	recommended?: boolean;
	checked: boolean;
	disabled?: boolean;
	onSelect: () => void;
	detail: ReactNode;
	extra?: ReactNode;
}> = ({
	id,
	title,
	recommended = false,
	checked,
	disabled = false,
	onSelect,
	detail,
	extra,
}) => (
	<div className="flex flex-col gap-3 py-4" data-search-mode={id}>
		<label
			htmlFor={id}
			className={cn(
				"-mx-2 flex items-start gap-3 rounded-sm px-2",
				disabled ? "cursor-default" : "cursor-pointer",
				"has-[:focus-visible]:outline-solid has-[:focus-visible]:outline-2",
				"has-[:focus-visible]:outline-accent has-[:focus-visible]:outline-offset-2",
			)}
		>
			<input
				type="radio"
				id={id}
				name={MODE_RADIO_NAME}
				className="sr-only outline-none"
				checked={checked}
				disabled={disabled}
				onChange={onSelect}
			/>
			{/*
			 * The mark is the Checkbox's roles in a round shape: `border-control` is
			 * the whole control when unchecked, `accent` fills it when chosen, and the
			 * dot is `on-accent` ink - the same triple the contrast contract asserts
			 * for a filled control (`contract-tables.mjs`, the search mode mark).
			 */}
			<span
				aria-hidden="true"
				className={cn(
					"mt-1 grid size-4 shrink-0 place-items-center rounded-full",
					"border border-control bg-surface",
					checked && "border-accent bg-accent",
				)}
			>
				<span
					className={cn("size-2 rounded-full", checked && "bg-on-accent")}
				/>
			</span>
			<span className="flex min-w-0 flex-col gap-1">
				<span
					className={cn(
						"flex flex-wrap items-baseline gap-x-2 text-body",
						// Disabled is a colour step, not opacity (spec § 5.3).
						disabled ? "text-ink-dim" : "text-ink",
						// A selection carries a non-colour mark beside the mark itself
						// (branding § 3): the chosen row is weighted, not just tinted.
						checked && "font-medium",
					)}
				>
					{title}
					{recommended ? (
						<>
							{/* The separator keeps the line from reading as one string
							    ("Free Recommended"); same idiom as the provider grid's cue. */}
							<span
								aria-hidden="true"
								className="shrink-0 text-ink-dim text-meta"
							>
								·
							</span>
							<span className="shrink-0 font-medium text-accent text-meta">
								{t("ui.onboarding.search.recommended")}
							</span>
						</>
					) : null}
				</span>
				<span
					className={cn(
						"text-body-sm",
						disabled ? "text-ink-dim" : "text-ink-muted",
					)}
				>
					{detail}
				</span>
			</span>
		</label>
		{extra ? <div className="pl-7">{extra}</div> : null}
	</div>
);

/**
 * One provider's key field: saves on blur, shows a Saved badge once stored,
 * and keeps the input's own value so a stored key can be replaced the same way
 * it was added.
 */
const SearchKeyRow: FC<{
	credential: Pick<SearchCredential, "key" | "name" | "description" | "url"> &
		Partial<Pick<SearchCredential, "providerId" | "brand">>;
	showDescription: boolean;
	isStored: boolean;
	save: (key: string, value: string) => Promise<void>;
	registerFlush?: (key: string, flush: (() => Promise<void>) | null) => void;
}> = ({ credential, showDescription, isStored, save, registerFlush }) => {
	const [value, setValue] = useState("");
	const [isSaving, setIsSaving] = useState(false);
	/*
	 * The credentials read is refetched after a successful save, and this flag
	 * keeps the badge on screen during that gap rather than letting it blink off
	 * and back on. It is also this row's receipt for the save, which is why it
	 * is state rather than a derived value.
	 */
	const [savedLocally, setSavedLocally] = useState(false);
	/*
	 * What this row last SENT successfully, so a blur that changes nothing does
	 * not write again (review round 1, R1). The old single-key form suppressed
	 * re-saves only by accident of its stored-keys check, and the replace flow
	 * deliberately keeps the input populated, so without this the same bytes are
	 * written on every focus/blur. It starts null rather than the stored key's
	 * value because the stored VALUE is not readable from here - only that a key
	 * exists - and a first save of the same bytes as an invisible stored value
	 * is still a write the user made.
	 */
	const [lastSaved, setLastSaved] = useState<string | null>(null);
	/*
	 * The row's own refusal register. With several rows on this step, the
	 * shared toast (suppressed here) is one message for five fields, and a
	 * repeat failure collapses into one toast - so the row states it instead
	 * (UX round 1, U2), the way the providers panel states a rejected key.
	 */
	const [saveError, setSaveError] = useState<string | null>(null);
	/*
	 * Track the active save promise so clicking Continue right after typing (which
	 * fires `onBlur` -> `handleSave(false)` just before `beforeContinue` calls
	 * `handleSave(true)`) awaits the same in-flight write and propagates its error
	 * rather than returning early and advancing past a failed save.
	 */
	const inFlightSaveRef = useRef<{
		value: string;
		promise: Promise<void>;
	} | null>(null);
	// Older callers supply only the credential fields. Recover artwork from
	// the shared manifest without replacing their localized label or link.
	const provider = credential.providerId
		? credential
		: SEARCH_CREDENTIALS.find(({ key }) => key === credential.key);
	const inputId = keyInputId(credential.key);
	const showSaved = isStored || savedLocally;
	const hasUnsavedInput = value.trim().length > 0 && value.trim() !== lastSaved;

	const handleSave = useCallback(
		async (rethrow = false) => {
			const trimmed = value.trim();
			if (!trimmed || trimmed === lastSaved) return;
			const inFlight = inFlightSaveRef.current;
			if (inFlight) {
				if (inFlight.value === trimmed) {
					try {
						await inFlight.promise;
					} catch (error) {
						if (rethrow) throw error;
					}
					return;
				}
				try {
					await inFlight.promise;
				} catch {
					// Prior failure was already recorded on the row; proceed with the latest value.
				}
			}
			const entry: { value: string; promise: Promise<void> } = {
				value: trimmed,
				promise: Promise.resolve(),
			};
			const run = (async () => {
				setIsSaving(true);
				setSaveError(null);
				try {
					await save(credential.key, trimmed);
					setLastSaved(trimmed);
					setSavedLocally(true);
				} catch (error) {
					/*
					 * "Not saved" rather than "invalid": the row cannot tell a refusal from
					 * an unreachable backend, and both leave the value in place for Retry
					 * or the next blur.
					 */
					const message = userFacingMessage(
						error,
						t("ui.onboarding.search.row.save_failed"),
					);
					setSaveError(t("ui.onboarding.search.row.not_saved", { message }));
					throw error;
				} finally {
					setIsSaving(false);
					if (inFlightSaveRef.current === entry) {
						inFlightSaveRef.current = null;
					}
				}
			})();
			entry.promise = run;
			inFlightSaveRef.current = entry;
			try {
				await run;
			} catch (error) {
				if (rethrow) throw error;
			}
		},
		[credential.key, lastSaved, save, value],
	);

	useEffect(() => {
		if (!registerFlush) return undefined;
		registerFlush(credential.key, () => handleSave(true));
		return () => registerFlush(credential.key, null);
	}, [credential.key, handleSave, registerFlush]);

	return (
		<div className="flex flex-col gap-2" data-search-key={credential.key}>
			<div className="flex items-center justify-between gap-2">
				<Label htmlFor={inputId} className="flex items-center gap-3">
					<ProviderMark
						id={provider?.providerId ?? ""}
						brand={credential.brand ?? provider?.brand ?? credential.name}
					/>
					{credential.name}
				</Label>
				<span className="flex items-center gap-2">
					{isSaving ? (
						<Spinner
							size="sm"
							label={t("ui.onboarding.search.row.saving", {
								name: credential.name,
							})}
						/>
					) : null}
					{showSaved ? (
						<Badge variant="success">
							{t("ui.onboarding.search.row.saved")}
						</Badge>
					) : null}
				</span>
			</div>
			<div className="flex items-center gap-2">
				<Input
					id={inputId}
					inputSize="lg"
					type="password"
					autoComplete="off"
					spellCheck={false}
					value={value}
					onChange={(event) => {
						setValue(event.target.value);
						setSavedLocally(false);
						setSaveError(null);
					}}
					onBlur={() => void handleSave()}
					onKeyDown={(event) => {
						if (event.key === "Enter" && value.trim() && !isSaving) {
							void handleSave();
						}
					}}
					placeholder={t("ui.onboarding.search.row.placeholder")}
					disabled={isSaving}
				/>
				{hasUnsavedInput ? (
					<Button
						type="button"
						variant="secondary"
						size="lg"
						disabled={isSaving}
						onClick={() => void handleSave()}
					>
						{saveError
							? t("ui.onboarding.search.row.retry")
							: t("ui.onboarding.search.row.save")}
					</Button>
				) : null}
			</div>
			{saveError ? (
				<p className="text-danger text-meta" role="alert">
					{saveError}
				</p>
			) : showDescription ? (
				<p className="text-ink-dim text-meta">{credential.description}</p>
			) : null}
			<a
				href={credential.url}
				target="_blank"
				rel="noopener noreferrer"
				className="inline-flex w-fit items-center gap-1 text-accent text-meta underline-offset-4 hover:text-accent-hover hover:underline"
			>
				{/* The catalogue names already end in "API key", so this reads
				    "Get your Tavily API key" rather than "… API key key". */}
				{t("ui.onboarding.search.row.get_your", { name: credential.name })}
				<ExternalLink size={12} aria-hidden="true" />
			</a>
		</div>
	);
};

type SearchApiStepProps = {
	/**
	 * Whether to print each catalogue description under its key field.
	 *
	 * The onboarding step already introduces web search in its own words, so the
	 * registry blurbs there are the same feature explained twice (design round 1
	 * D11). It stays on for every other caller.
	 */
	showCredentialDescription?: boolean;
	/**
	 * The census's Radient row, when it has one: the middle option signs in
	 * through it. Without it (a backend with no Radient) the step offers the two
	 * options it always had.
	 */
	radient?: DesktopProvider | null;
	/** Whether Radient is connected - the middle option's satisfied state. */
	radientConnected?: boolean;
	/**
	 * The answer the step currently stands for, reported for the wizard's
	 * analytics. A Radient sign-in still in flight counts as `free`: that is what
	 * is actually configured if the user continues now (spec § 5.3, Waiting).
	 */
	onChoiceChange?: (choice: SearchChoice) => void;
	/**
	 * Registers a flush callback so Continue persists any pasted search API key
	 * before advancing instead of racing `onBlur` against step unmount.
	 */
	onBeforeContinue?: (run: (() => Promise<void>) | null) => void;
	/**
	 * What the step needs before Finish can mean what the radio says (UX round
	 * 1, U2): the Radient option chosen but not signed in reports a sentence and
	 * the footer disables its primary; `null` otherwise. Without it, Finish
	 * silently applied Free under a radio that read Radient.
	 */
	onBlockReason?: (reason: string | null) => void;
};

/**
 * Search API step in the onboarding process
 */
export const SearchApiStep: FC<SearchApiStepProps> = ({
	showCredentialDescription = true,
	radient = null,
	radientConnected = false,
	onChoiceChange,
	onBeforeContinue,
	onBlockReason,
}) => {
	const [mode, setMode] = useState<SearchMode>(
		radientConnected ? "radient" : "free",
	);
	/** Whether the Radient sign-in well is open under its row. */
	const [radientWellOpen, setRadientWellOpen] = useState(false);
	/** Whether the Radient browser flow is actively waiting (false once settled/failed). */
	const [radientWaiting, setRadientWaiting] = useState(false);
	const rowFlushers = useRef<Map<string, () => Promise<void>>>(new Map());
	const registerRowFlush = useCallback(
		(key: string, flush: (() => Promise<void>) | null) => {
			if (flush) rowFlushers.current.set(key, flush);
			else rowFlushers.current.delete(key);
		},
		[],
	);
	const { data: credentialsData } = useCredentials();
	const updateCredentialMutation = useUpdateCredential({
		successToasts: false,
	});
	const storedKeys = credentialsData?.keys ?? [];

	/*
	 * Radient connecting HERE moves the radio to it and closes the panel: the
	 * row's satisfied state is the receipt, and the other two rows step back.
	 */
	useEffect(() => {
		if (!radientConnected) return;
		setMode("radient");
		setRadientWellOpen(false);
		setRadientWaiting(false);
	}, [radientConnected]);

	useEffect(() => {
		if (!radientWellOpen || radientWaiting) return;
		const onKeyDown = (event: KeyboardEvent) => {
			if (event.key === "Escape") {
				setRadientWellOpen(false);
			}
		};
		document.addEventListener("keydown", onKeyDown);
		return () => document.removeEventListener("keydown", onKeyDown);
	}, [radientWellOpen, radientWaiting]);

	useEffect(() => {
		if (!onBeforeContinue) return undefined;
		if (mode !== "keys" || radientConnected) {
			onBeforeContinue(null);
			return undefined;
		}
		onBeforeContinue(async () => {
			for (const flush of rowFlushers.current.values()) {
				await flush();
			}
		});
		return () => onBeforeContinue(null);
	}, [mode, onBeforeContinue, radientConnected]);

	const effective: SearchChoice =
		mode === "radient" && !radientConnected ? "free" : mode;
	useEffect(() => {
		onChoiceChange?.(effective);
	}, [effective, onChoiceChange]);

	const block =
		mode === "radient" && !radientConnected
			? t("ui.onboarding.search.block.radient")
			: null;
	useEffect(() => {
		if (!onBlockReason) return undefined;
		onBlockReason(block);
		return () => onBlockReason(null);
	}, [onBlockReason, block]);

	const saveKey = async (key: string, value: string) => {
		await updateCredentialMutation.mutateAsync({ key, value });
	};

	const notNeeded = radientConnected
		? t("ui.onboarding.search.mode.not_needed")
		: null;

	return (
		<div className="flex flex-col gap-2">
			<span id={MODE_GROUP_LABEL_ID} className="sr-only">
				{t("ui.onboarding.search.mode.label")}
			</span>
			<div
				role="radiogroup"
				aria-labelledby={MODE_GROUP_LABEL_ID}
				className="onboarding-glass flex flex-col divide-y divide-hairline px-5"
			>
				<ModeOption
					id={FREE_RADIO_ID}
					title={t("ui.onboarding.search.mode.free")}
					recommended={!radientConnected}
					checked={mode === "free"}
					disabled={radientConnected}
					onSelect={() => setMode("free")}
					detail={notNeeded ?? t("ui.onboarding.search.mode.free_detail")}
				/>
				{radient ? (
					<ModeOption
						id={RADIENT_RADIO_ID}
						title={
							radientConnected
								? t("ui.onboarding.search.mode.radient_done")
								: t("ui.onboarding.search.mode.radient")
						}
						checked={mode === "radient"}
						onSelect={() => setMode("radient")}
						detail={
							radientConnected
								? t("ui.onboarding.search.mode.radient_done_detail")
								: t("ui.onboarding.search.mode.radient_detail")
						}
						extra={
							radientConnected ? (
								<span className="onboarding-connected inline-flex items-center gap-2 rounded-sm text-accent text-body-sm">
									<CircleCheck
										size={16}
										className="onboarding-check"
										aria-hidden="true"
									/>
									{t("ui.onboarding.signin.connected")}
								</span>
							) : (
								<div className="flex flex-col gap-2">
									<Button
										variant="tonal"
										size="md"
										className="w-fit"
										aria-busy={radientWaiting || undefined}
										onClick={() => {
											// Never collapse an actively waiting OAuth well on repeat clicks,
											// and let `onFlowPhase` stay the sole writer of `radientWaiting`
											// so clicking after a settled/failed attempt never locks the button.
											if (radientWaiting) return;
											setMode("radient");
											setRadientWellOpen((open) => !open);
										}}
									>
										{radientWaiting ? <Spinner size="sm" /> : null}
										{radientWaiting
											? t("ui.onboarding.signin.waiting")
											: t("ui.onboarding.search.mode.radient_action")}
									</Button>
									{radientWellOpen ? (
										<div
											data-settings-escape-owner=""
											className="rounded-[10px] bg-sunken p-4"
										>
											<ProviderDetail
												provider={radient}
												context="dialog"
												autoStart
												onDone={() => {
													setRadientWellOpen(false);
													setRadientWaiting(false);
												}}
												onFlowPhase={(phase) => {
													setRadientWaiting(
														phase === "starting" || phase === "active",
													);
													// Only a CANCEL reaches idle (the panel reports
													// changes, never its mount): the sign-in was
													// abandoned, so the choice falls back to Free rather
													// than leaving a Radient radio that is not true
													// (UX round 1, U2). On `settled` (including error),
													// clear the spinner while keeping the well open so
													// the inline error and retry button stay visible.
													if (phase === "idle") {
														setRadientWellOpen(false);
														setMode("free");
													}
												}}
											/>
										</div>
									) : null}
								</div>
							)
						}
					/>
				) : null}
				<ModeOption
					id={KEYS_RADIO_ID}
					title={t("ui.onboarding.search.mode.keys")}
					checked={mode === "keys"}
					disabled={radientConnected}
					onSelect={() => setMode("keys")}
					detail={notNeeded ?? t("ui.onboarding.search.mode.keys_detail")}
					extra={
						mode === "keys" && !radientConnected ? (
							<div className="flex flex-col gap-5 pb-1">
								<p className="text-ink-dim text-meta">
									{t("ui.onboarding.search.each_key_saved")}
								</p>
								{SEARCH_CREDENTIALS.map((credential) => (
									<SearchKeyRow
										key={credential.key}
										credential={credential}
										showDescription={showCredentialDescription}
										isStored={storedKeys.includes(credential.key)}
										save={saveKey}
										registerFlush={registerRowFlush}
									/>
								))}
							</div>
						) : null
					}
				/>
			</div>
		</div>
	);
};
