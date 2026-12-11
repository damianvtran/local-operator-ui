/**
 * Ceiling for eager inline previews, not files the media viewers read by bytes
 * or range. Canvas persists its content in localStorage; base64 inflates it by
 * about a third, and the app shares a quota of roughly 5 MB.
 *
 * Keep the budget independent of viewer routing so Bridge's in-memory text
 * preview can share it without loading the CodeMirror language registry.
 */
export const MAX_EAGER_READ_BYTES = 1024 * 1024;
