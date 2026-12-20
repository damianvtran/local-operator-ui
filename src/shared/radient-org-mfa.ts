/**
 * Pure contract helpers for Radient organization-enforced two-step verification
 * (org MFA) verdicts and HTTP 403 refusals.
 *
 * Kept free of React, DOM, and renderer config imports so every desktop surface
 * (composer callout, Settings account/providers, Remote Compute, Team Bridge,
 * Guard, quota resend) and Node contract tests share one classification and one
 * defensive sanitizer.
 */

import { sanitizeOrgName } from "./guard-consent";

/** Maximum sanitized display length for an organization name in auth verdicts. */
export const MAX_VERDICT_ORG_NAME_RUNES = 80;

/** Dead-grant `radient_login.reason` values emitted for org-enforced MFA. */
export type RadientOrgMfaReason =
	| "mfa_enrollment_required"
	| "mfa_reauth_required";

/** HTTP 403 error codes emitted on hybrid org-MFA refusals across desktop APIs. */
export type OrgMfaRefusalCode =
	| "org_mfa_enrollment_required"
	| "org_mfa_reauth_required";

export const ORG_MFA_ENROLLMENT_REQUIRED_CODE =
	"org_mfa_enrollment_required" as const;
export const ORG_MFA_REAUTH_REQUIRED_CODE = "org_mfa_reauth_required" as const;

const RADIENT_PROVIDER_ID = "radient";

/**
 * Terminal escape sequences (7-bit and 8-bit ANSI CSI, OSC terminated by BEL,
 * ST, or end-of-string, and 2-byte ESC sequences) stripped before
 * `sanitizeOrgName` so stripping the bare ESC byte alone never leaks printable
 * sequence payloads (e.g. `[31m` or `]8;;https://...`) into rendered prose.
 */
const ANSI_ESCAPE_SEQUENCES =
	// biome-ignore lint/suspicious/noControlCharactersInRegex: stripping ANSI escape sequences is the purpose of this pattern.
	/\u001b\[[0-?]*[ -/]*[@-~]|\u009b[0-?]*[ -/]*[@-~]|\u001b\][^\u0007\u001b]*(?:\u0007|\u001b\\|$)|\u009d[^\u0007\u001b\u009c]*(?:\u0007|\u001b\\|\u009c|$)|\u001b[@-Z\\-_]/g;

/** Narrow an arbitrary backend `radient_login.reason` to a known org-MFA reason, or `null`. */
export function parseRadientOrgMfaReason(
	reason: unknown,
): RadientOrgMfaReason | null {
	if (
		reason === "mfa_enrollment_required" ||
		reason === "mfa_reauth_required"
	) {
		return reason;
	}
	return null;
}

/** True when a desktop error code is one of the HTTP 403 org-MFA refusal codes. */
export function isOrgMfaRefusalCode(code: unknown): code is OrgMfaRefusalCode {
	return (
		code === ORG_MFA_ENROLLMENT_REQUIRED_CODE ||
		code === ORG_MFA_REAUTH_REQUIRED_CODE
	);
}

/** Map a 403 org-MFA refusal code to its corresponding verdict reason. */
export function orgMfaReasonForRefusalCode(
	code: OrgMfaRefusalCode,
): RadientOrgMfaReason {
	return code === ORG_MFA_REAUTH_REQUIRED_CODE
		? "mfa_reauth_required"
		: "mfa_enrollment_required";
}

/**
 * Defensively sanitize an organization name from an auth status payload.
 *
 * Strips ANSI CSI/OSC/ESC terminal sequences first, then C0/C1 controls, bidi
 * overrides/isolates, invisible format code points, and private-use markers via
 * `sanitizeOrgName`, then caps by Unicode code points to
 * `MAX_VERDICT_ORG_NAME_RUNES` without splitting surrogate pairs and re-validates
 * visible characters so mark-only truncation collapses to `null`.
 */
export function sanitizeVerdictOrgName(value: unknown): string | null {
	if (typeof value !== "string") return null;
	const stripped = value.replace(ANSI_ESCAPE_SEQUENCES, "");
	const cleaned = sanitizeOrgName(stripped);
	if (!cleaned) return null;
	const capped = Array.from(cleaned)
		.slice(0, MAX_VERDICT_ORG_NAME_RUNES)
		.join("");
	const visible = sanitizeOrgName(capped);
	return visible || null;
}

export type NonTunnelCalloutRelevanceInput = {
	/** Active conversation model provider (`effective_model ?? selected_model`), when known. */
	activeProvider?: string | null;
	/** Session `model_access` provider, when published. */
	modelAccessProvider?: string | null;
	/** Machine default hosting provider from cached config, when known. */
	defaultHosting?: string | null;
	/** Current composer send-error code, if any. */
	sendErrorCode?: string | null;
};

/**
 * Whether a non-tunnel composer (`tunnel_remedy == null`) should show the
 * Radient session issue callout for the current conversation.
 *
 * When a tunnel IS configured, the dead Radient credential affects the whole
 * machine's remote connector so the callout renders regardless of the active
 * conversation. When NO tunnel is configured, users chatting with another
 * provider (Anthropic, OpenAI, Ollama) are not interrupted unless this
 * conversation uses Radient or just hit a Radient/org-MFA dead-grant refusal.
 */
export function isNonTunnelCalloutRelevant(
	input: NonTunnelCalloutRelevanceInput,
): boolean {
	if (
		isOrgMfaRefusalCode(input.sendErrorCode) ||
		parseRadientOrgMfaReason(input.sendErrorCode) !== null ||
		input.sendErrorCode === "radient_credential_refused" ||
		input.sendErrorCode === "radient_auth_required"
	) {
		return true;
	}
	if (input.modelAccessProvider === RADIENT_PROVIDER_ID) {
		return true;
	}
	if (typeof input.activeProvider === "string" && input.activeProvider !== "") {
		return input.activeProvider === RADIENT_PROVIDER_ID;
	}
	if (typeof input.defaultHosting === "string" && input.defaultHosting !== "") {
		return input.defaultHosting === RADIENT_PROVIDER_ID;
	}
	return false;
}
