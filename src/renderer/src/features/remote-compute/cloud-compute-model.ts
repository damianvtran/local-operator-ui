/**
 * Pure rules for the Radient Cloud device row, speed choices, refusal cards and
 * lifecycle banners. No React and no DOM: every label is resolved through `t()`
 * per call so a locale switch re-words the surface and tests can assert the
 * English catalogue resolution directly.
 *
 * Copy source of truth: RFC §7.4 tables (`ui.chat.cloud_session.*`) and §7.1–7.3.
 * Never interpolate a server's refusal `message` or prose here - refusal
 * sentences are chosen ONLY by machine code + HTTP status.
 */

import { t } from "@shared/i18n";
import {
	type CloudCapacity,
	type CloudComputeMode,
	type CloudComputeTarget,
	type CloudSessionSummary,
	cloudModeDisplayRate,
	cloudRefusalFacts,
	isCloudSessionRow,
} from "../../shared/cloud-types";
import type { CloudUploadItem } from "./cloud-upload-queue";

export { DESKTOP_CLOUD_DEFAULT_MODE } from "../../shared/cloud-types";

export function cloudModeLabel(mode: CloudComputeMode): string {
	return mode === "cheap"
		? t("ui.chat.cloud_session.tier.cheaper_title")
		: t("ui.chat.cloud_session.tier.faster_title");
}

/** Keyed rate label (`Spot rate: $0.04 per hour` / `On-demand rate: $0.13 per hour`)
 * or null when the server explicitly omitted a rate. */
export function cloudModeRateLabel(
	mode: CloudComputeMode,
	capacity: CloudCapacity | null | undefined,
	locale = "en",
): string | null {
	const rate = cloudModeDisplayRate(mode, capacity, locale);
	if (rate === null) return null;
	return mode === "cheap"
		? t("ui.chat.cloud_session.tier.cheaper_rate", { rate })
		: t("ui.chat.cloud_session.tier.faster_rate", { rate });
}

/** Short compact rate string (`$0.04/hr` / `$0.13/hr`) built without float math. */
export function cloudCompactRate(
	mode: CloudComputeMode,
	capacity: CloudCapacity | null | undefined,
	locale = "en",
): string | null {
	const rate = cloudModeDisplayRate(mode, capacity, locale);
	if (rate === null) return null;
	// Plain compact unit suffix (`/hr`), never obfuscated via join(); RFC D2 locks
	// the `$0.04/hr` / `$0.13/hr` compact trailing rate form.
	return `${rate}/hr`; // i18n: ignore RFC D2 locked compact hourly unit suffix
}

/**
 * Canonical §7.3 predicates. The composer is NEVER gated on balance/readiness
 * flags that block unfunded users from reaching the 402 top-up card: an unfunded
 * but cloud-enabled target still sends, and the server answers 402 which renders
 * `refusal.insufficient_credits` + `Add credits` in place.
 */
export const cloudTargetIsCloud = (
	draft: { computeTarget?: CloudComputeTarget | null } | null | undefined,
): boolean => draft?.computeTarget?.kind === "cloud";

export function cloudAvailableForCompute(
	capacity: Pick<CloudCapacity, "enabled" | "offered"> | null | undefined,
): boolean {
	if (!capacity) return true; // Optimistic while signed in and capacity is still loading.
	return capacity.enabled !== false && capacity.offered !== false;
}

/** Local-preferred draft on an unreachable Mac can fall back to cloud (RFC §7.3). */
export function localFallbackAtSend(input: {
	cloudTargetIsCloud: boolean;
	connected: boolean;
	offline: boolean;
	capacity:
		| Pick<CloudCapacity, "enabled" | "offered" | "eligible" | "funded">
		| null
		| undefined;
}): boolean {
	if (input.cloudTargetIsCloud || input.connected || input.offline)
		return false;
	const c = input.capacity;
	// RFC §7.3 L448: readiness gate is cloudAvailable (`enabled`/`offered`/`eligible`),
	// never `funded` — an unfunded user still reaches the insufficient-credits card
	// rather than being told to reconnect a computer they do not have.
	return Boolean(c?.enabled && c.offered && c.eligible);
}

