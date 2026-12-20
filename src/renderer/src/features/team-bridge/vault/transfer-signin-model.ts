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

/**
 * What THIS banner has done since it mounted.
 *
 * `null` until the member presses Sign in here. A settled state the shared
 * session already held (a sign-in finished in Settings an hour ago) is not this
 * banner's to explain, so without a press the banner reads idle.
 *
 * `checkedOperation` is the id of the successful operation whose status
 * re-read has answered. It is what separates "finishing" (the re-read is in
 * flight) from "signed in, but the runtime still says no key" - the second is a
 * real state (the key publish failed) and must not loop back to a bare "Sign in"
 * as if nothing had happened.
 */
export type TransferSigninAttempt = {
	checkedOperation: string | null;
} | null;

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
	attempt: TransferSigninAttempt;
}): TransferSigninView {
	const { required, flow, attempt } = input;
	if (!required) return { kind: "hidden" };
	/*
	 * A RUNNING FLOW IS SHOWN WHOEVER STARTED IT. It is the one Radient sign-in
	 * on this machine (the session is shared with Settings), so offering a second
	 * "Sign in" beside it would only supersede the flow the member is finishing.
	 */
	if (flow.phase === "starting" || flow.phase === "active") {
		return { kind: "signing_in", openFailed: flow.openFailed };
	}
	if (flow.phase !== "settled" || attempt === null) {
		return { kind: "idle", failure: null, notCleared: false };
	}
	const operation = flow.operation;
	if (operation?.state === "succeeded") {
		return attempt.checkedOperation === operation.id
			? { kind: "idle", failure: null, notCleared: true }
			: { kind: "finishing" };
	}
	return {
		kind: "idle",
		failure: flow.error ?? operation?.message ?? null,
		notCleared: false,
	};
}
