import {
	type McpPluginLoginIntent,
	consumeCurrentProviderLoginIntent,
} from "@features/chat/canonical/inline-provider-login-intent";
import {
	mcpPluginLoginIdentity,
	resolveMcpPluginLogin,
} from "@features/chat/canonical/inline-provider-login-model";
import { wrapPluginAction } from "@features/plugins/plugin-tile";
import {
	pluginGridClass,
	pluginsQueryKey,
	usePluginDirectory,
} from "@features/plugins/plugins-page";
import {
	type ProviderSetupController,
	useProviderSetupController,
} from "@features/plugins/use-provider-setup";
import { t } from "@shared/i18n";
import { useI18nLocale } from "@shared/i18n/use-locale";
/**
 * Settings > Plugins: release-owned discovery and configured MCP servers in
 * one grid. The MCP controller remains authoritative for management.
 *
 * ## What this page is for
 *
 * Seeing which integrations work, fixing the ones that do not, and adding or
 * removing them - on a fresh install as much as on a machine with fifty chats.
 * The rendering decisions live in `integrations/integration-model.ts` (pure,
 * unit-tested), the data in `integrations/use-integrations.ts`, and this file
 * only composes them. What changed from the version it replaces (design audit
 * § 4, UX walk U5/U6/U8):
 *
 * - It reads the SESSIONLESS catalog when the backend has one (`mcp_catalog`),
 *   so adding, testing and signing in need no chat, no runtime and no model.
 *   The session route stays as the fallback for older backends, rendered
 *   through the same rows.
 * - Configured tiles say their status in plain words with a dot beside them,
 *   and lead with ONE action the backend says this row can take. Everything
 *   else is in the overflow.
 * - No wire vocabulary in primary text: no `cold`, `auth-required`, `stdio`,
 *   `http` or "transport".
 * - The list re-reads only while something on it is moving, and a control's
 *   answer is written straight into the cache.
 *
 * Three things about how the operator ARRIVES here survive unchanged, because
 * they are one flow - find the server, see which is broken, fix it:
 *
 * - `?mcp=<argument>` is RESOLVED against the loaded list
 *   (`resolveMcpServerTarget`), so `/mcp reauth hubspot` lands on `hubspot`,
 *   and an argument that names nothing says so.
 * - The same search and Installed filter reach managed, custom and imported rows.
 * - On the session-route fallback with no active conversation, the section
 *   still borrows the newest roster row and says which.
 */

import { DesktopControlError } from "@shared/api/local-operator/desktop-api";
import { Spinner } from "@shared/components/common/spinner";
import { Alert, Button } from "@shared/components/ui";
import { showInfoToast } from "@shared/utils/toast-manager";
import { useQueryClient } from "@tanstack/react-query";
import { Plus } from "lucide-react";
import type { FC } from "react";
import {
	useCallback,
	useEffect,
	useId,
	useLayoutEffect,
	useMemo,
	useRef,
	useState,
} from "react";
import { useNavigate } from "react-router-dom";
import type { DesktopPlugin } from "../../../../../shared/desktop-control-contract";
import type { McpFailurePhase } from "../../chat/components/run-details/mcp-failure";
import { resolveMcpServerTarget } from "../mcp-settings-target";
import { closeSettingsDialog } from "../settings-dialog-store";
import {
	AddIntegrationForm,
	type AddIntegrationValues,
} from "./integrations/add-integration-form";
import {
	FOCUS_WATCH_MS,
	type FocusHoldVerdict,
	focusHoldCandidate,
	focusHoldPointerEnds,
	focusHoldRead,
	focusHoldWatchDelay,
} from "./integrations/integration-focus";
import { IntegrationKeyDialog } from "./integrations/integration-key-dialog";
import {
	type IntegrationRow as IntegrationRowData,
	type OverflowItem,
	type PrimaryAction,
	integrationFailureMessage,
	isSignInAction,
	offersKey,
	primaryAction,
	runningOperationFor,
	visibleIntegrationIdentity,
} from "./integrations/integration-model";
import {
	IntegrationRow,
	type RowConfirm,
} from "./integrations/integration-row";
import {
	IntegrationSignInDialog,
	type SignInPhase,
} from "./integrations/integration-sign-in-dialog";
import { useIntegrations } from "./integrations/use-integrations";

/** The dialog open over the list, if any. */
type DeclarationTarget = {
	name: string;
	identity: string;
	grouped: boolean;
	/** Inline intents also pin credential state and the currently allowed actions. */
	providerLoginIdentity?: string;
};

const declarationMatches = (
	row: IntegrationRowData,
	target: DeclarationTarget,
): boolean =>
	row.name === target.name &&
	visibleIntegrationIdentity(row) === target.identity &&
	(target.providerLoginIdentity === undefined ||
		mcpPluginLoginIdentity(row) === target.providerLoginIdentity);

type Dialog = DeclarationTarget &
	(
		| { kind: "sign_in"; action: "login" | "reauth" }
		| { kind: "key"; keyNames: string[] }
	);

/** The phase a control is worded as when it fails. */
const PHASE: Record<string, McpFailurePhase> = {
	test: "test",
	connect: "reconnect",
	disconnect: "disconnect",
	reload: "reload",
	remove: "remove",
	sign_out: "disconnect",
	cancel: "cancel", // i18n: ignore action-id token mapped to another action id
	login: "grant",
	reauth: "grant",
};

/**
 * One armed deferred focus move (U12, U18, U21): the row it follows, and how far it
 * may keep following it.
 */
type FocusMove = {
	name: string;
	/**
	 * A COMPLETED sign-in is the one close whose opener is guaranteed to be gone
	 * (`closeSignIn`), so this move waits for the row to stop offering Sign in before
	 * it lands anywhere (U12).
	 */
	waitForSignIn: boolean;
	until: number;
	/**
	 * The control this move has already landed on, once it has (U21). Its presence is
	 * what tells a later read that this is a payload arriving AFTER the move rather
	 * than the move itself - and the row it targets can have been mounted again under
	 * it in between, which is the whole of U21.
	 */
	landedOn?: HTMLElement | null;
	/**
	 * How many re-MOUNTS this move has followed (QA round 2, Q1; UX U31). Counted in
	 * state rather than derived because it is the ONLY bound on how far the move's
	 * window can be extended: the deadline itself is re-anchored while the row moves,
	 * so a row that is mounted again under the move over and over is given up on by
	 * `FOCUS_REANCHOR_CAP` rather than by a clock that expires mid-operation. It
	 * counts re-mounts and not candidate changes, which is what `focusHoldRead`
	 * spends it on (agent review round 3, MINOR 5).
	 */
	reanchors: number;
};

type ManagementProps = {
	sessionId?: string;
	home?: boolean;
	/** The verbatim `/mcp <argument>`, not a catalogue id. */
	highlightServer?: string;
	requestNonce?: number;
	/** Trusted inline intent; the current catalog must prove it again here. */
	providerLoginIntent?: McpPluginLoginIntent | null;
};

export const McpManagementSection: FC<ManagementProps> = ({
	sessionId,
	home = false,
	highlightServer,
	requestNonce,
	providerLoginIntent = null,
}) => {
	const setupController = useProviderSetupController();
	return (
		<PluginsManagement
			// A dialog or confirm for one folder must never migrate to the next.
			key={`${sessionId ?? ""}:${home ? "home" : "workspace"}`}
			sessionId={home ? undefined : sessionId}
			home={home}
			highlightServer={highlightServer}
			requestNonce={requestNonce}
			providerLoginIntent={providerLoginIntent}
			setupController={setupController}
		/>
	);
};

// The chat link helpers also import the canvas viewer registry (including
// editor languages). Resolve them only for an actual link action, never for
// opening Settings. The same helpers still own routing and refusal feedback.
const openLocalTarget = async (path: string) =>
	(await import("@features/chat/utils/link-open")).openLocalTarget(path);
const openUrlTarget = async (url: string) =>
	(await import("@features/chat/utils/link-open")).openUrlTarget(url);

const NO_SERVERS: readonly IntegrationRowData[] = [];

const PluginsManagement: FC<
	ManagementProps & {
		setupController: ProviderSetupController;
	}
