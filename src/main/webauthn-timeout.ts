/**
 * How long a surfaced chooser may stay unanswered before the request is
 * cancelled. Bounded rather than indefinite: an unanswered
 * `select-webauthn-account` keeps the page's `credentials.get()` pending, and a
 * promise nobody can settle is exactly the dead end `webauthn.ts` exists to
 * avoid. Sixty seconds matches the browser session's own origin-prompt TTL.
 *
 * Lives in its own leaf module (re-exported by `webauthn.ts`) so `AuthRequests`
 * can derive its bounded lifetime from this constant without importing the
 * native chooser module (`src/main/webauthn.ts`), which startup tests stub with
 * a narrower surface.
 */
export const WEBAUTHN_CHOOSER_TIMEOUT_MS = 60_000;
