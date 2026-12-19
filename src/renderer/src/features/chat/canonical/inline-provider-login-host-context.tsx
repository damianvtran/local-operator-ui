import { type ComponentType, createContext, useContext } from "react";
import type { InlineProviderLogin } from "./inline-ui-parts";

/**
 * The trusted host adapter, INJECTED by the app shell rather than imported by the
 * transcript.
 *
 * WHY. The adapter resolves its facts from the plugin shelf, the integrations
 * controller and 65 brand images, none of which the transcript otherwise needs.
 * Importing it from `inline-ui-host.tsx` put that whole stack in every bundle of
 * `CanonicalTranscript`: the eager chat chunk grew by the plugin pages (the app
 * lazy-loads those routes for exactly this reason) and every suite that bundles
 * the transcript with its own alias and loader set failed on `@assets` / `.png`.
 * A context with a null default keeps the transcript graph free of it, follows
 * the pattern `ProviderRecoveryContext` and `InlineQuotesContext` already set,
 * and needs no module-global state that could leak between tests or windows.
 *
 * Null (the default, and every window the shell did not provide) means "no
 * trusted host here": the gate then shows the localized Settings destination, the
 * same deterministic guidance an old viewer gets. The host is never inferred from
 * the payload.
 */
export type InlineProviderLoginHostComponent = ComponentType<{
	value: InlineProviderLogin;
}>;

const InlineProviderLoginHostContext =
	createContext<InlineProviderLoginHostComponent | null>(null);

export const InlineProviderLoginHostProvider =
	InlineProviderLoginHostContext.Provider;

export function useInlineProviderLoginHost(): InlineProviderLoginHostComponent | null {
	return useContext(InlineProviderLoginHostContext);
}