> = ({
	sessionId,
	highlightServer,
	requestNonce,
	providerLoginIntent = null,
	setupController,
}) => {
	useI18nLocale();
	const heading = useId();
	const queryClient = useQueryClient();
	const integrations = useIntegrations({ sessionId });
	const { document, control, readDocument } = integrations;
	const navigate = useNavigate();
	const servers = document?.servers ?? NO_SERVERS;
	const operations = document?.operations ?? [];
	const projectScopeAvailable = document?.project_scope_available ?? false;

	const [confirm, setConfirm] = useState<
		(DeclarationTarget & NonNullable<RowConfirm>) | null
	>(null);
	const [standaloneMenu, setStandaloneMenu] = useState<string | null>(null);
	const standaloneConfirm = confirm?.grouped ? null : confirm?.identity;
	const directory = usePluginDirectory({
		servers,
		// Reparenting unmounts the whole row, including the menu portal and
		// Escape owner. Defer only that move, never a live catalogue read.
		keepStandalone: (row) => {
			if (!standaloneMenu && !standaloneConfirm) return false;
			const identity = visibleIntegrationIdentity(row);
			return identity === standaloneMenu || identity === standaloneConfirm;
		},
		setupController,
		catalogCwd: integrations.catalogCwd,
		resolvingCwd: integrations.resolvingCwd,
		catalogManagementAvailable:
			integrations.route === "catalog" &&
			!integrations.isError &&
			!integrations.resolvingCwd,
	});
	const { clearFilters } = directory;
	const visible = directory.visible.flatMap((entry) =>
		entry.kind === "configured" ? [entry.server] : entry.servers,
	);
	const [showAdd, setShowAdd] = useState(false);
	const [pending, setPending] = useState<string | null>(null);
	const [failures, setFailures] = useState<Record<string, string>>({});
	const [dialog, setDialog] = useState<Dialog | null>(null);
	const [signIn, setSignIn] = useState<SignInPhase>({ kind: "starting" });
	const [signInOperation, setSignInOperation] = useState<string | null>(null);
	const [directSignIn, setDirectSignIn] = useState<
		| (DeclarationTarget & {
				action: "login" | "reauth";
				operationId: string | null;
		  })
		| null
	>(null);
	const [keyFailure, setKeyFailure] = useState<string | null>(null);
	const [keySaving, setKeySaving] = useState(false);
	const handledProviderLogin = useRef<number | null>(null);
	const [pendingInstallSignIn, setPendingInstallSignIn] = useState<
		string | null
	>(null);

	/*
	 * FOCUS PLUMBING (U5, Q3). Round 1 found the page returning focus to
	 * `<body>` after almost every action, so a keyboard user restarted from the
	 * top of a very long settings page. Each map below holds the control that
	 * should get focus back, by the row it belongs to:
	 *
	 * - `rowPrimaryRefs` / `rowOverflowRefs`: the row's two focusable controls;
	 * - `addSlotRef`: the header's Add integration, the fallback when a list
	 *   becomes empty;
	 * - `dialogReturn`: the opener or its menu trigger. A late grouping can
	 *   replace that button while the dialog itself still owns focus.
	 */
	const rowPrimaryRefs = useRef<Record<string, HTMLButtonElement | null>>({});
	const rowOverflowRefs = useRef<Record<string, HTMLButtonElement | null>>({});
	const dialogReturn = useRef<HTMLElement | null>(null);
	// A late shelf can move a focused server into a provider card. React then
	// replaces the DOM node despite its key. Carry focus across that commit
	// only, and only between the same action on the same visible declaration.
	const movingControl = useRef<{
		identity: string;
		grouped: boolean;
		action?: string;
		opener: boolean;
	} | null>(null);
	useLayoutEffect(() => {
		movingControl.current = null;
	});
	const buttonRef =
		(
			refs: typeof rowPrimaryRefs,
			name: string,
			identity: string,
			grouped: boolean,
		) =>
		(element: HTMLButtonElement | null) => {
			const previous = refs.current[name];
			const { activeElement, body } = window.document;
			if (
				!element &&
				previous &&
				(previous === activeElement || previous === dialogReturn.current)
			) {
				movingControl.current = {
					opener: previous === dialogReturn.current,
					identity,
					grouped,
					action: previous.dataset.integrationAction,
				};
			}
			refs.current[name] = element;
			const moving = movingControl.current;
			if (
				element &&
				moving?.identity === identity &&
				moving.grouped !== grouped &&
				moving.action === element.dataset.integrationAction
			) {
				if (moving.opener) dialogReturn.current = element;
				else if (activeElement === body) element.focus();
			}
		};
	/*
	 * The row's own `<li>`, by row name: what says whether a pointer press landed
	 * INSIDE the row whose move is armed (UX round 4, U33; QA round 4, Q-1). The two
	 * maps above hold the row's controls, and a control is not the row: the reader
	 * can press the row's own prose, its confirm, or the list between its controls,
	 * and none of those may end the move. This is the same ref-map idiom the two
	 * above already use, because a row that has no control yet - the frame a
	 * `connecting` row has no primary in - still has its element and still has to be
	 * distinguishable from the page around it.
	 */
	const rowRefs = useRef<Record<string, HTMLLIElement | null>>({});
	/*
	 * When a read last found the ROW OF AN ARMED MOVE moving (QA round 2, Q1; UX round
	 * 2, U31). The move's window is anchored on the row rather than on the press, and
	 * the row's last movement is a fact no render needs - a poll that extends the
	 * window changes nothing on screen, so writing it into state would re-render the
	 * page every `INTEGRATIONS_POLL_MS` for the length of an operation. It lives here,
	 * and both readers of the window (the effect that lands the move and the tick that
	 * disarms it) read it.
	 *
	 * A STALE VALUE CANNOT EXTEND A FRESH MOVE: an arm writes `now + FOCUS_ARM_MS`
	 * while this only ever records a moment already past, so the arm's own deadline is
	 * the later of the two and nothing has to be reset here when one move replaces
	 * another.
	 */
	const rowMovingAtRef = useRef(0);
	const addSlotRef = useRef<HTMLButtonElement>(null);
	const [focusAfterAdd, setFocusAfterAdd] = useState<string | null>(null);
	/*
	 * The row a dialog's work belonged to, and how far to wait for its control
	 * (U12, U18, m-4).
	 *
	 * ONE mechanism for four flows rather than one per dialog, because the rule is
	 * the same in all of them: the control to return to is the row's OWN - its
	 * primary, or its menu when it has none - and it does not exist until the list
	 * has been re-read, so focusing at close time lands on `<body>` a frame later.
	 * That is the whole of U18, and U12 was the same defect with the wait spelled
	 * out.
	 *
	 * `waitForSignIn` is the one thing the flows do not share: after a COMPLETED
	 * sign-in the row still leads with the Sign in button until the catalog reads
	 * the new credential back, and focusing a button that is about to unmount is
	 * how focus reaches `<body>` again. After a cancellation, a key save or a
	 * sign-out there is nothing to wait for.
	 */
	const [focusRow, setFocusRow] = useState<FocusMove | null>(null);
	const [focusAfterRemove, setFocusAfterRemove] = useState<{
		index: number;
	} | null>(null);

	/*
	 * A dialog's focus comes back to whatever opened it, once the dialog has
	 * actually unmounted - a macrotask later, because Radix restores focus
	 * itself during the close and would overwrite an earlier attempt.
	 */
	const closeDialog = useCallback(() => {
		const target = dialogReturn.current;
		dialogReturn.current = null;
		setDialog(null);
		setSignInOperation(null);
		window.setTimeout(() => {
			if (target?.isConnected) target.focus();
		}, 0);
	}, []);

	const openDialog = useCallback((next: Dialog) => {
		// `window.document`, because this component destructures the CATALOG
		// document from `useIntegrations` under the same name.
		const active = window.document.activeElement;
		dialogReturn.current = active?.closest('[role="menu"]')
			? rowOverflowRefs.current[next.name]
			: active instanceof HTMLElement
				? active
				: null;
		setDialog(next);
	}, []);

	/**
	 * Close the sign-in dialog, arming the row's own control when it SUCCEEDED.
	 *
	 * A completed sign-in is the one close whose opener is guaranteed to be gone:
	 * the row has its credential, so it stops offering Sign in - and the control
	 * that opened this dialog unmounts with it, leaving Radix's close-auto-focus
	 * with nothing to restore to and focus on `<body>` (U12, round 2). The row's
	 * own control is where the same rule already sends an add and a removal.
	 *
	 * The outcome is the dialog's own report rather than a re-derivation here:
	 * the dialog holds the phase, and a second copy of the success rule is how the
	 * two would come to disagree.
	 */
	const closeSignIn = useCallback(
		(name: string, outcome: "signed-in" | "dismissed") => {
			/*
			 * BOTH outcomes arm the move (U18): dismissing a sign-in the user
			 * STARTED leaves a row whose next step is still the row's own control -
			 * and for a first sign-in the row's Sign in is the button that opened
			 * the dialog, which unmounts as the row's own state settles, so leaving
			 * it to the opener reference is how focus reached `<body>`.
			 */
			setFocusRow({
				name,
				waitForSignIn: outcome === "signed-in",
				until: Date.now() + FOCUS_ARM_MS,
				reanchors: 0,
			});
			closeDialog();
		},
		[closeDialog],
	);

	const target = useMemo(
		() =>
			resolveMcpServerTarget(
				highlightServer,
				servers.map((server) => server.name),
			),
		[highlightServer, servers],
	);
	const named = target?.kind === "matched" ? target.name : null;
	const revealed = useRef<{ name: string; nonce?: number } | null>(null);

	const dialogRow =
		dialog && servers.find((server) => declarationMatches(server, dialog));
	// Dismiss a prompt when its row or pinned credential identity changes under it.
	// Unprojected auth headers remain invisible to this renderer guard.
	useEffect(() => {
		if (dialog && !dialogRow) closeDialog();
	}, [dialog, dialogRow, closeDialog]);
	useEffect(() => {
		// A removed declaration must not re-arm a question if it reappears.
		if (
			confirm &&
			!servers.some(
				(row) => visibleIntegrationIdentity(row) === confirm.identity,
			)
		)
			setConfirm(null);
	}, [confirm, servers]);

	useEffect(() => {
		if (!named) {
			revealed.current = null;
			return;
		}
		if (
			revealed.current?.name === named &&
			revealed.current.nonce === requestNonce
		)
			return;
		if (!visible.some((server) => server.name === named)) {
			// A deep link outranks the existing filter once, not on every poll.
			clearFilters();
			return;
		}
		const row = rowRefs.current[named];
		if (!row) return;
		revealed.current = { name: named, nonce: requestNonce };
		(
			rowPrimaryRefs.current[named] ??
			rowOverflowRefs.current[named] ??
			row
		).focus({ preventScroll: true });
		row.scrollIntoView({ block: "center" });
	}, [named, requestNonce, visible, clearFilters]);

	/*
	 * The sign-in dialog follows its operation through the document the list
	 * already polls (it polls BECAUSE the operation is running), so the dialog
	 * needs no timer of its own.
	 */
	useEffect(() => {
		if (!signInOperation) return;
		const operation =
			operations.find((op) => op.id === signInOperation) ?? null;
		setSignIn({ kind: "running", operation });
	}, [operations, signInOperation]);

	const grantRunning = operations.some((op) => op.status === "running");

	/**
	 * Arm the deferred row move when the row's OWN operation lands (QA round 1, Q1;
	 * UX round 1, U1).
	 *
	 * WHY THIS DOOR NEEDED ARMING AT ALL. Every control a row operates through is
	 * `disabled={pending}` for the whole of that operation, and a control that becomes
	 * `disabled` is blurred by the engine - so the caret is on `<body>` from the first
	 * frame of a Test to its last, and the row's landing in a NEW group (each group is
	 * its own `<ul>`, so the row is mounted again rather than moved) had no move
	 * ARMED for the re-stand to be read against: measured on the built app with a real
	 * stdio MCP server, `document.activeElement` was `<body>` on 25 of 25 samples over
	 * 6 s (`samplesInsideTheRow: 0`) while the row moved `Available 3 -> Connected 1`,
	 * with the same signature on a FAILING test as the row moves to `Needs attention`
	 * (QA round 1, Q1; UX round 1, U1). The rule above is inert with
	 * nothing armed - `focusHoldStep` is only consulted when a hold exists - so the
	 * fix is this arm rather than a second rule.
	 *
	 * WHY THE ARM IS THE SAME SHAPE AS A DIALOG CLOSE'S. The move is armed with no
	 * `landedOn`, so the shared effect lands the row's own control (its primary, or its
	 * menu when it has none) and the hold it leaves behind is what follows the row if
	 * it re-stands again inside the window. That means the landing happens AFTER the
	 * operation, which is the whole difference from a dialog close: the control cannot
	 * hold focus while it is disabled, so "the caret survives its own operation" can
	 * only mean "the caret is on the row again when the operation lands".
	 *
	 * ONLY WHILE NOBODY ELSE HOLDS THE CARET, which is `focusHoldStep`'s own refusal
	 * stated one level up ("nobody else's focus is taken"), and it is required HERE
	 * rather than redundant: an operation is seconds long - the app's own failure path
	 * is 20 s - so unlike a dialog close this arm fires long after the press that
	 * started it, and a reader who has tabbed into the search field meanwhile must keep
	 * the caret they moved. A focus move that does not happen is a small thing; one
	 * that happens over the reader's caret is not (m-4).
	 */
	const armRowFocusAfterOperation = (name: string) => {
		const active = window.document.activeElement;
		/*
		 * A DETACHED NODE THE ENGINE STILL REPORTS AS ACTIVE IS NOBODY (agent review
		 * round 2, MINOR 2), and it is the carve-out `focusHoldStep` makes one level below
		 * WITHOUT BEING THE SAME SET (agent review round 3, NIT 2). The rule's nobody set is
		 * `{body, null, the move's OWN landed control}` - identity, so ANY OTHER detached
		 * node reads as a real holder and drops the move. This arm's set is
		 * `{body, null, ANY detached node}` - connectedness, which it has to be: the arm
		 * asks before the move has a landed control, so it has nothing to compare against.
		 * The two are deliberately close, and the difference is reachable only in the narrow
		 * state where the reader's caret sits on a node unmounted out of an open dialog
		 * mid-operation - where this arm proceeds and the rule, one read later, would
		 * refuse. It cannot mask a real reader: the only input it accepts beyond `<body>`
		 * is a node no longer in the document, and a reader's caret lives in the document.
		 */
		if (active && active !== window.document.body && active.isConnected) return;
		setFocusRow({
			name,
			waitForSignIn: false,
			until: Date.now() + FOCUS_ARM_MS,
			reanchors: 0,
		});
	};

	// Watch an in-flight direct sign-in: open the fallback dialog ONLY if the OS
	// failed to open the browser (`browser_opened === false`) so the copyable link
	// stays reachable.
	useEffect(() => {
		if (!directSignIn) return;
		const matchingRow = servers.find((server) =>
			declarationMatches(server, directSignIn),
		);
		if (!matchingRow) {
			setDirectSignIn(null);
			return;
		}
		const op = directSignIn.operationId
			? (operations.find((item) => item.id === directSignIn.operationId) ??
				null)
			: runningOperationFor(directSignIn.name, operations);
		if (!op) return;
		if (op.status === "running") {
			if (op.browser_opened === false) {
				setDirectSignIn(null);
				setSignIn({ kind: "running", operation: op });
				setSignInOperation(op.id);
				openDialog({
					kind: "sign_in",
					name: directSignIn.name,
					identity: directSignIn.identity,
					grouped: directSignIn.grouped,
					action: directSignIn.action,
				});
			}
			return;
		}
		setDirectSignIn(null);
	}, [directSignIn, operations, servers, openDialog]);

	const run = async (
		name: string,
		key: string,
		start: () => Promise<string | null>,
	): Promise<{ operationId: string | null; failed: boolean }> => {
		setPending(name);
		setFailures(({ [name]: _cleared, ...rest }) => rest);
		/*
		 * THE OUTCOME IS CARRIED OUT OF HERE rather than inferred by the caller from
		 * state (agent review round 2, MINOR 3): `failures` is read by closures created
		 * during the press's render, so it cannot say what THIS operation did - the
		 * state update a failed one makes is not visible to the `.then` that runs one
		 * microtask later. The `finally` alone could not say either - the arm decision sat
		 * inside it, where the outcome is not in scope - which is how a failed REMOVAL came
		 * to be exempt from the arm that a failed Test gets.
		 */
		let operationId: string | null = null;
		let failed = false;
		try {
			operationId = await start();
		} catch (cause) {
			failed = true;
			setFailures((previous) => ({
				...previous,
				[name]: integrationFailureMessage(
					PHASE[key] ?? "status",
					cause,
					grantRunning,
				),
			}));
		} finally {
			/*
			 * `setPending` STAYS IN THE `finally` even though the outcome is now known
			 * here: the clearing is what re-enables the row's controls, and it has to
			 * happen whether the operation resolved, refused or failed to be reported at
			 * all. The arm below shares it rather than sitting after the statement, so
			 * one exception cannot leave a row disabled while the move is dropped as
			 * well.
			 */
			setPending(null);
			/*
			 * THE OPERATION ARMS THE ROW'S OWN MOVE (QA round 1, Q1 / UX round 1, U1), for
			 * every action EXCEPT a sign-out, which arms the same deferred row move from its
			 * confirm, and except a removal that LANDED - its caret goes to the NEIGHBOURING
			 * row that takes the removed one's place (`setFocusAfterRemove`, and the row this
			 * arm would name is gone by the time the hold is read). Arming here as well would
			 * be a second move for one operation.
			 *
			 * A REMOVAL THAT FAILED IS NOT EXEMPT (agent review round 2, MINOR 3). The reason
			 * for the exemption is that the row is gone, which is true only of a removal that
			 * landed: on a failed one there is no neighbour to take the caret, the confirm's
			 * menu item has been unmounted by Radix's own restore, and the row the reader
			 * removed is still on the page with its control where the next Tab should start
			 * from - the row's `Retry`, the control UX round 2's Cell 7 measured the caret on
			 * at +3 000 ms and +12 000 ms for a failed operation. WHAT THE TWO ARMS SHARE IS
			 * THE ENDING, NOT THE SHAPE, and the difference is the one this rule is about: UX's
			 * arm is a failing Test whose row CHANGES GROUP, so its landing comes from the
			 * re-stand path, while a failed removal leaves the row in the group it was already
			 * in - the non-re-standing shape (U30), where the only thing that moves the caret
			 * is the row's own primary reappearing. Both end with the row's primary as the
			 * control to land on, which is why one arm serves them, and neither is a reading
			 * QA took.
			 *
			 * It arms on FAILURE too, which is one of the two signatures Q1 measured: a test
			 * that fails moves the row to `Needs attention` - a group change like any other -
			 * and the caret has to come back with it.
			 */
			if (key !== "sign_out" && (key !== "remove" || failed))
				armRowFocusAfterOperation(name);
		}
		return { operationId, failed };
	};

	const isCurrentDeclaration = (target: DeclarationTarget) =>
		(readDocument() ?? document)?.servers.some((server) =>
			declarationMatches(server, target),
		) ?? false;

	const openConfig = (row: IntegrationRowData) => {
		if (row.source.path) void openLocalTarget(row.source.path);
	};

	const startSignIn = async (name: string, action: "login" | "reauth") => {
		setFailures(({ [name]: _cleared, ...rest }) => rest);
		setSignIn({ kind: "starting" });
		setSignInOperation(null);
		try {
			const id = await control({ action, name });
			if (id) setSignInOperation(id);
			else setSignIn({ kind: "running", operation: null });
		} catch (cause) {
			/*
			 * `oauth_unsupported` is the backend saying, up front, that this
			 * server has no browser sign-in: the row must offer the key instead
			 * (U3). A refusal carries no operation, so this is the only place the
			 * fact can be learned.
			 */
			if (
				cause instanceof DesktopControlError &&
				cause.code === "oauth_unsupported"
			)
				integrations.markNeedsKey(name);
			setSignIn({
				kind: "refused",
				message: integrationFailureMessage("grant", cause, grantRunning),
			});
		}
	};

	const startDirectSignIn = async (
		row: IntegrationRowData,
		action: "login" | "reauth",
		target: DeclarationTarget,
	) => {
		// Pre-start credential pinning was verified in `onPrimary`; once control
		// fires, match only static row identity so `status -> connecting` does not
		// tear down the fallback dialog or direct watcher (M2).
		const activeTarget: DeclarationTarget = {
			name: target.name,
			identity: target.identity,
			grouped: target.grouped,
		};
		setPending(row.name);
		setFailures(({ [row.name]: _cleared, ...rest }) => rest);
		let openedFallback = false;
		try {
			const id = await control({ action, name: row.name });
			const liveOps = (readDocument() ?? document)?.operations ?? operations;
			const op =
				(id ? liveOps.find((item) => item.id === id) : null) ??
				runningOperationFor(row.name, liveOps);
			if (op && op.status === "running" && op.browser_opened === false) {
				openedFallback = true;
				setSignIn({ kind: "running", operation: op });
				setSignInOperation(op.id);
				openDialog({ kind: "sign_in", ...activeTarget, action });
				return;
			}
			if (!op || op.status === "running") {
				setDirectSignIn({
					...activeTarget,
					action,
					operationId: id ?? op?.id ?? null,
				});
			}
		} catch (cause) {
			/*
			 * `oauth_unsupported` is the backend saying, up front, that this
			 * server has no browser sign-in: the row must offer the key instead
			 * (U3). A refusal carries no operation, so this is the only place the
			 * fact can be learned.
			 */
			if (
				cause instanceof DesktopControlError &&
				cause.code === "oauth_unsupported"
			)
				integrations.markNeedsKey(row.name);
			setFailures((previous) => ({
				...previous,
				[row.name]: integrationFailureMessage("grant", cause, grantRunning),
			}));
		} finally {
			setPending(null);
			if (!openedFallback) armRowFocusAfterOperation(row.name);
		}
	};

	const onPrimary = (
		row: IntegrationRowData,
		action: PrimaryAction,
		target: DeclarationTarget,
	) => {
		if (!isCurrentDeclaration(target)) return;
		switch (action.kind) {
			case "sign_in":
			case "reauth": {
				const actionKind = action.kind === "reauth" ? "reauth" : "login";
				/*
				 * "Continue sign-in" (U4) opens the active grant's sign-in link
				 * directly in the browser when available; fall back to the running
				 * dialog only when the browser did not open or no URL was returned.
				 */
				const running = operations.find(
					(op) => op.name === row.name && op.status === "running",
				);
				if (running && isSignInAction(running)) {
					if (running.authorization_url && running.browser_opened !== false) {
						void openUrlTarget(running.authorization_url);
						return;
					}
					setSignIn({ kind: "running", operation: running });
					setSignInOperation(running.id);
					openDialog({
						kind: "sign_in",
						name: target.name,
						identity: target.identity,
						grouped: target.grouped,
						action: actionKind,
					});
					return;
				}
				void startDirectSignIn(row, actionKind, target);
				return;
			}
			case "set_key":
				setKeyFailure(null);
				openDialog({
					kind: "key",
					...target,
					keyNames: row.auth.secret_refs.map((ref) => ref.id),
				});
				return;
			case "fix":
				openConfig(row);
				return;
			case "sign_out":
				/*
				 * A sign-out that FAILED leads with the retry (m-2), and it opens
				 * the same confirm the overflow item does: the action carries the
				 * user's intent, so no second path may diverge from it.
				 */
				setConfirm({ ...target, kind: "sign_out" });
				return;
			default: {
				// `test` or `connect`: the two primaries that are one request.
				const kind = action.kind;
				void run(row.name, kind, () =>
					control({ action: kind, name: row.name }),
				);
			}
		}
	};
	// Intent effects follow the latest controller without re-arming on every render.
	const onPrimaryRef = useRef(onPrimary);
	onPrimaryRef.current = onPrimary;

	useEffect(() => {
		const intent = providerLoginIntent;
		if (
			!intent ||
			handledProviderLogin.current === intent.nonce ||
			directory.pluginsCapabilitiesPending
		) {
			return;
		}
		if (
			!directory.pluginsEnabled ||
			directory.list.isError ||
			integrations.isError ||
			!integrations.enabled ||
			integrations.noConversation
		) {
			// A capability/read failure consumes and rejects; it never arms a late auth.
			handledProviderLogin.current = intent.nonce;
			consumeCurrentProviderLoginIntent(
				intent,
				resolveMcpPluginLogin(intent.id, [], [], []),
			);
			return;
		}
		if (
			directory.list.isPending ||
			directory.list.isFetching ||
			directory.list.isPlaceholderData ||
			integrations.resolvingCwd
		) {
			return;
		}
		const currentDocument = readDocument() ?? document;
		if (!currentDocument) return;
		const currentPlugins =
			queryClient.getQueryData<DesktopPlugin[]>(directory.queryKey) ??
			directory.items;
		handledProviderLogin.current = intent.nonce;
		const resolution = resolveMcpPluginLogin(
			intent.id,
			currentPlugins,
			currentDocument.servers,
			currentDocument.operations,
			integrations.memories,
		);
		const current = consumeCurrentProviderLoginIntent(intent, resolution);
		if (!current || current.kind !== "mcp_plugin") return;
		if (current.action === "install") {
			// The session fallback cannot install; consumption still prevents a late replay.
			if (!directory.catalogManagementAvailable) return;
			// A duplicate click was consumed above; the original pending install keeps
			// its sign-in handoff and must not be mutated a second time.
			if (directory.install.isPending) return;
			setPendingInstallSignIn(current.id);
			directory.install.mutate(current.id);
			return;
		}
		const row = resolution.row;
		if (!row) return;
		const target = {
			name: row.name,
			identity: visibleIntegrationIdentity(row),
			grouped: resolution.grouped,
			providerLoginIdentity: resolution.identity ?? undefined,
		};
		if (current.action === "reauth") {
			// Reauth replaces a grant. The existing dialog must confirm before control runs.
			setSignIn({ kind: "confirm_reauth" });
			setSignInOperation(null);
			openDialog({ kind: "sign_in", ...target, action: "reauth" });
			return;
		}
		if (current.action !== "login") return;
		onPrimaryRef.current(
			row,
			{
				kind: "sign_in",
				label: t("ui.settings.integrations.integration_model.sign_in"),
			},
			target,
		);
	}, [
		providerLoginIntent,
		directory.pluginsEnabled,
		directory.pluginsCapabilitiesPending,
		directory.list.isError,
		directory.list.isPending,
		directory.list.isFetching,
		directory.list.isPlaceholderData,
		directory.queryKey,
		directory.items,
		directory.catalogManagementAvailable,
		directory.install.isPending,
		directory.install.mutate,
		integrations.resolvingCwd,
		integrations.isError,
		integrations.enabled,
		integrations.noConversation,
		integrations.memories,
		readDocument,
		document,
		queryClient,
		openDialog,
	]);

	useEffect(() => {
		if (!pendingInstallSignIn) return;
		if (directory.install.isError) {
			// A later manual retry is a new decision, not a replay of this consent.
			setPendingInstallSignIn(null);
			return;
		}
		if (!directory.install.isSuccess) return;
		const currentDocument = readDocument() ?? document;
		if (!currentDocument) return;
		const currentPlugins =
			queryClient.getQueryData<DesktopPlugin[]>(directory.queryKey) ??
			directory.install.data ??
			directory.items;
		const resolution = resolveMcpPluginLogin(
			pendingInstallSignIn,
			currentPlugins,
			currentDocument.servers,
			currentDocument.operations,
			integrations.memories,
		);
		setPendingInstallSignIn(null);
		if (
			resolution.fallback ||
			resolution.action?.kind !== "login" ||
			!resolution.row
		) {
			return;
		}
		const row = resolution.row;
		onPrimaryRef.current(
			row,
			{
				kind: "sign_in",
				label: t("ui.settings.integrations.integration_model.sign_in"),
			},
			{
				name: row.name,
				identity: visibleIntegrationIdentity(row),
				grouped: resolution.grouped,
				providerLoginIdentity: resolution.identity ?? undefined,
			},
		);
	}, [
		pendingInstallSignIn,
		directory.install.isError,
		directory.install.isSuccess,
		directory.install.data,
		directory.queryKey,
		directory.items,
		integrations.memories,
		readDocument,
		document,
		queryClient,
	]);

	const onOverflow = (
		row: IntegrationRowData,
		item: OverflowItem,
		target: DeclarationTarget,
	) => {
		if (!isCurrentDeclaration(target)) return;
		switch (item.kind) {
			case "remove":
			case "sign_out":
				setConfirm({ ...target, kind: item.kind });
				return;
			case "sign_in":
			case "reauth":
			case "set_key":
				onPrimary(row, { kind: item.kind, label: item.label }, target);
				return;
			case "open_config":
				openConfig(row);
				return;
			case "copy_setup":
				void navigator.clipboard
					.writeText(row.setup_prompt ?? "")
					.then(() =>
						showInfoToast(
							t(
								"ui.settings.integrations.mcp_management_section.setup_steps_copied_paste_them_into_a_chat",
							),
						),
					)
					.catch(() => undefined);
				return;
			case "cancel": {
				const running = operations.find(
					(op) => op.name === row.name && op.status === "running",
				);
				if (running)
					void run(row.name, "cancel", () =>
						control({ action: "cancel", operationId: running.id }),
					);
				return;
			}
			case "test":
			case "connect":
			case "disconnect":
			case "reload": {
				// Bound first: the closure below would lose the switch's narrowing.
				const action = item.kind;
				void run(row.name, action, () => control({ action, name: row.name }));
				return;
			}
			default:
				return;
		}
	};

	const onConfirmed = (
		row: IntegrationRowData,
		kind: "remove" | "sign_out",
	) => {
		setConfirm(null);
		if (!confirm || !isCurrentDeclaration(confirm)) return;
		if (kind === "remove") {
			const scope = row.source.owned_scope;
			if (!scope) return;
			// Where the row was, so focus can land on whatever takes its place.
			const index = visible.findIndex((server) => server.name === row.name);
			void run(row.name, "remove", () =>
				control({ action: "remove", name: row.name, scope }),
			).then(({ operationId, failed }) => {
				/*
				 * The row disappearing is the receipt. There is deliberately no
				 * Undo: the row this page holds carries a local command's
				 * `command` but NOT its arguments or environment, so an Undo
				 * would restore a server that runs something else - see the PR's
				 * "not addressed" note.
				 *
				 * A FAILED REMOVAL TAKES NEITHER OF THESE, AND SPECIFICALLY NOT THE
				 * NEIGHBOUR MOVE (agent review round 2, MINOR 3): `focusAfterRemove`
				 * names the row's own INDEX, so on a removal that did not land it would
				 * focus the row still standing at that index - the row the reader just
				 * failed to remove, under another name. `run`'s settle arms that row's
				 * own move instead, which is where the caret can actually act.
				 */
				if (failed || operationId !== null) return;
				void queryClient.invalidateQueries({ queryKey: pluginsQueryKey });
				if (index >= 0) setFocusAfterRemove({ index });
			});
			return;
		}
		void run(row.name, "sign_out", () =>
			control({ action: "logout", name: row.name }),
		).then(() => {
			// The confirm's menu item is unmounted by Radix, so the row's own
			// control is where the next Tab should start (U18).
			setFocusRow({
				name: row.name,
				waitForSignIn: false,
				until: Date.now() + FOCUS_ARM_MS,
				reanchors: 0,
			});
		});
	};

	const onAdd = async (
		values: AddIntegrationValues,
	): Promise<string | null> => {
		try {
			await control({
				action: "add",
				name: values.name,
				scope: values.scope,
				...(values.mode === "command"
					? { command: values.command, args: values.args }
					: { url: values.url }),
			});
			setShowAdd(false);
			clearFilters();
			void queryClient.invalidateQueries({ queryKey: pluginsQueryKey });
			// The row that just appeared is where the user's attention is going.
			setFocusAfterAdd(values.name);
			return null;
		} catch (cause) {
			return integrationFailureMessage("add", cause, false);
		}
	};

	const canAdd = Boolean(
		document && integrations.enabled && !integrations.resolvingCwd,
	);

	const addForm = (
		<AddIntegrationForm
			existingNames={servers.map((server) => server.name)}
			projectScopeAvailable={projectScopeAvailable}
			projectLabel={document?.cwd ? compactHome(document.cwd) : null}
			onSubmit={onAdd}
			onCancel={() => {
				setShowAdd(false);
				/*
				 * Cancel and Escape both come through here, and both left focus on
				 * `<body>` - the form is inline, so the button that opened it is
				 * still on the page and is where the reader was (U18). Deferred by
				 * a macrotask because the form is unmounted by this same state
				 * change, and a focus call inside it competes with that.
				 */
				window.setTimeout(() => addSlotRef.current?.focus(), 0);
			}}
		/>
	);

	/** Failures whose row is gone: the list moved on, the sentence should not. */
	const orphanFailures = Object.entries(failures).filter(
		([name]) => !servers.some((server) => server.name === name),
	);
	const dismissFailure = (name: string) =>
		setFailures(({ [name]: _removed, ...rest }) => rest);

	/*
	 * The two deferred focus moves. Both wait for the row list to change first,
	 * because the control they aim at does not exist until it does.
	 */
	useEffect(() => {
		if (!focusAfterAdd) return;
		const element = rowPrimaryRefs.current[focusAfterAdd];
		if (!element) {
			// A row with no primary action of its own (a Ready row) still has a
			// menu, and that is the control the reader would reach for.
			if (servers.some((server) => server.name === focusAfterAdd)) {
				rowOverflowRefs.current[focusAfterAdd]?.focus();
				setFocusAfterAdd(null);
			}
			return;
		}
		element.focus();
		setFocusAfterAdd(null);
	}, [focusAfterAdd, servers]);

	useEffect(() => {
		if (!focusAfterRemove) return;
		const focus = focusAfterRemove;
		// The row that took the removed one's place, else the last row, else the
		// control that starts a new one.
		const next =
			visible[Math.min(focus.index, visible.length - 1)] ?? visible.at(-1);
		if (next) {
			const element =
				rowPrimaryRefs.current[next.name] ?? rowOverflowRefs.current[next.name];
			if (!element) return;
			element.focus();
		} else {
			addSlotRef.current?.focus();
		}
		setFocusAfterRemove(null);
	}, [focusAfterRemove, visible]);

	/*
	 * Where a dialog's work leaves focus (U12, U18). It cannot move at close time:
	 * the catalog has not read the change back yet, so the row still leads with
	 * the control that is about to unmount - focusing it is how focus ends up on
	 * `<body>` again a frame later.
	 *
	 * THE DEADLINE IS THE POINT (m-4). The move used to stay armed until the row
	 * stopped asking for a sign-in, so a success-closed dialog followed by a
	 * catalog read that still asked for one could fire much later, and take focus
	 * from wherever the user had moved on to. Past the deadline the move is
	 * DROPPED rather than performed: a focus move that does not happen is a small
	 * thing, one that happens at the wrong moment is not.
	 *
	 * THAT DEADLINE IS ANCHORED ON THE ROW, NOT ON THE PRESS (QA round 2, Q1; UX
	 * round 2, U31). A clock started at the press expires while the operation it is
	 * following is still running - the app's own failure path is 20 s - and every
	 * re-stand after that leaves the caret on `<body>`. `focusHoldWindow` states the
	 * rule both readers of it share: while the row is moving the deadline is a
	 * window from NOW, and once it stops it is a window from the last read that
	 * found it moving.
	 */

	/**
	 * One read of the armed move, whoever asks for it.
	 *
	 * WHY THE ROW IS READ FROM THE PAGE'S OWN DOCUMENT AND NOT FROM THIS RENDER (QA
	 * round 3, Q-1; UX round 3, U31). This is the round-3 defect, and this read is
	 * the whole of it: `rowMoving` used to be computed inside the effect below off
	 * `servers`/`operations`, whose identity React Query's structural sharing keeps
	 * for a payload deeply equal to the cached one - so a poll that found the row
	 * still `connecting`, which is every poll for the length of an operation,
	 * changed nothing, re-rendered nothing and ran nothing. The deadline therefore
	 * never advanced past the arm's own `dispatch + FOCUS_ARM_MS`, the disarm timer
	 * cleared the hold at ~4 250 ms, and the row's re-stand seconds later found
	 * nothing armed. Measured on the built app at the round-3 head: the caret was on
	 * `<body>` for 100% of the samples after the row's group change for a 5 s, 8 s
	 * and 20 s answer (28/28, 24/24, 24/24) and for a server that sleeps 8 s and
	 * exits 7 (63/63) - with NO `focus()` call made at the group change at all,
	 * which is the reading that says the app never tried, as against a move that was
	 * applied and then lost.
	 *
	 * `readDocument()` is the same document the poll writes, asked on demand rather
	 * than carried by a render, so the row's own operation is fresh within one poll
	 * whether or not a render happened and no identity that stayed still can freeze
	 * the answer. The render's own `document` is the fallback for the frame before
	 * the cache has anything to say.
	 */
	const readFocusMove = useCallback(
		(move: FocusMove, now: number): FocusHoldVerdict => {
			const live = readDocument() ?? document;
			const row = live?.servers.find((server) => server.name === move.name);
			const operations = live?.operations ?? [];
			/*
			 * THE ROW'S OWN MOVEMENT, read with the list's own poll terms - the same two
			 * `integrationsPollInterval` asks - so a row that keeps this true is a row the
			 * page is re-reading every `INTEGRATIONS_POLL_MS`, and a read that finds it
			 * true is a read that pushes the deadline out.
			 */
			const rowMoving = row
				? row.status === "connecting" ||
					runningOperationFor(row.name, operations) !== null
				: false;
			if (rowMoving && row) rowMovingAtRef.current = now;
			const primary = row
				? primaryAction(row, operations, integrations.memories)
				: null;
			/*
			 * A COMPLETED SIGN-IN WAITS FOR THE ROW (U12): after one, the row still leads
			 * with the Sign in button until the catalog reads the new credential back, and
			 * focusing a button that is about to unmount is how focus reaches `<body>` a
			 * frame later. This read stays armed and lands nothing until the row stops
			 * offering one.
			 */
			if (
				row &&
				move.waitForSignIn &&
				(primary?.kind === "sign_in" || primary?.kind === "reauth")
			)
				return "kept";
			/*
			 * WHERE THE MOVE LANDS, RE-RESOLVED ON EVERY READ (UX round 2, U30). The
			 * target is the row's own primary control, or its overflow when the row has
			 * none - and a row that is mid-operation has no primary BY DESIGN
			 * (`primaryAction` answers null for `connecting`), so the landing the arm
			 * triggers at dispatch time is the `⋯` and nothing else. That is the right
			 * place for it to be while the row cannot act, and it is the wrong place for
			 * it to be afterwards: the row settles with a control of its own, and a move
			 * that stayed on the `⋯` would leave the reader's next Tab starting from the
			 * menu rather than from the control the row is offering - or from the one
			 * they pressed, when that is the control the row has again. So the target is
			 * resolved on every read rather than decided once at the landing, and
			 * `focusHoldStep` re-applies the move when the row's control is no longer the
			 * one it landed on.
			 *
			 * A ROW WITH NOTHING TO LAND ON YET - and a read that lands in the frame
			 * between a re-stand's unmount and its mount - leaves the move armed rather
			 * than dropping it, which `focusHoldRead` states: the window above still
			 * bounds the wait.
			 */
			const read = focusHoldRead({
				hold: move,
				now,
				windowMs: FOCUS_ARM_MS,
				rowMoving,
				lastMovingAt: rowMovingAtRef.current,
				/*
				 * A ROW THAT HAS LEFT THE PAGE OFFERS NO CANDIDATE, and the read still runs
				 * rather than returning early: the deadline is what ends a move whose row was
				 * removed under it, and skipping the read would leave the watcher ticking for
				 * a row that is not coming back. WHICH OF THE TWO CONTROLS IS OFFERED IS THE
				 * RULE'S ANSWER, not this expression's: a row in flight offers a `Retry` that
				 * cannot take focus, and a landing handed that control is a `focus()` call
				 * that does nothing (UX round 4, U34).
				 */
				candidate: row
					? focusHoldCandidate({
							primary: primary ? rowPrimaryRefs.current[row.name] : null,
							overflow: rowOverflowRefs.current[row.name],
						})
					: undefined,
				active: window.document.activeElement,
				body: window.document.body,
			});
			if (!read.hold) {
				setFocusRow(null);
				return "finished";
			}
			/*
			 * NOTHING OBSERVABLE HAPPENED, SO NOTHING IS WRITTEN. A read that only
			 * extends the window must not re-render the page: the extension lives in
			 * `rowMovingAtRef`, which both readers consult, and a `setFocusRow` per read
			 * would cost a render every watcher period for the length of an operation.
			 * State is written by a LANDING and by the end of the move - and a stale
			 * `until` in state is harmless, because `focusHoldWindow` answers
			 * `max(hold.until, lastMovingAt + windowMs)` and the ref is the fresh term.
			 */
			if (!read.land) return "kept";
			setFocusRow({
				name: move.name,
				waitForSignIn: false,
				until: read.hold.until,
				landedOn: read.land,
				reanchors: read.hold.reanchors,
			});
			/*
			 * ONE MACROTASK LATER, and that is the whole of Q2/U20: a dialog or a row
			 * menu closing runs Radix's close-auto-focus AFTER this read, its target is
			 * the control that opened it - a menu item the close has already unmounted -
			 * and its restore to `<body>` silently undoes a focus performed here.
			 * Measured on the two arms whose row never re-renders again, so nothing
			 * re-armed the move: the confirm on a FAILED sign-out (the row settles on
			 * `Sign-out didn't finish | Sign out again`) and a key `Save and test` whose
			 * row is left with no primary (QA Q2, UX U20) - both left
			 * `document.activeElement` on `BODY`. Deferring makes the row's own control
			 * the last writer whatever order the close runs in.
			 *
			 * WHY A MACROTASK IS ENOUGH, stated as the assumption it is (R5-5): the
			 * ordering holds because the installed Radix focus scope restores focus from
			 * ONE `setTimeout(..., 0)` registered by the unmounting subtree's effect
			 * cleanup, and React runs that cleanup no later than the parent effect that
			 * arms this move - so this timer is registered second and fires second. That
			 * is a third-party dist's internals rather than a property this repository can
			 * assert: a future Radix that defers twice, or to a `requestAnimationFrame`,
			 * would make the restore the last writer again, and the pin here can only
			 * assert that this deferral exists (it does, and it fails when removed). The
			 * guard below is deliberately conservative in the same spirit: a target that
			 * has left the document by the time the timer fires drops the move rather
			 * than throwing - and the watcher below is what picks that dropped move back
			 * up when its node was REPLACED rather than withdrawn.
			 */
			const landed = read.land;
			window.setTimeout(() => {
				if (landed.isConnected) landed.focus();
			}, 0);
			return "landed";
		},
		[readDocument, document, integrations.memories],
	);

	/*
	 * THE WATCHER: the half a render cannot switch off (QA round 3, Q-1; UX round 3,
	 * U31). It is also the FAST PATH - a payload that carries a change re-runs the read
	 * at once, so a dialog's own landing arrives on the first read after it rather than
	 * up to a cadence later.
	 *
	 * WHY A MOVE NEEDS A CADENCE OF ITS OWN AT ALL. The read above runs when React
	 * re-runs it, and for the length of a slow operation React has nothing to say: the
	 * poll answers with a payload deeply equal to the cached one, structural sharing
	 * keeps the reference, no tracked prop changes, and nothing else in this component
	 * runs either. A hold waiting on a render is therefore a hold waiting on a poll that
	 * may never produce one - which is exactly how a 20 s answer ended with the caret on
	 * `<body>`.
	 *
	 * WHAT IT DOES. The same read as the one at the top of this effect, on its own
	 * cadence: the row's own operation is what keeps the window open while it is in
	 * flight (QA round 2, Q1 measured 21 750 ms for a 20 s server), and the row's RE-STAND is noticed where it
	 * happens - the row is replaced while its operation runs, no payload needs to change
	 * for that, and the read that follows lands the move on the row's new control. That
	 * is why the app now makes a `focus()` call AT the group change rather than only at
	 * dispatch, which is the reading the round-3 failure was missing.
	 *
	 * WHY A TIMER AND NOT A `requestAnimationFrame`: the window is not always painted -
	 * every rig that measures this runs the app headless - and a frame-driven watcher
	 * would stop watching in exactly the environment the defect was found in.
	 * `FOCUS_WATCH_MS` is short against the window it is watching (about sixteen reads
	 * inside one `FOCUS_ARM_MS`), and while no move is armed there is no timer at all.
	 *
	 * THE PROMISE THIS HALF CARRIES, stated rather than implied (R4-5): the read's own
	 * deadline check is what makes a LATE move impossible; this watcher is what makes a
	 * DROPPED one recoverable. Removing it leaves the deadline honest and the re-stand
	 * unfollowed, which is the defect this round exists to remove.
	 */
	useEffect(() => {
		if (!focusRow) return;
		readFocusMove(focusRow, Date.now());
		let timer = 0;
		let stopped = false;
		const tick = () => {
			if (stopped) return;
			/*
			 * A `finished` read has already cleared `focusRow`, which tears this effect
			 * down; `focusHoldWatchDelay` answers `null` for it, which is what keeps a
			 * tick that ran in the same macrotask from re-arming the timer the cleanup
			 * is about to clear. THE CADENCE'S RECURRENCE IS THE RULE'S ANSWER, not a
			 * line here: a timer armed once and never re-armed keeps a move armed and
			 * never sees the re-stand it exists to follow (agent review round 4, MINOR
			 * 2 - by mutation, deleting the re-arm left every pin green).
			 */
			const delay = focusHoldWatchDelay({
				verdict: readFocusMove(focusRow, Date.now()),
				watchMs: FOCUS_WATCH_MS,
			});
			if (delay === null) return;
			timer = window.setTimeout(tick, delay);
		};
		timer = window.setTimeout(tick, FOCUS_WATCH_MS);
		return () => {
			stopped = true;
			window.clearTimeout(timer);
		};
	}, [focusRow, readFocusMove]);

	/*
	 * A REAL POINTER PRESS OUTSIDE THE ROW ENDS THE MOVE (UX round 4, U33; QA round 4,
	 * Q-1). The move's own refusals read `document.activeElement`, and a press on
	 * non-focusable chrome leaves it on `<body>` - the same value a replaced control
	 * leaves - so nothing below this line can tell a reader who deliberately clicked
	 * away from a row whose control was unmounted. The press is the one signal that
	 * can: this listener names the node it landed on, and `focusHoldPointerEnds` asks
	 * whether that node is inside the row the move belongs to. Measured without it on
	 * the built app: a press on the `Integrations` heading during a 20 s test left the
	 * caret on `<body>` for 72 samples over 18 s, and the group change then dragged it
	 * back onto the row's `⋯`.
	 *
	 * WHY A LISTENER RATHER THAN A SECOND TERM IN THE READ: the answer has to outlive
	 * the press. `activeElement` is the same for both readers afterwards, so the fact
	 * that the reader moved has to be turned into "there is no move" AT THE PRESS, and
	 * that is what clearing `focusRow` here does - the watcher's own effect tears down
	 * with it, so the tick that would have re-applied the move is gone.
	 *
	 * WHY THE CAPTURE PHASE: a press a nested control stops from propagating is still
	 * a press, and the row's own controls are the ones that would swallow it.
	 *
	 * WHAT IS DELIBERATELY NOT HERE: a press INSIDE the row (its controls, its inline
	 * confirm, its prose) leaves the move alone, and so does a press in the frame where
	 * the page has no element for the row - `focusHoldPointerEnds` states why a missing
	 * row is a wait rather than a leave. A press on a focusable control of the reader's
	 * already ended the move through `focusHoldStep`'s own refusal, and the reader-wins
	 * cells (the search field, a typed draft, the command palette, another settings row)
	 * keep the caret either way.
	 */
	useEffect(() => {
		if (!focusRow) return;
		const onPointerDown = (event: PointerEvent) => {
			if (
				!focusHoldPointerEnds({
					target: event.target,
					row: rowRefs.current[focusRow.name],
				})
			)
				return;
			setFocusRow(null);
		};
		window.document.addEventListener("pointerdown", onPointerDown, true);
		return () => {
			window.document.removeEventListener("pointerdown", onPointerDown, true);
		};
	}, [focusRow]);

	const renderServer = (
		row: IntegrationRowData,
		grouped: boolean,
		nameMode?: "header" | "transport",
		separated?: boolean,
	) => {
		const identity = visibleIntegrationIdentity(row);
		const target = { name: row.name, identity, grouped };
		return (
			<IntegrationRow
				key={`config:${identity}`}
				grouped={grouped}
				nameMode={nameMode}
				separated={separated}
				row={row}
				operations={operations}
				memories={integrations.memories}
				projectScopeAvailable={projectScopeAvailable}
				highlighted={row.name === named}
				rowRef={(element) => {
					// The row's own element, for the pointer rule, and the deep
					// link's scroll target when this is the named row.
					rowRefs.current[row.name] = element;
				}}
				primaryRef={buttonRef(rowPrimaryRefs, row.name, identity, grouped)}
				overflowRef={buttonRef(rowOverflowRefs, row.name, identity, grouped)}
				pending={pending === row.name}
				failure={failures[row.name] ?? null}
				confirm={
					confirm?.name === row.name && confirm.identity === identity
						? ({ kind: confirm.kind } satisfies RowConfirm)
						: null
				}
				onPrimary={(action) => onPrimary(row, action, target)}
				onOverflow={(item) => onOverflow(row, item, target)}
				onMenuInteraction={(active) => {
					if (grouped) return;
					if (active) setStandaloneMenu(identity);
					else
						setStandaloneMenu((current) =>
							current === identity ? null : current,
						);
				}}
				onConfirm={() => confirm && onConfirmed(row, confirm.kind)}
				onCancelConfirm={() => {
					// Keep puts focus back on the control that asked,
					// so the next Tab continues from where the reader was.
					setConfirm(null);
					window.setTimeout(() => {
						if (isCurrentDeclaration(target))
							rowOverflowRefs.current[row.name]?.focus();
					}, 0);
				}}
			/>
		);
	};

	return (
		<section
			aria-labelledby={heading}
			data-search-section="integrations"
			data-search-section-label={t("ui.plugins.title")}
			className="@container/plugins"
		>
			<h2 id={heading} className="sr-only">
				{t("ui.plugins.title")}
			</h2>
			<div className="flex flex-col gap-4">
				{directory.renderToolbar(
					canAdd && !showAdd ? (
						<Button
							ref={addSlotRef}
							variant="tonal"
							size="sm"
							className={wrapPluginAction}
							onClick={() => setShowAdd(true)}
							data-tour-tag="mcp-add-server"
						>
							<Plus aria-hidden="true" />
							{t(
								"ui.settings.integrations.mcp_management_section.add_integration",
							)}
						</Button>
					) : null,
				)}
				{directory.shelfFeedback}
				{!integrations.enabled && !integrations.isLoading && (
					<Alert variant="warning">
						{t(
							"ui.settings.integrations.mcp_management_section.integrations_need_a_newer_local_operator_backend_update_it_and_re",
						)}
					</Alert>
				)}
				{integrations.route === "session" && integrations.borrowed ? (
					<p className="text-body-sm text-ink-muted">
						{t(
							"ui.settings.integrations.mcp_management_section.borrowed_chat_notice",
							{
								chat:
									integrations.borrowed.title?.trim() ||
									integrations.borrowed.session_id.slice(0, 6),
							},
						)}
					</p>
				) : null}
				{integrations.noConversation ? (
					<div className="flex flex-col items-start gap-2">
						{/* "The backend" is jargon for this audience, and the page
						    told them to do something it gave no control for (D5). */}
						<p className="text-body-sm text-ink-muted">
							{t(
								"ui.settings.integrations.mcp_management_section.integrations_can_be_managed_here_once_a_chat_has_started",
							)}
						</p>
						<Button
							variant="primary"
							size="sm"
							onClick={() => {
								closeSettingsDialog();
								navigate("/chat");
							}}
						>
							{t(
								"ui.settings.integrations.mcp_management_section.start_a_chat",
							)}
						</Button>
						<p className="text-ink-dim text-meta">
							{t(
								"ui.settings.integrations.mcp_management_section.updating_local_operator_removes_this_step",
							)}
						</p>
					</div>
				) : null}
				{integrations.isLoading ? (
					<div className="flex h-24 items-center justify-center">
						<Spinner
							size="lg"
							label={t(
								"ui.settings.integrations.mcp_management_section.loading_integrations",
							)}
						/>
					</div>
				) : null}
				{/*
				 * A folder the backend refused with `invalid_cwd`: the page keeps
				 * working on the global catalog rather than dead-ending, and says
				 * so - a user whose chat folder was deleted must be told why the
				 * project rows are missing instead of concluding the page is
				 * broken (R2-4).
				 */}
				{integrations.folderUnavailable ? (
					<Alert variant="warning">
						<span>
							{t(
								"ui.settings.integrations.mcp_management_section.this_chat_s_folder_no_longer_exists_so_only_global_integrations_a",
							)}
						</span>
					</Alert>
				) : null}
				{integrations.isError ? (
					<Alert variant="warning">
						<div className="flex items-center justify-between gap-3">
							<span>
								{t(
									"ui.settings.integrations.mcp_management_section.integrations_couldn_t_be_loaded",
								)}
							</span>
							<Button
								variant="secondary"
								size="sm"
								onClick={integrations.refetch}
							>
								{t("ui.settings.integrations.mcp_management_section.retry")}
							</Button>
						</div>
					</Alert>
				) : null}
				{/*
				 * A refusal that belonged to a row which no longer exists. The
				 * list IS re-read after a 409 (F2), so the sentence explaining
				 * why - "It no longer exists. The list has been refreshed." -
				 * would otherwise vanish along with the row that carried it, and
				 * the user would watch a row disappear with no account of it.
				 */}
				{orphanFailures.map(([name, message]) => (
					<Alert key={name} variant="warning">
						<div className="flex items-center justify-between gap-3">
							<span>{message}</span>
							<Button
								variant="ghost"
								size="sm"
								onClick={() => dismissFailure(name)}
							>
								{t("ui.settings.integrations.mcp_management_section.dismiss")}
							</Button>
						</div>
					</Alert>
				))}
				{showAdd && canAdd ? addForm : null}
				{target?.kind === "miss" && servers.length > 0 ? (
					<p className="text-body-sm text-ink-muted">
						{t(
							"ui.settings.integrations.mcp_management_section.no_match_for_name",
							{ asked: String(target.asked) },
						)}
					</p>
				) : null}
				{target?.kind === "matched" && target.unresolved ? (
					<p className="text-body-sm text-ink-muted">
						{t(
							"ui.settings.integrations.mcp_management_section.showing_fallback_for_unknown",
							{
								shown: String(target.name),
								asked: String(target.unresolved),
							},
						)}
					</p>
				) : null}
				{directory.visible.length > 0 ? (
					<ul
						ref={directory.grid}
						className={pluginGridClass}
						data-plugins-grid=""
					>
						{directory.visible.map((entry) =>
							directory.renderEntry(entry, renderServer),
						)}
					</ul>
				) : !showAdd &&
					!integrations.isLoading &&
					!integrations.isError &&
					!integrations.noConversation ? (
					directory.empty
				) : null}
			</div>
			{dialog?.kind === "sign_in" && dialogRow ? (
				<IntegrationSignInDialog
					name={dialog.name}
					/*
					 * The row's own key route, from the SAME list the row's buttons come
					 * from (D15): the failed-sign-in copy may only name a control this
					 * surface can actually draw, and `linear` - whose actions carry no
					 * `add_key` and no secret reference - has none, so its overflow is
					 * Test / Open config file / Remove.
					 */
					keyRoute={offersKey(dialogRow)}
					phase={signIn}
					onStart={() => {
						if (isCurrentDeclaration(dialog)) {
							// After confirmation passes, drop volatile credential pinning so
							// `row.status -> connecting` never dismisses the active dialog (M2).
							if (dialog.providerLoginIdentity !== undefined) {
								setDialog((current) =>
									current && current.providerLoginIdentity !== undefined
										? { ...current, providerLoginIdentity: undefined }
										: current,
								);
							}
							void startSignIn(dialog.name, dialog.action);
						} else closeDialog();
					}}
					onCancel={(operationId) =>
						void control({ action: "cancel", operationId }).catch(
							() => undefined,
						)
					}
					onOpenLink={(url) => void openUrlTarget(url)}
					onClose={(outcome) => closeSignIn(dialog.name, outcome)}
				/>
			) : null}
			{dialog?.kind === "key" && dialogRow ? (
				<IntegrationKeyDialog
					name={dialog.name}
					keyNames={
						dialog.keyNames.length
							? dialog.keyNames
							: (dialogRow?.auth.secret_refs.map((ref) => ref.id) ?? [])
					}
					/*
					 * No declared reference means the dialog must also ask for the
					 * key's NAME (U3): the backend offers no `set_key` for a
					 * server whose config names none, and the row's own copy
					 * promised a key it had nowhere to put.
					 */
					keyless={dialog.keyNames.length === 0}
					savedKeys={dialogRow?.auth.secret_refs
						.filter((ref) => ref.state === "encrypted")
						.map((ref) => ref.id)}
					saving={keySaving}
					failure={keyFailure}
					onClose={closeDialog}
					onSave={(values, confirmedReplace, header) => {
						if (!isCurrentDeclaration(dialog)) {
							closeDialog();
							return;
						}
						setKeySaving(true);
						setKeyFailure(null);
						void integrations
							.storeKeys(dialog.name, values, confirmedReplace, header)
							.then((result) => {
								if (!result.saved) {
									setKeyFailure(result.message);
									return;
								}
								/*
								 * A saved key changes the row, so clear any stale inline refusal
								 * (such as an earlier `oauth_unsupported` message) and move focus
								 * back to the row (U18): the dialog closes, and the row it belongs
								 * to may have no primary of its own afterwards - then its menu is
								 * the control to land on, which is the rule U12 applies.
								 */
								setFailures(({ [dialog.name]: _cleared, ...rest }) => rest);
								dialogReturn.current = null;
								setDialog(null);
								setFocusRow({
									name: dialog.name,
									waitForSignIn: false,
									until: Date.now() + FOCUS_ARM_MS,
									reanchors: 0,
								});
							})
							.catch((cause) =>
								setKeyFailure(integrationFailureMessage("key", cause, false)),
							)
							.finally(() => setKeySaving(false));
					}}
				/>
			) : null}
		</section>
	);
};

