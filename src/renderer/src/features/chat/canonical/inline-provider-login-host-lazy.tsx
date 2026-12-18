import { lazy } from "react";

/**
 * The trusted host, loaded on first use.
 *
 * ONLY THE APP SHELL (`src/main.tsx`) may import this module. It holds the one
 * dynamic import of `inline-provider-login-host.tsx`, so the plugin shelf, the
 * integrations controller and the brand artwork stay in a chunk of their own that
 * is fetched when the first provider-login card renders, not with the chat view.
 * Nothing in the transcript graph may reach it:
 * `inline-provider-login-bundle-isolation.test.mjs` fails if anything does.
 */
export const LazyInlineProviderLoginHost = lazy(() =>
	import("./inline-provider-login-host").then((module) => ({
		default: module.InlineProviderLoginHost,
	})),
);
