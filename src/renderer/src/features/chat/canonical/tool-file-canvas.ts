import { t } from "@shared/i18n";
import {
	remoteOwnedId,
	useCanonicalSessionsStore,
} from "@shared/store/canonical-sessions-store";
import { showErrorToast } from "@shared/utils/toast-manager";
import { createContext, useMemo } from "react";
import { getFileName } from "../utils/get-file-name";
import { openPathInCanvas } from "../utils/open-in-canvas";
import { viewerFor } from "../utils/viewer-routing";

type Sessions = ReturnType<typeof useCanonicalSessionsStore.getState>;

// The parent owns the Canvas and serves its children's transcripts. Never
// infer local ownership from the absence of a remote marker, or resolve a
// child's portable spelling against its parent's working directory.
function local(state: Sessions, session: string, child?: string | null) {
	const { placementFacts, sessions } = state;
	return (
		(placementFacts[session]?.locality === "local" ||
			sessions.some(
				(row) => row.session_id === session && row.locality === "local",
			)) &&
		!remoteOwnedId(sessions, placementFacts, session) &&
		(!child || !remoteOwnedId(sessions, placementFacts, child))
	);
}

const rooted = (path: string) => path.startsWith("/") || path.startsWith("~/");
// Main's resolveUserPath understands POSIX paths, not URLs or drive letters.
const NON_LOCAL = /^(?:[a-z][a-z\d+.-]*:|\/\/)/i;
const portable = (path: string) =>
	!path.includes("\\") &&
	!NON_LOCAL.test(path.trimStart()) &&
	!path.includes("\0");

type ToolFileAction = (
	target: string,
	resultPath: string | null,
) => (() => void) | undefined;
export const ToolFileCanvas = createContext<ToolFileAction | null>(null);

/** Bind once per transcript, not one store subscription or stat per tool. */
export function useToolFileCanvas(
	owner: string | undefined,
	session: string | undefined,
	child: string | null | undefined,
	cwd: string | undefined,
): ToolFileAction | null {
	const enabled = useCanonicalSessionsStore(
		(state) =>
			!!owner &&
			!!session &&
			(!!child || owner === session) &&
			local(state, session, child),
	);
	const directory = useCanonicalSessionsStore((state) =>
		child
			? state.sessionsById[child]?.cwd
			: (cwd ?? (session ? state.sessionsById[session]?.cwd : null)),
	);
	return useMemo(() => {
		if (!enabled || !owner || !session) return null;
		const scope = {
			cwd:
				directory && portable(directory) && rooted(directory)
					? directory
					: undefined,
			isLocal: () =>
				local(useCanonicalSessionsStore.getState(), session, child),
		};
		return (target: string, resultPath: string | null) => {
			if (!portable(target)) return;
			// A recorded absolute result still names the file after a cwd change.
			const path = resultPath?.startsWith("/") ? resultPath : target;
			if (!portable(path) || (!rooted(path) && !scope.cwd) || !viewerFor(path))
				return;
			return async () => {
				try {
					if (await openPathInCanvas(owner, path, scope)) return;
				} catch {
					// A refused read and an unavailable bridge have the same remedy.
				}
				showErrorToast(
					t("ui.notices.files.open_failed", { name: getFileName(target) }),
				);
			};
		};
	}, [owner, session, child, enabled, directory]);
}