/** Whether image attachments may be submitted on the chosen target (§7.3 images rule). */
export function imagesAllowedForCloudTarget(input: {
	cloudTargetIsCloud: boolean;
	localFallbackAtSend: boolean;
	imagesCount: number;
}): boolean {
	return !(
		input.imagesCount > 0 &&
		(input.cloudTargetIsCloud || input.localFallbackAtSend)
	);
}

/** Composer `disabledReason` on a cloud target carrying images (`images.unsupported`). */
export function cloudImagesDisabledReason(input: {
	cloudTargetIsCloud: boolean;
	localFallbackAtSend: boolean;
	imagesCount: number;
}): string | null {
	if (imagesAllowedForCloudTarget(input)) return null;
	return t("ui.chat.cloud_session.images.unsupported");
}

export type CloudRowViewKind =
	| "hidden"
	| "signed-out"
	| "loading"
	| "error"
	| "not-eligible"
	| "not-offered"
	| "low-balance"
	| "ready";

export type CloudRowView = {
	kind: CloudRowViewKind;
	visible: boolean;
	/** Drawn aria-disabled AND press ignored (never opens into a raw 403). */
	disabled: boolean;
	ariaBusy: boolean;
	/** Trailing check (cloud is the current draft/session target). */
	current: boolean;
	/** Brand row label - always `Radient Cloud`, never a bare `Radient`. */
	label: string;
	/** One short status subtitle line. */
	status: string;
	/** Accessible sentence naming placement/state and next action. */
	sentence: string;
	/** Compact hourly rate (`$0.04/hr`), shown only when server has not nulled it. */
	rateText: string | null;
	/** Click effect: pick cloud on draft, open new cloud draft from live session, sign in, or retry. */
	action: "pick-draft" | "new-draft" | "sign-in" | "retry" | "none";
	/** Show indented Compute speed submenu. */
	showSpeedSubmenu: boolean;
};

