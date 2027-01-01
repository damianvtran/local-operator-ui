import { backendLoadErrorMessage } from "@shared/api/local-operator/backend-error";
import { t } from "@shared/i18n";
import { hubLifecycleRefusal } from "./hub-lifecycle";

const REFUSAL_KEYS = {
	archive_required: "ui.hub.lifecycle.refusal.archive_required",
	item_archived: "ui.hub.lifecycle.refusal.item_archived",
	already_current_revision: "ui.hub.lifecycle.refusal.already_current_revision",
	revision_not_found: "ui.hub.lifecycle.refusal.revision_not_found",
	precondition_required: "ui.hub.lifecycle.refusal.precondition_required",
	remote_revision_changed: "ui.hub.lifecycle.refusal.remote_revision_changed",
	unsupported_precondition: "ui.hub.lifecycle.refusal.unsupported_precondition",
	not_owner: "ui.hub.lifecycle.refusal.not_owner",
	insufficient_role: "ui.hub.lifecycle.refusal.insufficient_role",
	not_a_member: "ui.hub.lifecycle.refusal.not_a_member",
	revision_bundle_unavailable:
		"ui.hub.lifecycle.refusal.revision_bundle_unavailable",
	unsupported: "ui.hub.lifecycle.unsupported",
} as const;

/**
 * The sentence a failed lifecycle/rollback call renders. Structured refusals
 * name themselves; an older backend's unknown-op answer becomes the quiet
 * "update Local Operator" message; everything else keeps the shared diagnosis.
 */
export const hubLifecycleErrorMessage = (error: unknown): string => {
	const refusal = hubLifecycleRefusal(error);
	if (refusal) return t(REFUSAL_KEYS[refusal]);
	return backendLoadErrorMessage(t("ui.hub.lifecycle.refusal.generic"), error);
};

export const isHubLifecycleUnsupported = (error: unknown): boolean =>
	hubLifecycleRefusal(error) === "unsupported";
