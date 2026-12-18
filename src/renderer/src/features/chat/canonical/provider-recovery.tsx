import type { MessageInputHandle } from "@shared/components/composer/message-input";
import { Button } from "@shared/components/ui";
import { t } from "@shared/i18n";
import { useI18nLocale } from "@shared/i18n/use-locale";
import { type Ref, createContext, useContext } from "react";
import { SettingsAwareLink } from "../../settings/components/settings-aware-link";
import type { ProviderErrorAction } from "./provider-error-guidance";

/** A capability of a specific, writable chat pane. Never fall back to a global
 * active composer: a child reader or another pane can show the same failure. */
export type ProviderRecovery = {
	sessionId: string;
	switchModel: (anchor: HTMLElement) => void;
	askFailover: () => void;
};
export const ProviderRecoveryContext = createContext<ProviderRecovery | null>(
	null,
);

/** Bind both actions to the same pane as its status strip. `conversationId`
 * keys the editor and is deliberately not derived from the backend session ID. */
export function providerRecoveryForPane({
	writable,
	sessionId,
	conversationId,
	servingLocality,
	frontendId,
	onCommand,
	input,
}: {
	writable: boolean;
	sessionId?: string;
	conversationId: string;
	servingLocality?: "local" | "remote";
	frontendId?: string;
	onCommand?: (
		invocation: { name: "model"; args: string },
		anchor: HTMLElement,
	) => void;
	input?: Ref<MessageInputHandle>;
}): ProviderRecovery | null {
	if (
		!writable ||
		!sessionId ||
		frontendId !== sessionId ||
		servingLocality !== "local" ||
		!conversationId ||
		!onCommand ||
		!input ||
		typeof input === "function"
	)
		return null;
	return {
		sessionId,
		switchModel: (anchor) => onCommand({ name: "model", args: "" }, anchor),
		askFailover: () => input.current?.draftFailoverQuestion(conversationId),
	};
}

export const PROVIDER_ACTION_CLASS =
	"h-auto min-h-8 max-w-full whitespace-normal break-words py-1.5 text-start";

/** Recovery is adjacent to, never inside, the details button. */
export function ProviderActions({
	action,
	quota,
	switchModel = quota,
}: {
	action?: ProviderErrorAction | null;
	quota: boolean;
	switchModel?: boolean;
}) {
	useI18nLocale();
	const recovery = useContext(ProviderRecoveryContext);
	const showSwitch = Boolean(switchModel && recovery);
	const showAskFailover = Boolean(showSwitch && quota);
	if (!action && !showSwitch) return null;
	return (
		<div
			className="mt-1 flex min-w-0 flex-wrap items-center gap-2"
			data-provider-actions=""
		>
			{showSwitch && recovery ? (
				<Button
					type="button"
					className={PROVIDER_ACTION_CLASS}
					variant="primary"
					size="sm"
					onClick={(event) => recovery.switchModel(event.currentTarget)}
				>
					{t("ui.chat.header.session_model_switch")}
				</Button>
			) : null}
			{showAskFailover && recovery ? (
				<Button
					type="button"
					className={PROVIDER_ACTION_CLASS}
					variant="tonal"
					size="sm"
					onClick={recovery.askFailover}
				>
					{t("ui.chat.canonical.notice.ask_failover")}
				</Button>
			) : null}
			{action ? (
				<Button
					className={PROVIDER_ACTION_CLASS}
					variant={showSwitch ? "ghost" : "secondary"}
					size="sm"
					asChild
				>
					<SettingsAwareLink to={action.to}>{action.label}</SettingsAwareLink>
				</Button>
			) : null}
		</div>
	);
}