export function radientCloudRowView(input: {
	signedIn: boolean;
	capacity?: CloudCapacity | null;
	pending?: boolean;
	/** Non-zero/HTTP status of failed capacity read when no data has landed. */
	errorStatus?: number | null;
	placementKind: string;
	preferredMode: CloudComputeMode | null;
	locale?: string;
}): CloudRowView {
	const locale = input.locale ?? "en";
	const label = t("ui.chat.cloud_session.row.name");
	const base = {
		label,
		disabled: false,
		ariaBusy: false,
		current: false,
		rateText: null as string | null,
	};
	const isDraft =
		input.placementKind === "draft" || input.placementKind === "cloud-draft";
	const isCloudDraft = input.placementKind === "cloud-draft";
	const isLiveCloud = input.placementKind === "cloud";

	if (!input.signedIn) {
		return {
			...base,
			kind: "signed-out",
			visible: true,
			current: false,
			status: t("ui.chat.cloud_session.row.sign_in"),
			sentence: t("ui.chat.cloud_session.row.sentence_sign_in"),
			action: "sign-in",
			showSpeedSubmenu: false,
		};
	}

	const cap = input.capacity ?? null;
	const notOfferedByFlag =
		cap !== null && (cap.enabled === false || cap.offered === false);
	const notOfferedByStatus = input.errorStatus === 404 && !cap;
	if (notOfferedByFlag || notOfferedByStatus) {
		return {
			...base,
			kind: "hidden",
			visible: false,
			disabled: true,
			status: t("ui.chat.cloud_session.row.not_offered"),
			sentence: t("ui.chat.cloud_session.row.sentence_not_offered"),
			action: "none",
			showSpeedSubmenu: false,
		};
	}

	// Live cloud session: show cloud as current with Compute speed on next wake (or fixed speed note).
	if (isLiveCloud) {
		const mode = input.preferredMode;
		return {
			...base,
			kind: "ready",
			visible: true,
			current: true,
			rateText: mode ? cloudCompactRate(mode, cap, locale) : null,
			status: t("ui.chat.sidebar_notes.remote_on_device", { device: label }),
			sentence: t("ui.chat.cloud_session.row.sentence_ready"),
			action: "none",
			showSpeedSubmenu: true,
		};
	}

	const previewOrIneligible =
		cap !== null && (!cap.eligible || cap.reasonCode === "preview_not_enabled");
	const notOfferedReason = cap !== null && cap.reasonCode === "not_offered";

	if (previewOrIneligible) {
		return {
			...base,
			kind: "not-eligible",
			visible: true,
			disabled: true,
			status: t("ui.chat.cloud_session.row.preview"),
			sentence: t("ui.chat.cloud_session.refusal.preview_not_enabled"),
			action: "none",
			showSpeedSubmenu: false,
		};
	}
	if (notOfferedReason) {
		return {
			...base,
			kind: "not-offered",
			visible: true,
			disabled: true,
			status: t("ui.chat.cloud_session.row.not_offered"),
			sentence: t("ui.chat.cloud_session.row.sentence_not_offered"),
			action: "none",
			showSpeedSubmenu: false,
		};
	}

	// Signed in + non-eligible error with no capacity answer: press re-reads capacity, never selects into a 403.
	if (!cap && input.errorStatus != null && input.errorStatus !== 0) {
		return {
			...base,
			kind: "error",
			visible: true,
			status: t("ui.chat.cloud_session.row.capacity"),
			sentence: t("ui.chat.cloud_session.row.sentence_capacity"),
			action: "retry",
			showSpeedSubmenu: isDraft,
		};
	}
	if (!cap && input.pending !== false) {
		return {
			...base,
			kind: "loading",
			visible: true,
			ariaBusy: true,
			current: isCloudDraft,
			status: t("ui.chat.cloud_session.row.checking"),
			sentence: t("ui.chat.cloud_session.row.sentence_checking"),
			action: "none",
			showSpeedSubmenu: true,
		};
	}

	if (
		!input.preferredMode &&
		(cloudModeDisplayRate("fast", cap) || cloudModeDisplayRate("cheap", cap))
	) {
		const prompt = t("ui.chat.cloud_session.settings.compute_label");
		return {
			...base,
			kind: "ready",
			visible: true,
			status: prompt,
			sentence: `${label}, ${prompt}`,
			action: "none",
			showSpeedSubmenu: true,
		};
	}
	const rateText =
		input.preferredMode && cloudCompactRate(input.preferredMode, cap, locale);
	if (!input.preferredMode || !rateText) {
		return {
			...base,
			kind: "error",
			visible: true,
			current: isCloudDraft,
			status: t("ui.chat.cloud_session.row.capacity"),
			sentence: t("ui.chat.cloud_session.row.sentence_capacity"),
			action: "retry",
			showSpeedSubmenu: !!input.preferredMode,
		};
	}
	if (cap && !cap.funded) {
		return {
			...base,
			kind: "low-balance",
			visible: true,
			current: isCloudDraft,
			rateText,
			status: t("ui.chat.cloud_session.row.balance_low"),
			sentence: t("ui.chat.cloud_session.row.sentence_balance_low"),
			action: isDraft ? "pick-draft" : "new-draft",
			showSpeedSubmenu: true,
		};
	}

	return {
		...base,
		kind: "ready",
		visible: true,
		current: isCloudDraft,
		rateText,
		status: isDraft
			? `${t("ui.chat.cloud_session.row.ready")} · ${cloudModeLabel(input.preferredMode)}`
			: t("ui.chat.cloud_session.row.new_chat_subtitle"),
		sentence: t("ui.chat.cloud_session.row.sentence_ready"),
		action: isDraft ? "pick-draft" : "new-draft",
		showSpeedSubmenu: true,
	};
}

/* ------------------------------------------------------------ refusal model */

export type CloudRefusalActionId =
	| "add-credits"
	| "open-billing"
	| "try-again"
	| "wake"
	| "switch-faster"
	| "new-chat"
	| "sign-in";

export type CloudRefusalAction = {
	id: CloudRefusalActionId;
	label: string;
	primary: boolean;
};

export type CloudRefusalView = {
	/** Safe non-sensitive slug for data-* attributes (never the wire code). */
	slug: string;
	ariaLabel: string;
	title: string | null;
	body: string;
	actions: CloudRefusalAction[];
	retryAfterMs: number | null;
	/** True when caller must only refetch and show `compute.next_wake` hint, not a red card. */
	silentRefetch?: boolean;
	/** True when call must NOT be made at all (PATCH 409 → compute.next_wake hint). */
	nextWakeOnly?: boolean;
	/** True when the outcome must render NO banner/body/CTA (`session_deleting`). */
	silent?: boolean;
};

