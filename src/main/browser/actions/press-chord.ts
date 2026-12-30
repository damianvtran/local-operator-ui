/**
 * The `press` key-chord grammar: ONE source of truth, vendored from
 * `damianvtran/local-operator`'s `extension/src/driver/press-chord.ts` so the
 * desktop host and the browser extension parse and canonicalise chords with the
 * exact same closed tables (`KeyDescriptor`, `ParsedChord`, `parsePressChord`,
 * `describeRefusedKey`).
 *
 * This module stays at its historical import path as a pure re-export so
 * existing callers and `scripts/browser-press-chord.test.mjs` keep working
 * unchanged. Never edit grammar rules here — change them in lop's driver and
 * re-pin with `scripts/sync-vendored.mjs --from <sha>`. (Types are re-exported
 * with `export type` for `isolatedModules`.)
 */
export {
	describeRefusedKey,
	parsePressChord,
} from "../vendor/driver/press-chord";
export type { KeyDescriptor, ParsedChord } from "../vendor/driver/press-chord";
