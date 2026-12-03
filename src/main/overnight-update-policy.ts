// An overnight install may close/reconnect the desktop, so wall time alone is
// not enough. Human inactivity comes from the OS, never from session inventory.
export const OVERNIGHT_START_HOUR = 1;
export const OVERNIGHT_END_HOUR = 5;
export const OVERNIGHT_IDLE_SECONDS = 60 * 60;

export function isOvernightUpdateAllowed(input: {
	enabled: boolean;
	now: Date;
	idleSeconds: number;
	secondsSinceMonitorStartOrWake: number;
}): boolean {
	const hour = input.now.getHours();
	return (
		input.enabled &&
		hour >= OVERNIGHT_START_HOUR &&
		hour < OVERNIGHT_END_HOUR &&
		Number.isFinite(input.idleSeconds) &&
		input.idleSeconds >= OVERNIGHT_IDLE_SECONDS &&
		Number.isFinite(input.secondsSinceMonitorStartOrWake) &&
		input.secondsSinceMonitorStartOrWake >= OVERNIGHT_IDLE_SECONDS
	);
}

export type OvernightTargets = { app: string | null; backend: string | null };

/** Unknown is not current. Neither lane may make a combined decision with an
 * unreadable result from the other, or claim an empty plan is work to do. */
export function overnightTargets(
	app: string | null | undefined,
	backend: string | null | undefined,
): OvernightTargets | null {
	return app === undefined || backend === undefined || (!app && !backend)
		? null
		: { app, backend };
}

/** One stop for either lane (or both); policy is live at each effect boundary.
 * `publishBackend` must finish staging before it asks permission to cut over.
 * `recover` restores serving if the stop was spent and no native quit will
 * follow. Recovery is not authorization to install on a lost receipt. */
export async function runOvernightCutover<T>(
	targets: OvernightTargets,
	ops: {
		allowed: () => boolean;
		stageApp: (version: string) => Promise<T | null>;
		publishBackend: (
			version: string,
			authorize: () => Promise<boolean>,
		) => Promise<boolean>;
		stop: () => Promise<boolean>;
		installApp: (version: string, staged: T) => boolean;
		recover: () => Promise<void>;
		discardApp: (staged: T) => void;
	},
): Promise<void> {
	if (!ops.allowed()) return;
	let staged: T | null = null;
	let stopRequested = false;
	let leaving = false;
	const authorize = async () => {
		if (stopRequested || !ops.allowed()) return false;
		stopRequested = true;
		return (await ops.stop()) && ops.allowed();
	};
	try {
		if (targets.app) {
			staged = await ops.stageApp(targets.app);
			if (staged === null || !ops.allowed()) return;
		}
		const committed = targets.backend
			? await ops.publishBackend(targets.backend, authorize)
			: await authorize();
		if (committed && targets.app && staged !== null && ops.allowed())
			leaving = ops.installApp(targets.app, staged);
	} finally {
		if (!leaving) {
			try {
				if (stopRequested) await ops.recover();
			} finally {
				if (staged !== null) ops.discardApp(staged);
			}
		}
	}
}