function extractRefusalFacts(err: unknown): {
	status: number | null;
	code: string;
	retryAfterMs: number | null;
	limit: number | null;
	silent: boolean;
} {
	const facts = cloudRefusalFacts(err);
	return {
		status: facts.status > 0 ? facts.status : null,
		code: facts.code ?? "",
		retryAfterMs: facts.retryAfterMs,
		limit: facts.limit,
		silent: facts.silent,
	};
}

export function cloudRecoveryAction(
	mode: CloudComputeMode,
): CloudRefusalAction {
	return {
		id: "new-chat",
		label: t("ui.chat.cloud_session.compute.new_chat", {
			speed: cloudModeLabel(mode),
		}),
		primary: true,
	};
}

export function cloudRefusalView(
	err: unknown,
	opts: {
		sessionStatus?: string | null;
		computeMode?: CloudComputeMode;
		phase?:
			| "create"
			| "steer"
			| "wake"
			| "patch"
			| "list"
			| "stop"
			| "delete"
			| "upload";
	} = {},
): CloudRefusalView {
	const { status, code, retryAfterMs, limit, silent } =
		extractRefusalFacts(err);
	const tryAgain: CloudRefusalAction = {
		id: "try-again",
		label: t("ui.chat.cloud_session.remedy.try_again"),
		primary: true,
	};
	const addCredits: CloudRefusalAction = {
		id: "add-credits",
		label: t("ui.chat.cloud_session.remedy.add_credits"),
		primary: true,
	};
	const base = {
		slug: "general",
		ariaLabel: "",
		title: null as string | null,
		actions: [tryAgain] as CloudRefusalAction[],
		retryAfterMs,
	};

	// `session_deleting` is silent on every phase (RFC §7.4 L570): user is already
	// deleting the session, so never paint generic copy or a retry CTA.
	if (
		code === "session_deleting" ||
		(code === "session_running" && opts.phase !== "patch") ||
		(silent && code !== "session_running")
	) {
		return {
			slug: "session-deleting",
			ariaLabel: "",
			title: null,
			body: "",
			actions: [],
			retryAfterMs: null,
			silent: true,
			silentRefetch: true,
		};
	}
	// PATCH 409 session_running → NEVER retry in a loop: offer `compute.next_wake` only.
	// Narrow to `session_running` (or uncoded conflict on compute patch) so
	// `session_terminal`/`run_limit` 409s are not swallowed as next-wake hints.
	if (
		opts.phase === "patch" &&
		(code === "session_running" ||
			(status === 409 && (!code || code === "conflict")))
	) {
		return {
			...base,
			slug: "next-wake",
			ariaLabel: t("ui.chat.cloud_session.compute.next_wake"),
			body: t("ui.chat.cloud_session.compute.next_wake"),
			actions: [],
			silentRefetch: true,
			nextWakeOnly: true,
		};
	}
	// A 409 from /wake means another tab already started the wake: quiet refetch only.
	if (
		opts.phase === "wake" &&
		status === 409 &&
		code !== "session_terminal" &&
		code !== "run_limit"
	) {
		return {
			...base,
			slug: "already-waking",
			ariaLabel: t("ui.chat.cloud_session.row.starting"),
			body: t("ui.chat.cloud_session.row.starting"),
			actions: [],
			silentRefetch: true,
		};
	}
	if (status === 401 || code === "login_required") {
		return {
			...base,
			slug: "sign-in",
			ariaLabel: t("ui.chat.cloud_session.row.sign_in"),
			title: null,
			body: t("ui.chat.cloud_session.row.sign_in"),
			actions: [
				{
					id: "sign-in",
					label: t("ui.chat.cloud_session.row.sign_in"),
					primary: true,
				},
			],
			retryAfterMs: null,
		};
	}
	if (code === "billing_exhausted_running") {
		return {
			...base,
			slug: "credits",
			ariaLabel: t("ui.chat.cloud_session.refusal.billing_exhausted_running"),
			body: t("ui.chat.cloud_session.refusal.billing_exhausted_running"),
			actions: [addCredits],
		};
	}
	// Check `billing_inactive` BEFORE `insufficient_credits` and scope
	// `insufficient_credits` to its exact machine code only (RFC §7.4 3f): an
	// unmapped 402 must never claim "Nothing was started or charged".
	if (code === "billing_inactive") {
		return {
			...base,
			slug: "billing",
			ariaLabel: t("ui.chat.cloud_session.refusal.billing_inactive"),
			body: t("ui.chat.cloud_session.refusal.billing_inactive"),
			actions: [
				{
					id: "open-billing",
					label: t("ui.chat.cloud_session.remedy.open_billing"),
					primary: true,
				},
			],
		};
	}
	if (code === "insufficient_credits") {
		return {
			...base,
			slug: "credits",
			ariaLabel: t("ui.chat.cloud_session.refusal.insufficient_credits"),
			body: t("ui.chat.cloud_session.refusal.insufficient_credits"),
			actions: [addCredits],
		};
	}
	if (code === "preview_not_enabled") {
		return {
			...base,
			slug: "preview",
			ariaLabel: t("ui.chat.cloud_session.refusal.preview_not_enabled"),
			body: t("ui.chat.cloud_session.refusal.preview_not_enabled"),
			actions: [],
			retryAfterMs: null,
		};
	}
	if (code === "cloud_images_unsupported" || code === "images_unsupported") {
		return {
			...base,
			slug: "images",
			ariaLabel: t("ui.chat.cloud_session.images.unsupported"),
			body: t("ui.chat.cloud_session.images.unsupported"),
			actions: [],
			retryAfterMs: null,
		};
	}
	// RFC §7.4 L570 mapping: `refusal.capacity_unavailable` + `remedy.try_again`
	// (`id: "try-again"`, works on both drafts and live sessions). The unpriced
	// `switch-faster` button belongs ONLY on the live shelf capacity banner that
	// displays the Faster hourly rate line beside it, never in this card.
	if (code === "capacity_unavailable" || code === "spot_unavailable") {
		return {
			...base,
			slug: "capacity",
			ariaLabel: t("ui.chat.cloud_session.refusal.capacity_unavailable"),
			body: t("ui.chat.cloud_session.refusal.capacity_unavailable"),
			actions: [tryAgain],
		};
	}
	if (
		code === "run_limit" ||
		code === "session_limit" ||
		code === "active_session_limit" ||
		code === "max_sessions"
	) {
		if (limit !== null) {
			const body = t("ui.chat.cloud_session.refusal.run_limit", {
				limit: String(limit),
			});
			return {
				...base,
				slug: "limit",
				ariaLabel: body,
				body,
				actions: [],
				retryAfterMs: null,
			};
		}
	}
	if (code === "attestation_unavailable") {
		return {
			...base,
			slug: "attestation",
			ariaLabel: t("ui.chat.cloud_session.refusal.attestation_unavailable"),
			body: t("ui.chat.cloud_session.refusal.attestation_unavailable"),
			actions: [tryAgain],
		};
	}
	if (code === "not_configured") {
		return {
			...base,
			slug: "not-configured",
			ariaLabel: t("ui.chat.cloud_session.refusal.not_configured"),
			body: t("ui.chat.cloud_session.refusal.not_configured"),
			actions: [tryAgain],
		};
	}
	// RFC §7.4 L570: wire codes `invalid_compute_mode` / `invalid_size` map to
	// `refusal.budget_scope` (contract mismatch — retry cannot fix it).
	if (
		code === "invalid_compute_mode" ||
		code === "invalid_size" ||
		code === "budget_scope"
	) {
		return {
			...base,
			slug: "budget-scope",
			ariaLabel: t("ui.chat.cloud_session.refusal.budget_scope"),
			body: t("ui.chat.cloud_session.refusal.budget_scope"),
			actions: [],
			retryAfterMs: null,
		};
	}
	if (code === "session_terminal") {
		const body = t("ui.chat.cloud_session.refusal.generic");
		return {
			...base,
			slug: "session-terminal",
			ariaLabel: body,
			body,
			// The shelf supplies the resolved session mode when rendering a live
			// refusal. Never guess a tier before the corresponding summary arrives.
			actions: opts.computeMode ? [cloudRecoveryAction(opts.computeMode)] : [],
			retryAfterMs: null,
		};
	}
	if (
		code === "admission_unavailable" ||
		code === "try_again_later" ||
		code === "rate_limited" ||
		status === 429 ||
		status === 503
	) {
		return {
			...base,
			slug: "busy",
			ariaLabel: t("ui.chat.cloud_session.refusal.try_again_later"),
			body: t("ui.chat.cloud_session.refusal.try_again_later"),
			actions: [tryAgain],
		};
	}

	const generic = t("ui.chat.cloud_session.refusal.generic");
	return {
		...base,
		slug: "generic",
		ariaLabel: generic,
		body: generic,
		actions: [tryAgain],
	};
}

