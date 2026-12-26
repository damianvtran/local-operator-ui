/**
 * How long a memorized conversation scroll position stays restorable.
 *
 * Operator request (2026-12-26): quick switches away and back keep the reader's
 * place, but returning to a conversation after a longer absence - during which
 * the conversation may have materially progressed - lands at its latest
 * progress instead of somewhere far back. The clock starts when the position
 * itself was MEASURED, never when paint rows were re-saved or read back.
 *
 * Zero dependencies on purpose: both the in-memory chat paint cache and Team
 * Bridge's localStorage view memory share one policy, and Team Bridge's storage
 * unit tests bundle `team-bridge-view-memory.ts` with esbuild `platform:
 * "neutral"` and no path aliases. Relative imports only, never `@shared/...`,
 * and never pull transcript-reducer or i18n into this module.
 */
export const CONVERSATION_SCROLL_TTL_MS = 5 * 60 * 1000;
