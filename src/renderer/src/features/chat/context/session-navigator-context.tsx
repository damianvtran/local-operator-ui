/**
 * Lightweight session-navigation seam for inline session-mention pills in
 * markdown surfaces (`MarkdownRenderer`, `ProjectMarkdown`).
 *
 * WHY A CONTEXT AND NOT `useNavigate()`. Markdown renderers mount in
 * Storybook, isolated tests, and passive surfaces without a React Router
 * ancestor. Providing a single memoized opener at the app shell (`app.tsx`)
 * mirrors `CanvasPaneProvider`: inside the shell every session pill routes
 * through `openConversation(navigate, sessionId)`, while surfaces outside the
 * provider read `null` and degrade cleanly without requiring a Router.
 */

import type { FC, ReactNode } from "react";
import { createContext, useContext } from "react";

export type SessionNavigator = (sessionId: string) => void;

const SessionNavigatorContext = createContext<SessionNavigator | null>(null);

export const SessionNavigatorProvider: FC<{
	navigate: SessionNavigator | null;
	children: ReactNode;
}> = ({ navigate, children }) => (
	<SessionNavigatorContext.Provider value={navigate}>
		{children}
	</SessionNavigatorContext.Provider>
);

/** The session opener for this subtree, or `null` when session navigation is unavailable. */
export const useSessionNavigator = (): SessionNavigator | null =>
	useContext(SessionNavigatorContext);