// Silent upload refusals (session deleting, session running elsewhere, quiet
// refetch) must never paint an alert banner; generic/capacity refusals use the
// upload-scoped failure key rather than canvas local-copy preparation copy.
export function uploadFailureBody(err: unknown): string | null {
	const view = cloudRefusalView(err, { phase: "upload" });
	if (view.silent || view.silentRefetch) return null;
	if (view.body && view.slug !== "generic" && view.slug !== "capacity")
		return view.body;
	return t("ui.teamBridge.files.failed");
}

// Non-intake `queued`/`uploading` rows are healthy in-flight/staged work, not
// failures; only `failed` rows may claim "Upload failed".
export function uploadItemStatusLabel(
	item: Pick<CloudUploadItem, "status" | "intake">,
): string {
	if (item.intake) return t("ui.teamBridge.files.not_uploaded");
	if (item.status === "failed") return t("ui.teamBridge.files.failed");
	if (item.status === "uploading") return t("ui.teamBridge.files.uploading");
	return t("ui.teamBridge.files.attached");
}

/* ------------------------------------------------------------ state banners */

export type CloudSessionBannerModel =
	| { kind: "none" }
	| {
			kind:
				| "reclaiming"
				| "hibernating"
				| "sleeping"
				| "capacity"
				| "resumed"
				| "unsaved"
				| "stopping";
			text: string;
			ariaBusy: boolean;
			tone: "neutral" | "warning";
			showTryAgain: boolean;
			showSwitchFaster: boolean;
			showRestartCompute: boolean;
			showStartFromSaved: boolean;
			fastRate: string | null;
	  };

