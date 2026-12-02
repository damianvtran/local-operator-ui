import type { ActionPoint, ActionPresence } from "../actions/context";
import type { CdpPool } from "../cdp";
import type { TabRecord } from "../registry";
import type { PresenceController } from "./controller";

/**
 * The action-facing face of the presence controller: the controller's steps plus
 * the two geometry reads, which need CDP and so do not belong in it.
 *
 * COORDINATES. A point is the centre of the node's first content quad, from
 * `DOM.getContentQuads` on the page's own session. Measured (spike S4, Electron
 * 45.1): for a node in the top document AND for one inside an in-process child
 * frame the quads are top-level viewport CSS pixels — the centre of a button in a
 * same-site iframe offset by (137, 211) came back exact, at 100% and at 150%
 * zoom. A node in a child SESSION (a cross-origin frame) is in that frame's
 * coordinates, which this does not translate: it gets no point, and the action
 * shows its label without a pointer move or a ring. A node with no layout
 * (`display: none`, a hidden file input) answers with an error and gets none
 * either.
 */

interface Quads {
	quads?: number[][];
}

function centreOf(quad: number[] | undefined): ActionPoint | null {
	if (!quad || quad.length < 8 || !quad.every((n) => Number.isFinite(n)))
		return null;
	return {
		x: (quad[0] + quad[2] + quad[4] + quad[6]) / 4,
		y: (quad[1] + quad[3] + quad[5] + quad[7]) / 4,
	};
}

/** The focused element's centre, as a fixed expression. Run in the host's
 * isolated world: it reads layout only and takes nothing from the page. */
const FOCUS_POINT_EXPRESSION = `(() => {
  const element = document.activeElement;
  if (!element || element === document.body || element === document.documentElement) return null;
  const rect = element.getBoundingClientRect();
  if (!(rect.width > 0 && rect.height > 0)) return null;
  return { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 };
})()`;

export function createActionPresence(
	controller: PresenceController,
	cdp: CdpPool,
	evaluate: (record: TabRecord, code: string) => Promise<unknown>,
): ActionPresence {
	return {
		async point(record, node) {
			if (node.sessionId || !controller.rendering(record)) return null;
			try {
				const out = await cdp.send<Quads>(
					record.view.webContents,
					"DOM.getContentQuads",
					{ objectId: node.objectId },
				);
				const centre = centreOf(out?.quads?.[0]);
				if (!centre) return null;
				// `select` and `setvalue` deliberately do not scroll their target
				// into view, so its centre may be off screen. A pointer sent there
				// would simply leave the viewport; no point is the honest answer.
				const bounds = record.view.getBounds?.();
				const zoom = record.view.webContents.getZoomFactor?.() ?? 1;
				if (
					bounds &&
					(centre.x < 0 ||
						centre.y < 0 ||
						centre.x > bounds.width / zoom ||
						centre.y > bounds.height / zoom)
				)
					return null;
				return centre;
			} catch {
				return null;
			}
		},
		async focusPoint(record) {
			if (!controller.rendering(record)) return null;
			try {
				const value = (await evaluate(record, FOCUS_POINT_EXPRESSION)) as {
					x?: unknown;
					y?: unknown;
				} | null;
				return value &&
					typeof value.x === "number" &&
					typeof value.y === "number"
					? { x: value.x, y: value.y }
					: null;
			} catch {
				return null;
			}
		},
		moveTo: (record, point) => controller.moveTo(record, point),
		arrive: (record) => controller.arrive(record),
		recheck: (record, params) => controller.recheck(record, params),
		markActuation: (record, params) => controller.markActuation(record, params),
		finishActuation: (params) => controller.finishActuation(params),
		burst: (record) => controller.burst(record),
		withHidden: (record, fn) => controller.withHidden(record, fn),
	};
}
