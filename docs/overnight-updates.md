# Automatic updates on macOS (overnight and on quit)

Settings → App updates includes **Automatic updates**. The default is on when no
preference has been written. A malformed or unreadable preference is not taken
as consent. Manual update controls and relaunch behavior are unchanged.

Two stay-closed paths share this preference on a packaged macOS desktop started
normally (not `npx`, not quiet rig mode):

1. **Overnight windowless updates (desktop + managed backend).** While the app
   is left running in the Dock with all windows closed, it checks in the local
   01:00–05:00 window, after an hour of OS inactivity and at least an hour since
   app launch or system resume. Leaving a window open is not supported for
   unattended cutover: the text draft store is not proof that all work in that
   window can survive restart (storage failures can leave a draft in memory, and
   credentials, uploads, embedded tabs and other editors have independent
   lifetimes).
2. **Explicit-Quit staged desktop install without reopening.** After a settled
   silent check (or verified download) observes a newer desktop release, main
   silently pre-stages one verified stay-closed bundle (`launchAfterInstallation:
   false`) in the background with all renderer progress/error emissions
   suppressed. When you explicitly quit (`Cmd+Q`) and clean teardown finishes,
   `will-quit` synchronously hands off that pre-staged bundle to direct ShipIt
   so the app swaps cleanly after exit without reopening. Closing windows
   (`Cmd+W` / `window-all-closed`) keeps the app in the Dock and never invokes
   explicit-Quit handoff.

## Background pre-staging and preemption

Background pre-staging runs only after a cheap local eligibility pre-check
(packaged macOS, preference enabled, pinned Electron `45.1.0`, installed in
Applications, not running from a disk image, no unresolved or live dependency
on a legacy bundled interpreter, executable `ShipIt`, same volume as `userData`,
disk headroom above `requiredDiskBytes` / `APP_OWNED_PUBLISH_HEADROOM_BYTES`,
and no pending install marker). It avoids the initial 3 s startup burst via a
bounded unref'd delay, reuses verified cached `.zip` downloads without clobbering
manual artifact paths on failure, pins active managed backend predecessors before
staging, and releases the shared `"overnight"` update lease as soon as staging
finishes.

Older installations can leave `local-operator-venv` or `local-operator-venv-dev`
for rollback. A `pyvenv.cfg` can still name the same `.app` after its old
`Contents/Resources/python` or `python_aarch64` tree was replaced by the inert
`python-runtime-seed`. The startup log reports the missing tree or bundle, but
neither blocks a swap. If either environment still names a present legacy tree
(even a partial one), or its dependency cannot be determined, automatic desktop
staging and handoff defer. This check runs again on explicit quit and before
an overnight cutover, including reuse of an earlier stage. It never edits or
removes the old environments.

Any manual update IPC (`download-update`, `quit-and-install`,
`install-combined-update`, `update-backend`) or turning **Automatic updates**
off immediately preempts an in-flight pre-stage — cancelling download and
aborting `ditto` via `AbortSignal`, removing partial staging files, and freeing
the lease — so manual updates never hit a spurious lock error. Manual
`quit-and-install` and `install-combined-update` discard any pre-staged
stay-closed tree on entry and preserve normal relaunch + watchdog behavior.

## Overnight backend coordination and predecessor retention

Only a directly launched backend from the app's own managed environment is
eligible for overnight windowless cutover. An adopted/external backend, older
backend without idle-update v1, a wrong or missing identity, or an unconfirmed
release defers cutover. If an otherwise eligible windowless check finds no
private backend stop channel (for example, a global installation), it still
checks the desktop feed and can pre-stage a release for a later explicit quit.
That check does not repair, stop or update the backend, install the desktop
update, or quit the app. The same overnight hours, inactivity, preference and
busy checks apply.

For an eligible cutover, the desktop download and extraction (or reuse of an
intact pre-staged bundle when its version matches) and a candidate backend
environment's smoke check finish before the old daemon is asked to stop. If the
backend defers solely on `deferred owned-work` and the policy and version still
match, the pre-staged desktop bundle is restored rather than discarded.

Backend promotion and native handoff need both a matching private FD acceptance
and zero exit from that exact child. Unknown outcomes do not permit an install
or a signal; they leave normal recovery available. The backend is restarted on
the published selection for a backend-only cutover. For an app cutover it is
started on the next ordinary app launch instead.

No unattended action restarts a detached session runtime or the relay. Ready
predecessors and their runtime paths are pinned before either kind of cutover
(and during desktop pre-staging when an owned managed backend selection is
active); the existing reaper still handles other abandoned trees and reads the
pins on subsequent manual runs. The packaged backend's measured disk preflight
floor is checked before staging and again before a backend cutover. Pins are
conservative because the current session reference catalogue is not a complete
lifetime proof for the separate relay. There is no automatic expiry on those
pins; the updater defers on low disk rather than deleting a potentially active
tree.

## Explicit-Quit handoff and stay-closed safety invariants

`before-quit` cancels timers and in-flight pre-stage/overnight downloads while
preserving an already-staged bundle; a cancelled quit dialog resumes normal
scheduling. At `will-quit`, explicit-Quit handoff runs only at clean exit
terminals — after `backendService.stop(false)` settles (or on clean synchronous
early return) and before `scheduleReopenAtQuitTerminal()` — and never on cleanup
failure, failsafe timeout, `headlessFirstRunSetup.failed()`, or when a user
reopen is already pending (`relaunchPending.hasPending()`).

Both overnight cutover and explicit-Quit handoff share one
`commitStayClosedAppHandoff` path on the exact Electron `45.1.0` runtime whose
Squirrel.Mac `launchAfterInstallation: false` bit is known. The handoff passes
`launchAfterInstallation: false` and `allowForcedQuit: false` (it never forces
an unresponsive app to quit), writes `PendingInstallMarker` with `stayClosed:
true` and `watchdogPid: null`, never launches a relaunch watchdog, and cannot
reach the manual native fallback. Opening the app while a stay-closed swap is
active is held by the usual update guard with `relaunchEnsured: false` and no
watchdog; the app does not subsequently open by itself. Startup recovery reaps
orphan staging trees only when no Squirrel job and no direct ShipIt installer
is running.

The automatic, explicit-Quit, and combined manual paths share the same strict
staging check: the staged app must have a valid seal and satisfy the installed
app’s designated requirement. An unreadable requirement or a mismatch (codesign
exit 3) refuses cleanly without touching the backend or emitting an install
block.