export function cloudSessionBannerModel(
	summary: Pick<
		CloudSessionSummary,
		"status" | "restoreState" | "reasonCode" | "computeMode"
	> | null,
	opts: {
		capacity?: CloudCapacity | null;
		locale?: string;
		/** Set only when a verified restore receipt has been observed for this wake. */
		restoreVerified?: boolean;
		/** Server `cost`/billing rate for Faster (string display `$0.13` via cloudModeDisplayRate). */
		lastSnapshotAt?: string | null;
	} = {},
): CloudSessionBannerModel {
	if (!summary) return { kind: "none" };
	const locale = opts.locale ?? "en";
	const fastRate = cloudModeDisplayRate("fast", opts.capacity ?? null, locale);
	const base = {
		text: "",
		ariaBusy: false,
		tone: "neutral" as "neutral" | "warning",
		showTryAgain: false,
		showSwitchFaster: false,
		showRestartCompute: false,
		showStartFromSaved: false,
		fastRate,
	};
	switch (summary.status) {
		case "provisioning":
			// Normal start and wake progress belongs to the shared transcript line.
			return { kind: "none" };
		case "reclaiming":
			return {
				...base,
				kind: "reclaiming",
				text: t("ui.chat.cloud_session.reclaim.restarting"),
				ariaBusy: true,
			};
		case "hibernating":
			return {
				...base,
				kind: "stopping",
				text: t("ui.chat.cloud_session.spot.stopping"),
				ariaBusy: true,
			};
		case "hibernated":
		case "sleeping":
			if (summary.restoreState === "history_only") {
				// RFC §7.4 3e L535: chat history is saved, file delta after last verified
				// snapshot was lost. On a HIBERNATED session `/wake` (Restart compute /
				// Start from saved changes) genuinely restarts compute from disk/snapshot.
				return {
					...base,
					kind: "unsaved",
					text: t("ui.chat.cloud_session.spot.unsaved"),
					tone: "warning",
					showRestartCompute: true,
					showStartFromSaved: Boolean(opts.lastSnapshotAt),
				};
			}
			return {
				...base,
				kind: "sleeping",
				text: t("ui.chat.cloud_session.sleeping.label"),
			};
		case "capacity_unavailable":
			return {
				...base,
				kind: "capacity",
				text: t("ui.chat.cloud_session.refusal.capacity_unavailable"),
				tone: "warning",
				showTryAgain: true,
				showSwitchFaster: fastRate !== null,
			};
		case "failed": {
			// P3 `IsCloudTerminalStatus` = {failed, deleting}: `failed` never wakes or
			// steers (`/wake` and `/steer` return 409 `session_terminal`), and RFC §5 L282
			// removes mid-session restart (`PATCH` 409s). Never emit a CTA that PATCHes
			// or wakes a terminal `failed` row, and never claim file loss on a verified
			// restore receipt.
			if (summary.restoreState === "restored") {
				return {
					...base,
					kind: "resumed",
					text: t("ui.chat.cloud_session.resume.resumed"),
				};
			}
			if (summary.restoreState === "history_only") {
				// P3 treats `failed` as terminal (`/wake` and `PATCH` both 409
				// `session_terminal`), so state the honest loss copy WITHOUT buttons
				// that cannot wake a terminal VM (never a silent no-op CTA).
				return {
					...base,
					kind: "unsaved",
					text: t("ui.chat.cloud_session.spot.unsaved"),
					tone: "warning",
					showRestartCompute: false,
					showStartFromSaved: false,
				};
			}
			return { kind: "none" };
		}
		case "running":
			if (opts.restoreVerified && summary.restoreState === "restored") {
				return {
					...base,
					kind: "resumed",
					text: t("ui.chat.cloud_session.resume.resumed"),
				};
			}
			return { kind: "none" };
		default:
			return { kind: "none" };
	}
}

