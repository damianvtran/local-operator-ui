import type { TabRecord } from "../registry";
import type { ActionPoint, BrowserActionContext } from "./context";

/**
 * The steps every acting verb takes between resolving its target and
 * dispatching, in one place so no verb can do them in a different order:
 *
 *   point -> glide (awaited only when watched) -> take the action's glyph ->
 *   re-check that no person is mid-gesture.
 *
 * WHY THE RE-CHECK IS LAST: the host already checked before the tab lane, but
 * resolving and gliding take time, and a person may have started typing in it.
 * Checking again right before the dispatch shrinks the window in which an
 * agent key press could land in a field a person just focused to the few
 * milliseconds between this return and the dispatch itself. That residue is
 * reported, not prevented (`human_activity.during`).
 *
 * `target` is a resolved node, an explicit point, or null for an action with
 * nowhere to point (a directional scroll): it then keeps the pointer where it
 * is and only changes glyph.
 *
 * A context without `presence` returns at once — the verbs run as they did.
 */
export async function approach(
	ctx: BrowserActionContext,
	record: TabRecord,
	params: Record<string, unknown>,
	target: { objectId: string; sessionId?: string } | ActionPoint | null,
): Promise<void> {
	const presence = ctx.presence;
	if (!presence) return;
	const point =
		target === null
			? null
			: "objectId" in target
				? await presence.point(record, target)
				: target;
	if (point) await presence.moveTo(record, point);
	presence.arrive(record);
	await presence.recheck(record, params);
}
