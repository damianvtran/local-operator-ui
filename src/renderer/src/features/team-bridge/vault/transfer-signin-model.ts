import type { SignInState } from "@features/providers/sign-in-flow";

/**
 * THE ONE-TIME SIGN-IN THAT TURNS ON CREDENTIAL TRANSFERS, as a pure reading.
 *
 * The runtime creates a computer's transfer key only during a fresh Radient
 * browser sign-in (the approved trust boundary). A member who signed in before
 * transfers went live has no key until they sign in once more, and the status
 * read says so with `transfer.state === "signin_required"`. The banner offers
 * exactly that sign-in, through the SAME per-provider sign-in session the
 * providers panel uses (`sign-in-sessions.ts`), so a flow started in Settings
 * shows here and the other way round, and there is only ever one Radient flow.
 *
 * Kept free of React so every state is pinned by `scripts/team-bridge-transfer-
 * signin.test.mjs` without a renderer.
 */

/** The Radient provider id: the backend's `POST /v1/auth/login` key. */
export const TRANSFER_SIGNIN_PROVIDER = "radient";

export type TransferSigninView =
	/** Nothing to draw: the runtime did not ask for the sign-in. */
	| { kind: "hidden" }
	/**
	 * The offer. `failure` is the backend's own sentence for a sign-in that did
	 * not finish (reused verbatim, as every sign-in surface does); `notCleared`
	 * is a completed sign-in after which the runtime still reports no key.
	 */
	| { kind: "idle"; failure: string | null; notCleared: boolean }
	/** A Radient sign-in is running; the browser holds the next step. */
	| { kind: "signing_in"; openFailed: boolean }
	/** The sign-in succeeded and the status re-read has not answered yet. */
	| { kind: "finishing" };

export function transferSigninView(input: {
	required: boolean;
	flow: SignInState;
	/** Show only this banner's own failure or no-key receipt. */
	attemptedHere: boolean;
	/** Even a sign-in in Settings can make the cached offer stale. */
	checking: boolean;
}): TransferSigninView {
	const { required, flow, attemptedHere, checking } = input;
	if (!required) return { kind: "hidden" };
	/*
	 * A RUNNING FLOW IS SHOWN WHOEVER STARTED IT. It is the one Radient sign-in
	 * on this machine (the session is shared with Settings), so offering a second
	 * "Sign in" beside it would only supersede the flow the member is finishing.
	 */
	if (flow.phase === "starting" || flow.phase === "active") {
		return { kind: "signing_in", openFailed: flow.openFailed };
	}
	if (checking) return { kind: "finishing" };
	if (flow.phase !== "settled" || !attemptedHere) {
		return { kind: "idle", failure: null, notCleared: false };
	}
	const operation = flow.operation;
	if (operation?.state === "succeeded") {
		return { kind: "idle", failure: null, notCleared: true };
	}
	return {
		kind: "idle",
		failure: flow.error ?? operation?.message ?? null,
		notCleared: false,
	};
}