/** Map server summary status to canonical row `status.code` so `sectionOf` files it correctly. */
export function cloudRowStatusFields(
	summary: Pick<CloudSessionSummary, "status" | "computeMode"> & {
		busy?: boolean | null;
		turnRunning?: boolean | null;
		requestAttention?: CloudSessionSummary["requestAttention"];
	},
): {
	status: { code: string; label: string };
	backgroundWork: boolean;
} {
	switch (summary.status) {
		case "provisioning":
			// RFC §7.1 L399: `Starting…` sits in `Running` while first setup runs.
			return {
				status: {
					code: "busy",
					label: t("ui.chat.cloud_session.row.starting"),
				},
				backgroundWork: true,
			};
		case "running": {
			const attention = summary.requestAttention;
			if (attention && (attention.pending || attention.open)) {
				const question = attention.question || !attention.pending;
				return {
					status: {
						code: question ? "answer" : "approval",
						label: question
							? t("ui.chat.ask_answer.eyebrow_waiting")
							: t("ui.chat.cloud_session.requests.waiting"),
					},
					backgroundWork: false,
				};
			}
			// Cross-lane v1 §2: an awake VM between turns (`busy`/`turn_running` false)
			// is NOT `Running` section membership; it belongs in Today/Yesterday.
			const activeTurn = summary.busy === true || summary.turnRunning === true;
			return {
				status: {
					code: activeTurn ? "busy" : "done",
					label: activeTurn ? cloudModeLabel(summary.computeMode) : "",
				},
				backgroundWork: false,
			};
		}
		default:
			// hibernating / reclaiming / hibernated / sleeping / capacity_unavailable /
			// failed / deleting are never `Running` (v1 §2) and never carry background work.
			return {
				status: { code: "done", label: "" },
				backgroundWork: false,
			};
	}
}

/**
 * `Switch to Faster` contract: PATCH `{compute_mode:"fast"}` THEN `/wake` when
 * `status ∈ SLEEPING` (`hibernated`/`capacity_unavailable`/`sleeping`). On 409
 * (`session_running` — another client already woke it), do NOT call `/wake`:
 * refetch silently and return the next-wake hint only.
 */
export async function runSwitchComputeModeAndWake(input: {
	sessionId: string;
	targetMode: CloudComputeMode;
	currentStatus?: string | null;
	/** false for `Compute speed on next wake` (PATCH only, never boot a VM now). */
	wakeNow?: boolean;
	patch: (args: {
		sessionId: string;
		computeMode: CloudComputeMode;
	}) => Promise<unknown>;
	wake: (args: { sessionId: string }) => Promise<unknown>;
	refetch: () => Promise<unknown> | unknown;
}): Promise<"woke" | "wake-requested" | "next-wake-hint" | "patch-only"> {
	const { sessionId, targetMode } = input;
	try {
		await input.patch({ sessionId, computeMode: targetMode });
	} catch (err) {
		const view = cloudRefusalView(err, { phase: "patch" });
		if (view.silentRefetch) {
			await input.refetch();
			return view.silent ? "patch-only" : "next-wake-hint";
		}
		throw err;
	}
	const s = input.currentStatus ?? null;
	const sleepLike =
		s === null ||
		s === "hibernated" ||
		s === "capacity_unavailable" ||
		s === "sleeping";
	if (input.wakeNow === false || !sleepLike) return "patch-only";
	try {
		await input.wake({ sessionId });
		return "woke";
	} catch (err) {
		const view = cloudRefusalView(err, { phase: "wake" });
		if (view.silentRefetch) {
			await input.refetch();
			return view.silent ? "patch-only" : "wake-requested";
		}
		throw err;
	}
}

