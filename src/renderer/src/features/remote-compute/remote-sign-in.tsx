/**
 * The Radient sign-in, started only when a user presses the row.
 *
 * WHY IT IS A COMPONENT RATHER THAN A HOOK ON THE PICKER. `useRadientSessionIssue`
 * owns a polled `accounts.list` read; mounting it on every conversation's device
 * control would put that poll behind a control that is on screen for every chat, for
 * a state (signed out of Radient) most windows are never in. So the hook mounts only
 * for the press that needs it, which is the same discipline the phone-access block
 * records for the identical hook.
 *
 * WHAT IT RENDERS: nothing. The surface that pressed it owns the visible state (the
 * row's spinner, the sheet's sentence), and a second spinner inside a dialog the
 * press did not open would be two widgets for one wait. `onSettled` is what lets the
 * presser re-read and clear its own state.
 */

import {
	type RadientSignInOutcome,
	useRadientSessionIssue,
} from "@shared/hooks/use-radient-session-issue";
import { type FC, type MutableRefObject, useEffect, useRef } from "react";

export type RemoteSignInProps = {
	onSettled: (outcome?: RadientSignInOutcome) => void;
	/** Optional imperative cancel handle updated while this flow is mounted. */
	cancelRef?: MutableRefObject<(() => void) | null>;
};

export const RemoteSignIn: FC<RemoteSignInProps> = ({
	onSettled,
	cancelRef,
}) => {
	const { start, cancel, lastOutcome } = useRadientSessionIssue();
	const started = useRef(false);
	const settledSeq = useRef(0);
	const onSettledRef = useRef(onSettled);
	onSettledRef.current = onSettled;

	useEffect(() => {
		if (!cancelRef) return;
		cancelRef.current = cancel;
		return () => {
			if (cancelRef.current === cancel) cancelRef.current = null;
		};
	}, [cancel, cancelRef]);

	useEffect(() => {
		if (started.current) return;
		started.current = true;
		start();
	}, [start]);

	useEffect(() => {
		// Settle ONLY when the flow started by this mount records a real terminal
		// outcome (`succeeded`, `cancelled`, or `failed`), never on initial mount
		// before `start()`'s queued state transition has committed.
		if (!lastOutcome || lastOutcome.seq === settledSeq.current) return;
		settledSeq.current = lastOutcome.seq;
		onSettledRef.current(lastOutcome.outcome);
	}, [lastOutcome]);

	return null;
};