/**
 * How long a deferred focus move stays armed BETWEEN the row's own reads of its own
 * operation (m-4).
 *
 * THIS IS NOT HOW LONG THE MOVE LIVES, which is what the round-3 review caught this
 * doc claiming (NIT 1). A row doing its own work pushes the deadline out on every
 * read, so an armed move lasts as long as the operation it is following - measured
 * at 21 750 ms for a 20 s server - and the only clockless bound on that is
 * `FOCUS_REANCHOR_CAP` re-mounts. What this number is instead is the FLOOR and the
 * TAIL: long enough for the read that follows an action to land (the list polls every
 * 2 s while something is moving, and a catalog read answers in well under that), and
 * long enough AFTER a row stops moving for the read that carries its new group to
 * arrive. What stops a move firing after the reader has moved on is not this number:
 * it is the refusal in `focusHoldStep`, which drops the move the moment a control of
 * the reader's holds the caret.
 */
const FOCUS_ARM_MS = 4_000;

/**
 * How often an armed move is re-read while the row's own operation is in flight (QA
 * round 3, Q-1; UX round 3, U31).
 *
 * THE PAGE'S OWN POLL CANNOT BE THE CADENCE. It answers every 2 s with a payload
 * deeply equal to the cached one for the whole of an operation, and structural sharing
 * makes that a no-op for every reader gated on a reference - which is how a hold
 * expired 4.25 s into a 20 s operation, and why the app made no `focus()` call at all
 * at the row's group change. This is the read that does not depend on one, so it has
 * to be frequent enough that a re-stand is caught well inside the window it is judged
 * against: about sixteen reads to one `FOCUS_ARM_MS`, and against a window that is
 * itself renewed from the last read that found the row moving. It exists only while a
 * move is armed, and nothing else in this file polls.
 *
 * THE VALUE AND THE RULE THAT RECURS IT ARE THE MODULE'S (`FOCUS_WATCH_MS` and
 * `focusHoldWatchDelay` in `integration-focus.ts`, agent review round 4, MINOR 2):
 * the tick has nothing of its own to decide, because "the cadence recurs" is only
 * true while the answer to "read again?" comes from a rule a cell can drive.
 */

/** `/Users/x/proj` as `~/proj`, for a label. Machine paths stay machine voice elsewhere. */
const HOME_PREFIX = /^\/(?:Users|home)\/[^/]+(?=\/|$)/;
const compactHome = (path: string): string => path.replace(HOME_PREFIX, "~");