/** Re-exported pure helper for callers checking cloud identity. */
export { isCloudSessionRow };

export type CloudSpeedChangeIntent =
	| { kind: "update-draft-mode"; mode: CloudComputeMode }
	| { kind: "save-default-only"; mode: CloudComputeMode }
	| { kind: "open-new-draft"; mode: CloudComputeMode }
	| { kind: "patch-next-wake"; mode: CloudComputeMode };

/**
 * Pure speed-choice routing per RFC §7.1 item 4 and §7.3:
 * - cloud draft: updates draft `computeTarget.mode` and closes menu.
 * - local/peer draft or non-cloud draft: saves cloud default ONLY (never flips destination).
 * - live cloud running/provisioning: opens a NEW draft pre-set to `{speed}` (never mutates live).
 * - live cloud hibernated/asleep: `PATCH {compute_mode}` for next wake (`Compute speed on next wake`).
 */
export function cloudSpeedChangeIntent(input: {
	placementKind: string;
	mode: CloudComputeMode;
	sessionStatus?: string | null;
}): CloudSpeedChangeIntent {
	if (input.placementKind === "cloud-draft")
		return { kind: "update-draft-mode", mode: input.mode };
	if (input.placementKind === "cloud") {
		if (isSleepLikeStatus(input.sessionStatus ?? null))
			return { kind: "patch-next-wake", mode: input.mode };
		return { kind: "open-new-draft", mode: input.mode };
	}
	if (input.placementKind === "draft" || input.placementKind === "local")
		return { kind: "save-default-only", mode: input.mode };
	// Live remote / gone / moving: open a new draft preset to that speed.
	return { kind: "open-new-draft", mode: input.mode };
}

export function isSleepLikeStatus(status: string | null): boolean {
	return (
		status === "hibernated" ||
		status === "sleeping" ||
		status === "capacity_unavailable"
	);
}

/**
 * Normalise a user-typed `owner/repo` or public HTTPS URL for `repo_url` on
 * `cloud_sessions.create`. Public HTTPS only; rejects embedded credentials,
 * loopback/private hosts and non-http schemes (no token paste in v1).
 */
export function normalizePublicRepoUrl(input: string): string | null {
	const raw = input.trim();
	if (!raw) return null;
	let candidate: string;
	if (/^[^/@\s:]+\/[^/@\s:]+$/.test(raw) && !raw.includes(":")) {
		candidate = `https://github.com/${raw}`;
	} else {
		candidate = raw;
	}
	try {
		const u = new URL(candidate);
		if (u.protocol !== "https:") return null;
		if (u.username || u.password) return null;
		const host = u.hostname.toLowerCase();
		if (
			host === "localhost" ||
			host === "127.0.0.1" ||
			host === "::1" ||
			host === "[::1]" ||
			host.startsWith("10.") ||
			host.startsWith("192.168.") ||
			host.startsWith("169.254.") ||
			/^172\.(1[6-9]|2\d|3[01])\./.test(host) ||
			!host.includes(".")
		)
			return null;
		const parts = u.pathname.split("/").filter(Boolean);
		if (parts.length < 2) return null;
		return `https://${host}/${parts[0]}/${parts[1].replace(/\.git$/, "")}`; // i18n: ignore URL construction, not prose copy
	} catch {
		return null;
	}
}

/** `owner/repo` label from a repo URL (`https://github.com/org/repo` -> `repo`). */
export function repoShortLabelFromUrl(
	url: string | null | undefined,
): string | null {
	if (!url) return null;
	try {
		const parts = new URL(url).pathname.split("/").filter(Boolean);
		return parts[1] ? parts[1].replace(/\.git$/, "") : null;
	} catch {
		return null;
	}
}
