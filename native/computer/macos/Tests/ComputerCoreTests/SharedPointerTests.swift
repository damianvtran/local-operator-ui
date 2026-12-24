import AppKit
import CoreGraphics
import Foundation
import Testing
@testable import ComputerCore
@testable import LocalOperatorComputer

/// Mock shared-pointer driver recording every hide/mirror/restore call without touching real OS cursor state.
private final class MockSharedPointerDriver: SharedPointerDriver, @unchecked Sendable {
    private let lock = NSLock()
    var initialPointer: CGPoint?
    var displays: [CGRect]
    var hideCount = 0
    var showCount = 0
    var mirrorPositions: [CGPoint] = []
    var restoredPositions: [CGPoint] = []
    var shutdownCount = 0

    init(
        initialPointer: CGPoint? = CGPoint(x: 250, y: 350),
        displays: [CGRect] = [CGRect(x: 0, y: 0, width: 1440, height: 900)]
    ) {
        self.initialPointer = initialPointer
        self.displays = displays
    }

    func currentCursorLocation() -> CGPoint? {
        lock.withLock { initialPointer }
    }

    func activeDisplayBounds() -> [CGRect] {
        lock.withLock { displays }
    }

    func hideHardwareCursorAndShowMirror(at point: CGPoint) {
        lock.withLock {
            hideCount += 1
            mirrorPositions.append(point)
        }
    }

    func updateUserCursorMirror(to point: CGPoint) {
        lock.withLock {
            mirrorPositions.append(point)
        }
    }

    func restoreHardwareCursor(to point: CGPoint?, showHardwareCursor: Bool) {
        lock.withLock {
            if let point {
                restoredPositions.append(point)
            }
            if showHardwareCursor {
                showCount += 1
            }
        }
    }

    func shutdown() {
        lock.withLock {
            shutdownCount += 1
        }
    }

    func snapshot() -> (hides: Int, shows: Int, mirrors: [CGPoint], restores: [CGPoint]) {
        lock.withLock { (hideCount, showCount, mirrorPositions, restoredPositions) }
    }
}

private final class DummyHTTPHandler: ComputerHostHandler, @unchecked Sendable {
    func isReady() async -> Bool { true }
    func handleStatus(context: AuthenticatedRequestContext, params: StatusParams) async throws -> StatusResult {
        throw ComputerAPIError(httpStatus: 501, code: "not_implemented", message: "unused")
    }
    func handleApps(context: AuthenticatedRequestContext, params: AppsParams) async throws -> AppsResult {
        throw ComputerAPIError(httpStatus: 501, code: "not_implemented", message: "unused")
    }
    func handleObserve(context: AuthenticatedRequestContext, params: ObserveParams) async throws -> ObservationResult {
        throw ComputerAPIError(httpStatus: 501, code: "not_implemented", message: "unused")
    }
    func handleAct(context: AuthenticatedRequestContext, params: ActParams) async throws -> ActionReceipt {
        throw ComputerAPIError(httpStatus: 501, code: "not_implemented", message: "unused")
    }
    func handleBatch(context: AuthenticatedRequestContext, params: BatchParams) async throws -> BatchResult {
        throw ComputerAPIError(httpStatus: 501, code: "not_implemented", message: "unused")
    }
    func handleLease(context: AuthenticatedRequestContext, params: LeaseParams) async throws -> LeaseResult {
        throw ComputerAPIError(httpStatus: 501, code: "not_implemented", message: "unused")
    }
    func handleLeaseUpdate(context: AuthenticatedRequestContext, params: LeaseUpdateParams) async throws -> LeaseUpdateResult {
        throw ComputerAPIError(httpStatus: 501, code: "not_implemented", message: "unused")
    }
    func handlePermissionsGuide(context: AuthenticatedRequestContext, params: PermissionsGuideParams) async throws -> PermissionsGuideResult {
        throw ComputerAPIError(httpStatus: 501, code: "not_implemented", message: "unused")
    }
    func handleHUDShow(context: AuthenticatedRequestContext, params: HUDShowParams) async throws -> HUDVisibilityResult {
        throw ComputerAPIError(httpStatus: 501, code: "not_implemented", message: "unused")
    }
    func handleHUDHide(context: AuthenticatedRequestContext, params: HUDHideParams) async throws -> HUDVisibilityResult {
        throw ComputerAPIError(httpStatus: 501, code: "not_implemented", message: "unused")
    }
    func handleHUDDisplay(context: AuthenticatedRequestContext, params: HUDDisplayParams) async throws -> HUDDisplayResult {
        throw ComputerAPIError(httpStatus: 501, code: "not_implemented", message: "unused")
    }
    func handleVoiceToggle(context: AuthenticatedRequestContext, params: VoiceToggleParams) async throws -> VoiceToggleResult {
        throw ComputerAPIError(httpStatus: 501, code: "not_implemented", message: "unused")
    }
    func handleVoiceSample(context: AuthenticatedRequestContext, params: VoiceSampleParams) async throws -> VoiceSampleResult {
        throw ComputerAPIError(httpStatus: 501, code: "not_implemented", message: "unused")
    }
    func handleVoiceStream(context: AuthenticatedRequestContext, params: VoiceStreamParams) async throws -> AsyncStream<Data> {
        throw ComputerAPIError(httpStatus: 501, code: "not_implemented", message: "unused")
    }
    func handleVoiceCue(context: AuthenticatedRequestContext, params: VoiceCueParams) async throws -> VoiceCueResult {
        throw ComputerAPIError(httpStatus: 501, code: "not_implemented", message: "unused")
    }
    func handleShortcutConfigure(context: AuthenticatedRequestContext, params: ShortcutConfigureParams) async throws -> ShortcutConfigureResult {
        throw ComputerAPIError(httpStatus: 501, code: "not_implemented", message: "unused")
    }
    func handleShortcutTest(context: AuthenticatedRequestContext, params: ShortcutTestParams) async throws -> ShortcutTestResult {
        throw ComputerAPIError(httpStatus: 501, code: "not_implemented", message: "unused")
    }
    func handleDirectEvents(context: AuthenticatedRequestContext, params: DirectEventsParams) async throws -> DirectEventsResult {
        throw ComputerAPIError(httpStatus: 501, code: "not_implemented", message: "unused")
    }
    func handleDirectAck(context: AuthenticatedRequestContext, params: DirectAckParams) async throws -> DirectAckResult {
        throw ComputerAPIError(httpStatus: 501, code: "not_implemented", message: "unused")
    }
    func handleCursorState(context: AuthenticatedRequestContext, params: CursorStateParams) async throws -> CursorStateResult {
        throw ComputerAPIError(httpStatus: 501, code: "not_implemented", message: "unused")
    }
    func handleRecordStart(context: AuthenticatedRequestContext, params: RecordStartParams) async throws -> RecordStartResult {
        throw ComputerAPIError(httpStatus: 501, code: "not_implemented", message: "unused")
    }
    func handleRecordStop(context: AuthenticatedRequestContext, params: RecordStopParams) async throws -> RecordStopResult {
        throw ComputerAPIError(httpStatus: 501, code: "not_implemented", message: "unused")
    }
    func handleRecordStatus(context: AuthenticatedRequestContext, params: RecordStatusParams) async throws -> RecordStatusResult {
        throw ComputerAPIError(httpStatus: 501, code: "not_implemented", message: "unused")
    }
    func handleRestart(context: AuthenticatedRequestContext, params: RestartParams) async throws -> RestartResult {
        throw ComputerAPIError(httpStatus: 501, code: "not_implemented", message: "unused")
    }
    func didFlushRestartResponse(params: RestartParams) {}
    func serverDidStop() {}
}

@Suite("Real-device shared dual-cursor, finite AX geometry, return_screenshot wire alignment, and AXMenuBar fixes")
struct SharedPointerAndLiveFixesTests {
    // MARK: - Fix 1: Non-Hijacking Shared-Control Dual Cursor

    @Test("Fix 1a: Synthetic CGEventSource sets localEventsSuppressionInterval == 0.0")
    func syntheticEventSourceZeroLocalSuppression() throws {
        let source = try #require(InputEngine.makeSyntheticEventSource())
        #expect(source.localEventsSuppressionInterval == 0.0)
    }

    @Test("Fix 1b: SharedPointerState preserves user pointer, accumulates live deltas across multi-display bounds, and balances hide/show strictly")
    func sharedPointerStateDeltaTrackingAndBalance() {
        let state = SharedPointerState()
        let displays = [
            CGRect(x: 0, y: 0, width: 1440, height: 900),
            CGRect(x: -1920, y: 0, width: 1920, height: 1080),
        ]

        // 1. Idle physical mouse move tracks exact location without requesting mirror update.
        let idleMove = state.recordPhysicalMouseMoved(
            location: CGPoint(x: 300, y: 400),
            deltaX: 12,
            deltaY: -4,
            displayBounds: displays
        )
        #expect(idleMove == SharedPointerState.PhysicalMoveResult(location: CGPoint(x: 300, y: 400), mirrorShouldUpdate: false))
        #expect(state.userPointerLocation == CGPoint(x: 300, y: 400))

        // 2. Begin burst (0 -> 1) hides hardware cursor once and snapshots saved user pos.
        let b1 = state.beginInjection(leaseId: "lease_1", currentCursorLocation: { CGPoint(x: 999, y: 999) }, displayBounds: displays)
        #expect(b1.savedUserPosition == CGPoint(x: 300, y: 400))
        #expect(b1.shouldHideHardwareCursor == true)
        #expect(b1.activeDepth == 1)
        #expect(state.isHardwareCursorHidden == true)

        // 3. Re-entrant begin (1 -> 2) does NOT hide hardware cursor a second time.
        let b2 = state.beginInjection(leaseId: "lease_1", currentCursorLocation: { CGPoint(x: 999, y: 999) }, displayBounds: displays)
        #expect(b2.shouldHideHardwareCursor == false)
        #expect(b2.activeDepth == 2)

        // 4. Physical movement during burst ignores agent-warped `location` and accumulates real HID deltas!
        let m1 = state.recordPhysicalMouseMoved(
            location: CGPoint(x: 1200, y: 800), // Agent-warped OS location — must be ignored!
            deltaX: 25.0,
            deltaY: -15.0,
            displayBounds: displays
        )
        #expect(m1 == SharedPointerState.PhysicalMoveResult(location: CGPoint(x: 325, y: 385), mirrorShouldUpdate: true))

        let m2 = state.recordPhysicalMouseMoved(
            location: CGPoint(x: 1210, y: 805),
            deltaX: -400.0, // Crosses onto left external display (-1920..0) cleanly!
            deltaY: 10.0,
            displayBounds: displays
        )
        #expect(m2 == SharedPointerState.PhysicalMoveResult(location: CGPoint(x: -75, y: 395), mirrorShouldUpdate: true))

        // 5. Ending inner token (2 -> 1) keeps cursor hidden; ending outer token (1 -> 0) restores to saved + deltas!
        let e2 = state.endInjection(tokenId: b2.tokenId)
        #expect(e2.wasReleased == true && e2.shouldShowHardwareCursor == false && e2.restorePosition == nil && e2.activeDepth == 1)

        let e1 = state.endInjection(tokenId: b1.tokenId)
        #expect(e1.wasReleased == true)
        #expect(e1.shouldShowHardwareCursor == true)
        #expect(e1.restorePosition == CGPoint(x: -75, y: 395))
        #expect(e1.activeDepth == 0)
        #expect(state.isHardwareCursorHidden == false)

        // 6. Duplicate endInjection is strictly idempotent (never double-shows).
        let dup = state.endInjection(tokenId: b1.tokenId)
        #expect(dup.wasReleased == false && dup.shouldShowHardwareCursor == false && dup.restorePosition == nil)

        // 7. Clamping keeps out-of-bounds accumulated deltas inside nearest active display.
        let b3 = state.beginInjection(leaseId: "lease_1", currentCursorLocation: { nil }, displayBounds: displays)
        _ = state.recordPhysicalMouseMoved(location: .zero, deltaX: -5_000, deltaY: 5_000, displayBounds: displays)
        let e3 = state.endInjection(tokenId: b3.tokenId)
        #expect(e3.restorePosition == CGPoint(x: -1920, y: 1079))
        #expect(e3.shouldShowHardwareCursor == true)
    }

    @Test("Fix 1c: Cooperative PhysicalInputMonitor tracks moves/drags/clicks without interrupting leases, ignores scroll/key/synthetic, and explicit interruptByUser still revokes cleanly")
    func physicalInputMonitorCooperativeTrackingAndExplicitInterrupt() throws {
        let screen = [CGRect(x: 0, y: 0, width: 1440, height: 900)]

        // 1. Verify CGEventTap & AppKit fallback masks track pointer moves/drags/clicks
        //    and NEVER intercept `.scrollWheel` or `.keyDown`.
        let trackedCGTypes: [CGEventType] = [
            .mouseMoved,
            .leftMouseDragged, .rightMouseDragged, .otherMouseDragged,
            .leftMouseDown, .rightMouseDown, .otherMouseDown,
        ]
        for evType in trackedCGTypes {
            #expect(
                (PhysicalInputMonitor.monitoredCGEventMask & (1 << evType.rawValue)) != 0,
                "Expected CGEventMask to track pointer event \(evType.rawValue)"
            )
            #expect(PhysicalInputMonitor.isTrackedPointerEvent(evType) == true)
        }
        for excludedType: CGEventType in [.scrollWheel, .keyDown] {
            #expect(
                (PhysicalInputMonitor.monitoredCGEventMask & (1 << excludedType.rawValue)) == 0,
                "Expected CGEventMask to exclude \(excludedType.rawValue)"
            )
            #expect(PhysicalInputMonitor.isTrackedPointerEvent(excludedType) == false)
        }
        #expect(PhysicalInputMonitor.monitoredNSEventMask.contains(.mouseMoved))
        #expect(PhysicalInputMonitor.monitoredNSEventMask.contains(.leftMouseDragged))
        #expect(PhysicalInputMonitor.monitoredNSEventMask.contains(.rightMouseDragged))
        #expect(PhysicalInputMonitor.monitoredNSEventMask.contains(.otherMouseDragged))
        #expect(PhysicalInputMonitor.monitoredNSEventMask.contains(.leftMouseDown))
        #expect(PhysicalInputMonitor.monitoredNSEventMask.contains(.rightMouseDown))
        #expect(PhysicalInputMonitor.monitoredNSEventMask.contains(.otherMouseDown))
        #expect(!PhysicalInputMonitor.monitoredNSEventMask.contains(.scrollWheel))
        #expect(!PhysicalInputMonitor.monitoredNSEventMask.contains(.keyDown))

        // 2. Active lease + armed monitor + shared pointer coordinator.
        let leaseMgr = LeaseManager()
        let lease = try leaseMgr.acquire(
            sessionId: "s_coop", turnId: nil, workerId: nil,
            mode: .input, target: Target(appId: "com.example.App"), ttlSeconds: 30, cursorScope: .desktop
        )
        let monitor = PhysicalInputMonitor()
        let driver = MockSharedPointerDriver(initialPointer: CGPoint(x: 100, y: 100), displays: screen)
        let coordinator = SharedPointerCoordinator(physicalMonitor: monitor, driver: driver)
        let lock = NSLock()
        nonisolated(unsafe) var interruptReasons: [String] = []
        nonisolated(unsafe) var revokedReasons: [String] = []
        leaseMgr.setRevocationHandler { revokedLease, reason in
            lock.withLock { revokedReasons.append(reason) }
            coordinator.releaseAll(forLease: revokedLease.leaseId)
        }
        monitor.setInterruptHandler { reason in
            lock.withLock { interruptReasons.append(reason) }
            _ = leaseMgr.interruptByUser(reason: reason)
        }
        monitor.armForTesting(initialPointerLocation: CGPoint(x: 100, y: 100), displayBounds: screen)

        // 3. NO physical user desktop event EVER fires onInterrupt, disarms monitor, or revokes the lease!
        //    Moves, drags, and clicks continuously update userPointerLocation while idle.
        let idlePointerEvents: [(CGEventType, CGPoint)] = [
            (.mouseMoved, CGPoint(x: 420, y: 510)),
            (.leftMouseDown, CGPoint(x: 425, y: 515)),
            (.leftMouseDragged, CGPoint(x: 460, y: 530)),
            (.rightMouseDown, CGPoint(x: 500, y: 540)),
            (.rightMouseDragged, CGPoint(x: 520, y: 560)),
            (.otherMouseDown, CGPoint(x: 550, y: 580)),
            (.otherMouseDragged, CGPoint(x: 575, y: 600)),
        ]
        for (evType, pt) in idlePointerEvents {
            monitor.processCGEvent(type: evType, location: pt, deltaX: 5, deltaY: 5, userData: 0, displayBounds: screen)
            #expect(monitor.isArmed == true, "Expected monitor to stay armed on \(evType.rawValue)")
            #expect(lock.withLock { interruptReasons.isEmpty }, "Expected zero interrupts on \(evType.rawValue)")
            #expect(monitor.userPointerLocation == pt, "Expected pointer location update on \(evType.rawValue)")
            #expect(leaseMgr.isLeaseCurrentlyValid(leaseId: lease.leaseId, sessionId: lease.sessionId, requiredMode: .input))
        }
        // Physical scrollWheel and keyDown NEVER interrupt or mutate pointer location either.
        for nonPointer: CGEventType in [.scrollWheel, .keyDown] {
            monitor.processCGEvent(type: nonPointer, location: CGPoint(x: 999, y: 888), deltaX: 10, deltaY: 10, userData: 0, displayBounds: screen)
            #expect(monitor.isArmed == true)
            #expect(lock.withLock { interruptReasons.isEmpty })
            #expect(monitor.userPointerLocation == CGPoint(x: 575, y: 600))
            #expect(leaseMgr.isLeaseCurrentlyValid(leaseId: lease.leaseId, sessionId: lease.sessionId, requiredMode: .input))
        }

        // 4. Synthetic tagged events are completely ignored across every event type.
        for synthType: CGEventType in [.mouseMoved, .leftMouseDragged, .rightMouseDragged, .otherMouseDragged, .leftMouseDown, .rightMouseDown, .otherMouseDown, .scrollWheel, .keyDown] {
            monitor.processCGEvent(type: synthType, location: CGPoint(x: 900, y: 900), deltaX: 50, deltaY: 50, userData: PhysicalInputMonitor.syntheticEventTag, displayBounds: screen)
        }
        #expect(monitor.isArmed == true)
        #expect(monitor.userPointerLocation == CGPoint(x: 575, y: 600))

        // 5. During an active synthetic pointer burst, physical moves, clicks, and drags accumulate
        //    real HID deltas (ignoring agent-warped `location`), smoothly update the mirror, and
        //    NEVER interrupt the lease!
        let burstToken = coordinator.beginInjection(forLease: lease.leaseId)
        #expect(driver.snapshot().hides == 1 && driver.snapshot().shows == 0)

        monitor.processCGEvent(type: .mouseMoved, location: CGPoint(x: 999, y: 888), deltaX: 25, deltaY: -20, userData: 0, displayBounds: screen)
        #expect(monitor.userPointerLocation == CGPoint(x: 600, y: 580))

        monitor.processCGEvent(type: .leftMouseDown, location: CGPoint(x: 999, y: 888), deltaX: 0, deltaY: 0, userData: 0, displayBounds: screen)
        #expect(monitor.userPointerLocation == CGPoint(x: 600, y: 580))

        monitor.processCGEvent(type: .leftMouseDragged, location: CGPoint(x: 999, y: 888), deltaX: 15, deltaY: 10, userData: 0, displayBounds: screen)
        #expect(monitor.userPointerLocation == CGPoint(x: 615, y: 590))

        monitor.processCGEvent(type: .rightMouseDragged, location: CGPoint(x: 999, y: 888), deltaX: -5, deltaY: 10, userData: 0, displayBounds: screen)
        #expect(monitor.userPointerLocation == CGPoint(x: 610, y: 600))

        monitor.processCGEvent(type: .scrollWheel, location: CGPoint(x: 999, y: 888), deltaX: 0, deltaY: -3, userData: 0, displayBounds: screen)
        monitor.processCGEvent(type: .keyDown, location: CGPoint(x: 999, y: 888), deltaX: 0, deltaY: 0, userData: 0, displayBounds: screen)

        #expect(monitor.isArmed == true)
        #expect(lock.withLock { interruptReasons.isEmpty })
        #expect(leaseMgr.isLeaseCurrentlyValid(leaseId: lease.leaseId, sessionId: lease.sessionId, requiredMode: .input))
        #expect(driver.snapshot().mirrors.contains(CGPoint(x: 600, y: 580)))
        #expect(driver.snapshot().mirrors.contains(CGPoint(x: 615, y: 590)))
        #expect(driver.snapshot().mirrors.contains(CGPoint(x: 610, y: 600)))

        coordinator.endInjection(burstToken)
        #expect(driver.snapshot().hides == 1 && driver.snapshot().shows == 1)
        #expect(driver.snapshot().restores.last == CGPoint(x: 610, y: 600))

        // Confirm the lease survived every physical move/drag/click/scroll/key intact, then release cleanly.
        _ = try leaseMgr.release(leaseId: lease.leaseId, sessionId: lease.sessionId)
        #expect(lock.withLock { revokedReasons } == ["released"])
        lock.withLock { revokedReasons.removeAll() }

        // 6. Explicit stop controls (`⌘.` emergency_stop, HUD stop_button, /interrupt) STILL
        //    revoke active leases immediately and balance CGDisplayHideCursor/ShowCursor cleanly!
        for explicitReason in ["emergency_stop", "stop_button", "explicit_interrupt"] {
            let activeLease = try leaseMgr.acquire(
                sessionId: "s_\(explicitReason)", turnId: nil, workerId: nil,
                mode: .input, target: Target(appId: "com.example.App"), ttlSeconds: 30, cursorScope: .desktop
            )
            _ = coordinator.beginInjection(forLease: activeLease.leaseId)
            #expect(coordinator.activeDepth == 1)
            let beforeSnap = driver.snapshot()
            #expect(beforeSnap.hides == beforeSnap.shows + 1)

            let revoked = leaseMgr.interruptByUser(reason: explicitReason)
            #expect(revoked?.leaseId == activeLease.leaseId)
            #expect(!leaseMgr.isLeaseCurrentlyValid(leaseId: activeLease.leaseId, sessionId: activeLease.sessionId, requiredMode: .input))
            #expect(coordinator.activeDepth == 0)
            let afterSnap = driver.snapshot()
            #expect(afterSnap.hides == afterSnap.shows, "Explicit \(explicitReason) must balance hide/show cleanly")
        }
        #expect(lock.withLock { revokedReasons } == ["user_interrupted", "user_interrupted", "user_interrupted"])
    }

    @Test("Fix 1d: InputEngine preserves user cursor across hover, click, scroll, drag, mouse_down->mouse_up, pressMenu, and revocations")
    func inputEngineSharedPointerPreservationAcrossAllPointerOps() async throws {
        let policy = PolicyEngine()
        let target = Target(appId: "com.example.Canvas")
        let leaseMgr = LeaseManager()
        let focusEpoch = FocusEpochTracker()
        let lease = try leaseMgr.acquire(
            sessionId: "s_shared", turnId: nil, workerId: nil,
            mode: .input, target: target, ttlSeconds: 30, cursorScope: .desktop
        )
        let allowedBounds = Rect(x: 0, y: 0, width: 1440, height: 900)
        let screen = [CGRect(x: 0, y: 0, width: 1440, height: 900)]
        let userStart = CGPoint(x: 180, y: 220)

        let monitor = PhysicalInputMonitor()
        monitor.armForTesting(initialPointerLocation: userStart, displayBounds: screen)
        let driver = MockSharedPointerDriver(initialPointer: userStart, displays: screen)
        let coordinator = SharedPointerCoordinator(physicalMonitor: monitor, driver: driver)

        let postedLock = NSLock()
        nonisolated(unsafe) var moveDuringClick = false
        nonisolated(unsafe) var postedEvents: [(CGEventType, CGPoint)] = []

        let input = InputEngine(
            policy: policy,
            leaseManager: leaseMgr,
            axEngine: AccessibilityEngine(policy: policy, diffEngine: AXDiffEngine(), focusEpoch: focusEpoch),
            captureEngine: ScreenCaptureEngine(policy: policy, focusEpoch: focusEpoch, secureInputProvider: { false }),
            physicalMonitor: monitor,
            sharedPointer: coordinator,
            focusEpoch: focusEpoch,
            destinationDiagnoser: { _, _ in .valid(anchor: nil, windowBounds: allowedBounds) },
            eventPoster: { ev in
                postedLock.withLock { postedEvents.append((ev.type, ev.location)) }
                // Simulate the user moving their physical hand (+15, -10) right in the middle of a click!
                let shouldMove = postedLock.withLock { () -> Bool in
                    if moveDuringClick && ev.type == .leftMouseDown {
                        moveDuringClick = false
                        return true
                    }
                    return false
                }
                if shouldMove {
                    monitor.processCGEvent(
                        type: .mouseMoved,
                        location: CGPoint(x: 700, y: 500),
                        deltaX: 15,
                        deltaY: -10,
                        userData: 0,
                        displayBounds: screen
                    )
                }
            }
        )
        let dest = InputEngine.InputDestination(lease: lease, target: target, allowDisplayWideDispatch: true)

        // 1. Hover -> agent moves to (600, 400), user cursor restores to exact (180, 220) (delta = 0.0 pt).
        try input.performHover(input: dest, at: CGPoint(x: 600, y: 400))
        var snap = driver.snapshot()
        #expect(snap.hides == 1 && snap.shows == 1)
        #expect(snap.restores.last == userStart)
        #expect(coordinator.activeDepth == 0)

        // 2. Click while user physically moves (+15, -10) -> restores to (195, 210)!
        postedLock.withLock { moveDuringClick = true }
        try await input.performClick(input: dest, at: CGPoint(x: 700, y: 500), button: .left, clickCount: 1, modifiers: [])
        snap = driver.snapshot()
        #expect(snap.hides == 2 && snap.shows == 2)
        #expect(snap.restores.last == CGPoint(x: 195, y: 210))
        #expect(snap.mirrors.contains(CGPoint(x: 195, y: 210)))

        // 3. Scroll -> restores to (195, 210).
        try input.performScroll(input: dest, at: CGPoint(x: 720, y: 510), deltaX: 0, deltaY: -3, modifiers: [])
        snap = driver.snapshot()
        #expect(snap.hides == 3 && snap.shows == 3)
        #expect(snap.restores.last == CGPoint(x: 195, y: 210))

        // 4. Drag -> restores to (195, 210).
        _ = try await input.performDrag(
            input: dest, label: "Drag",
            from: CGPoint(x: 300, y: 300), waypoints: [], to: CGPoint(x: 500, y: 450),
            button: .left, durationMs: 0, modifiers: []
        )
        snap = driver.snapshot()
        #expect(snap.hides == 4 && snap.shows == 4)
        #expect(snap.restores.last == CGPoint(x: 195, y: 210))

        // 5. Split mouse_down -> hover -> mouse_up holds injection balanced until mouse_up completes!
        try input.performMouseDown(input: dest, at: CGPoint(x: 400, y: 400), button: .left, modifiers: [])
        snap = driver.snapshot()
        #expect(snap.hides == 5 && snap.shows == 4)
        #expect(coordinator.activeDepth == 1)

        // User moves (+5, +20) while button is held -> mirror tracks smoothly to (200, 230).
        monitor.processCGEvent(type: .mouseMoved, location: CGPoint(x: 405, y: 420), deltaX: 5, deltaY: 20, userData: 0, displayBounds: screen)
        try input.performHover(input: dest, at: CGPoint(x: 450, y: 420))
        snap = driver.snapshot()
        #expect(snap.hides == 5 && snap.shows == 4) // Re-entrant hover kept depth balanced without extra hide/show!
        #expect(coordinator.activeDepth == 1)

        try input.performMouseUp(input: dest, at: CGPoint(x: 450, y: 420), button: .left, modifiers: [])
        snap = driver.snapshot()
        #expect(snap.hides == 5 && snap.shows == 5)
        #expect(snap.restores.last == CGPoint(x: 200, y: 230))
        #expect(coordinator.activeDepth == 0)

        // 6. pressMenu wraps menu hover+click and restores cleanly (including on stale_ref failure!).
        let menuWin = CursorWindow(pid: 55, id: "42", bounds: CGRect(x: 0, y: 0, width: 800, height: 600))
        let popup = CursorWindow(pid: 55, id: "78", bounds: CGRect(x: 100, y: 24, width: 200, height: 150), layer: Int(CGWindowLevelForKey(.popUpMenuWindow)))
        let menuAnchor = CursorAnchor(point: CGPoint(x: 150, y: 40), window: menuWin, menuSurface: popup)
        _ = try await InputEngine.pressMenu(
            lease: lease,
            manager: leaseMgr,
            sharedPointer: coordinator,
            resolve: { menuAnchor },
            hover: { _ in },
            post: { _ in }
        )
        snap = driver.snapshot()
        #expect(snap.hides == 6 && snap.shows == 6)
        #expect(snap.restores.last == CGPoint(x: 200, y: 230))

        // Stale menu error mid-hover MUST still balance hide/show!
        nonisolated(unsafe) var resolveCalls = 0
        await #expect(throws: ComputerAPIError.self) {
            _ = try await InputEngine.pressMenu(
                lease: lease,
                manager: leaseMgr,
                sharedPointer: coordinator,
                resolve: {
                    resolveCalls += 1
                    if resolveCalls > 1 {
                        throw ComputerAPIError(httpStatus: 409, code: "stale_ref", message: "dismissed", retryable: true)
                    }
                    return menuAnchor
                },
                hover: { _ in },
                post: { _ in }
            )
        }
        snap = driver.snapshot()
        #expect(snap.hides == 7 && snap.shows == 7)
        #expect(coordinator.activeDepth == 0)

        // 7. Lease revocation while mouse_down is held MUST still release & restore cursor strictly balanced!
        try input.performMouseDown(input: dest, at: CGPoint(x: 400, y: 400), button: .left, modifiers: [])
        #expect(coordinator.activeDepth == 1)
        _ = leaseMgr.interruptByUser(reason: "human_click")
        snap = driver.snapshot()
        #expect(snap.hides == 8 && snap.shows == 8)
        #expect(coordinator.activeDepth == 0)
        #expect(snap.restores.last == CGPoint(x: 200, y: 230))
    }

    // MARK: - Fix 2: Finite AX Geometry Guard + HTTP 500 JSON Encoding Fallback

    @Test("Fix 2: Rect rejects non-finite NaN/Infinity/negative dimensions, sanitizeAXNode drops them, and HTTPServer emits valid HTTP 500 JSON")
    func nonFiniteRectGuardAndHTTP500EncodingFallback() throws {
        // 1. Rect.isFinite and failable init?(finiteX:y:width:height:)
        #expect(Rect(finiteX: -1920, y: 0, width: 1920, height: 1080) != nil)
        #expect(Rect(finiteX: 10, y: 20, width: 0, height: 0)?.isFinite == true)
        #expect(Rect(finiteX: .nan, y: 0, width: 100, height: 100) == nil)
        #expect(Rect(finiteX: 0, y: .infinity, width: 100, height: 100) == nil)
        #expect(Rect(finiteX: 0, y: -.infinity, width: 100, height: 100) == nil)
        #expect(Rect(finiteX: 0, y: 0, width: .nan, height: 100) == nil)
        #expect(Rect(finiteX: 0, y: 0, width: 100, height: .infinity) == nil)
        #expect(Rect(finiteX: 0, y: 0, width: -1, height: 100) == nil)
        #expect(Rect(finiteX: 0, y: 0, width: 100, height: -0.5) == nil)

        let badRect = Rect(x: .nan, y: .infinity, width: 100, height: 50)
        #expect(badRect.isFinite == false)

        // 2. PolicyEngine.sanitizeAXNode strips non-finite bounds to nil.
        let policy = PolicyEngine()
        let sanitized = policy.sanitizeAXNode(
            identityKey: "0.1#AXGroup#",
            parentIdentityKey: "0#AXWindow#",
            index: 1,
            role: "AXGroup",
            subrole: nil,
            name: "Appearance",
            value: nil,
            enabled: true,
            focused: false,
            bounds: badRect,
            actions: []
        )
        #expect(sanitized.bounds == nil)

        // 3. HTTPServer.makeSuccessHTTPResponse with unencodable NaN payload returns valid HTTP 500 ErrorResponse (NEVER HTTP 200 {"ok":false}).
        let server = ComputerHTTPServer(
            instanceId: "inst-test-500",
            sessionKey: "k",
            controlKey: "c",
            handler: DummyHTTPHandler(),
            directEventQueue: DirectEventQueue()
        )
        let badObs = ObservationResult(
            observationId: "obs_nan",
            target: Target(appId: "com.apple.systempreferences"),
            capturedAt: 1.0,
            mode: .ax,
            tree: AXTree(
                kind: .full,
                baseObservationId: nil,
                nodes: [
                    AXNode(
                        ref: "e1",
                        parent: nil,
                        index: 0,
                        role: "AXGroup",
                        name: "Appearance",
                        value: nil,
                        enabled: true,
                        focused: false,
                        bounds: badRect,
                        actions: [],
                        redacted: false
                    ),
                ],
                removed: [],
                truncated: false
            ),
            frame: nil,
            windowTitle: "Appearance",
            secureInput: false
        )
        let rawHTTP = server.makeSuccessHTTPResponse(requestId: "req-nan-1", result: badObs, keepAlive: true)
        let separator = Data("\r\n\r\n".utf8)
        let sepRange = try #require(rawHTTP.range(of: separator))
        let headerStr = try #require(String(data: rawHTTP[..<sepRange.lowerBound], encoding: .utf8))
        let bodyData = rawHTTP[sepRange.upperBound...]

        #expect(headerStr.hasPrefix("HTTP/1.1 500 Internal Server Error\r\n"))
        #expect(!headerStr.contains("HTTP/1.1 200"))

        let decodedErr = try JSONDecoder().decode(ErrorResponse.self, from: bodyData)
        #expect(decodedErr.proto == ComputerProtocol.version)
        #expect(decodedErr.instanceId == "inst-test-500")
        #expect(decodedErr.requestId == "req-nan-1")
        #expect(decodedErr.ok == false)
        #expect(decodedErr.error.code == "encoding_failed")
        #expect(decodedErr.error.retryable == false)
    }

    // MARK: - Fix 3: Cross-Repo `return_screenshot=True` Wire Alignment

    @Test("Fix 3: Receipt and BatchResult encode strict Frame schema on changed shots and omit screenshot on unchanged dedup")
    func returnScreenshotWireAlignmentForReceiptAndBatchResult() throws {
        let geom = FrameGeometry(
            native: try FrameSize(width: 2560, height: 1600),
            modelVisible: try FrameSize(width: 1280, height: 800),
            captureBounds: Rect(x: 0, y: 0, width: 1280, height: 800)
        )
        let changedShot = InlineScreenshot(
            observationId: "obs_fresh_1",
            frameId: "frame_fresh_1",
            mimeType: "image/jpeg",
            imageBase64: "ZmFrZV9qcGVn",
            width: 1280,
            height: 800,
            geometry: geom,
            windowTitle: "Notes",
            sha256: "abc123",
            unchanged: nil
        )
        let unchangedShot = InlineScreenshot(
            observationId: "obs_fresh_1",
            frameId: "frame_fresh_1",
            mimeType: "image/jpeg",
            imageBase64: nil,
            width: 1280,
            height: 800,
            geometry: geom,
            windowTitle: "Notes",
            sha256: "abc123",
            unchanged: true
        )

        #expect(changedShot.wireFrame != nil)
        #expect(unchangedShot.wireFrame == nil)

        let forbiddenFrameKeys = Set(["image_base64", "width", "height", "observation_id", "unchanged", "window_title"])
        let allowedFrameKeys = Set(["frame_id", "mime_type", "data_b64", "artifact_path", "sha256", "geometry"])

        // 1. Receipt (changed)
        let receiptChanged = ActionReceipt(
            actionKind: "click",
            observationId: "obs_0",
            newObservationId: changedShot.observationId,
            screenshot: changedShot.wireFrame,
            frameId: changedShot.frameId,
            screenshotUnchanged: false
        )
        let rcObj = try #require(try JSONSerialization.jsonObject(with: try JSONEncoder().encode(receiptChanged)) as? [String: Any])
        #expect(rcObj["new_observation_id"] as? String == "obs_fresh_1")
        #expect(rcObj["frame_id"] as? String == "frame_fresh_1")
        #expect(rcObj["screenshot_unchanged"] as? Bool == false)
        let rcShot = try #require(rcObj["screenshot"] as? [String: Any])
        let rcShotKeys = Set(rcShot.keys)
        #expect(rcShotKeys.isDisjoint(with: forbiddenFrameKeys))
        #expect(rcShotKeys.isSubset(of: allowedFrameKeys))
        #expect(rcShot["frame_id"] as? String == "frame_fresh_1")
        #expect(rcShot["data_b64"] as? String == "ZmFrZV9qcGVn")
        #expect(rcShot["sha256"] as? String == "abc123")

        // 2. Receipt (unchanged dedup)
        let receiptUnchanged = ActionReceipt(
            actionKind: "click",
            observationId: "obs_fresh_1",
            newObservationId: unchangedShot.observationId,
            screenshot: unchangedShot.wireFrame,
            frameId: unchangedShot.frameId,
            screenshotUnchanged: true
        )
        let ruObj = try #require(try JSONSerialization.jsonObject(with: try JSONEncoder().encode(receiptUnchanged)) as? [String: Any])
        #expect(ruObj["new_observation_id"] as? String == "obs_fresh_1")
        #expect(ruObj["frame_id"] as? String == "frame_fresh_1")
        #expect(ruObj["screenshot_unchanged"] as? Bool == true)
        #expect(ruObj["screenshot"] == nil)

        // 3. BatchResult (changed)
        let batchChanged = BatchResult(
            receipts: [ActionReceipt(actionKind: "click", observationId: "obs_0")],
            completed: 1,
            failedIndex: nil,
            remaining: 0,
            observationId: changedShot.observationId,
            screenshot: changedShot.wireFrame,
            frameId: changedShot.frameId,
            screenshotUnchanged: false
        )
        let bcObj = try #require(try JSONSerialization.jsonObject(with: try JSONEncoder().encode(batchChanged)) as? [String: Any])
        #expect(bcObj["observation_id"] as? String == "obs_fresh_1")
        #expect(bcObj["frame_id"] as? String == "frame_fresh_1")
        #expect(bcObj["screenshot_unchanged"] as? Bool == false)
        let bcShot = try #require(bcObj["screenshot"] as? [String: Any])
        #expect(Set(bcShot.keys).isDisjoint(with: forbiddenFrameKeys))
        #expect(Set(bcShot.keys).isSubset(of: allowedFrameKeys))

        // 4. BatchResult (unchanged dedup)
        let batchUnchanged = BatchResult(
            receipts: [ActionReceipt(actionKind: "click", observationId: "obs_fresh_1")],
            completed: 1,
            failedIndex: nil,
            remaining: 0,
            observationId: unchangedShot.observationId,
            screenshot: unchangedShot.wireFrame,
            frameId: unchangedShot.frameId,
            screenshotUnchanged: true
        )
        let buObj = try #require(try JSONSerialization.jsonObject(with: try JSONEncoder().encode(batchUnchanged)) as? [String: Any])
        #expect(buObj["observation_id"] as? String == "obs_fresh_1")
        #expect(buObj["frame_id"] as? String == "frame_fresh_1")
        #expect(buObj["screenshot_unchanged"] as? Bool == true)
        #expect(buObj["screenshot"] == nil)
    }

    // MARK: - Fix 4: Foreground AXMenuBar Open Submenu Detection

    @Test("Fix 4a: Empty AXVisibleChildren falls back to AXChildren on AXMenu")
    func emptyAXVisibleChildrenFallsBackToAXChildren() {
        let children = ["item1", "item2", "item3"]
        // Empty non-nil AXVisibleChildren on AXMenu -> MUST fall back to AXChildren!
        #expect(AccessibilityEngine.resolvedMenuChildren(role: kAXMenuRole, visible: [], children: children) == children)
        // Nil AXVisibleChildren -> AXChildren
        #expect(AccessibilityEngine.resolvedMenuChildren(role: kAXMenuRole, visible: nil, children: children) == children)
        // Non-empty AXVisibleChildren -> preferred
        #expect(AccessibilityEngine.resolvedMenuChildren(role: kAXMenuRole, visible: ["item1"], children: children) == ["item1"])
        // Non-AXMenu roles always use AXChildren
        #expect(AccessibilityEngine.resolvedMenuChildren(role: kAXMenuBarItemRole, visible: ["item1"], children: children) == children)
    }

    @Test("Fix 4b: ApplicationMenu discovers AXMenu with >1 children, accepts WindowServer popup planes, and resolves child hitTest parent")
    func applicationMenuOpenSubmenuMacOS15And26Traps() throws {
        let pid: pid_t = 77
        let ids = (0..<12).map { AXUIElementCreateApplication(pid_t(94000 + $0)) }
        // ids[0] = AXMenuBar
        // ids[1] = Apple item (index 0, skipped)
        // ids[2] = "Edit" AXMenuBarItem with 2 children: [ids[3] (badge/helper), ids[4] (AXMenu)]
        // ids[3] = AXStaticText helper child under Edit
        // ids[4] = AXMenu under Edit with children [ids[5] ("Undo"), ids[6] ("Copy"), ids[7] ("BadBounds")]
        // ids[8] = AXStaticText child INSIDE ids[5] ("Undo") returned by system-wide hitTest!
        // ids[9] = Unrelated element whose parent is NOT ids[6]

        let docWindow = CursorWindow(pid: pid, id: "42", bounds: CGRect(x: 60, y: 100, width: 640, height: 400))
        let menuBarWin = CursorWindow(
            pid: 99, id: "100", bounds: CGRect(x: 0, y: 0, width: 1440, height: 24),
            layer: Int(CGWindowLevelForKey(.mainMenuWindow)), ownerName: "Window Server", ownerBundleId: nil
        )
        // Open submenu rendered by Window Server / WindowServer (pid != app pid, ownerBundleId == nil, layer > mainMenuLevel)
        let wsPopup = CursorWindow(
            pid: 99, id: "101", bounds: CGRect(x: 120, y: 24, width: 240, height: 120),
            layer: Int(CGWindowLevelForKey(.popUpMenuWindow)), ownerName: "WindowServer", ownerBundleId: nil
        )

        func makeMenu(popupPlane: CursorWindow, hitCopyWithUnrelated: Bool = false) -> ApplicationMenu {
            ApplicationMenu(
                target: Target(appId: "com.apple.TextEdit", windowId: "42"),
                policy: PolicyEngine(),
                pid: pid,
                frontmost: pid,
                focusedWindow: "42",
                title: "Untitled.rtf",
                secure: false,
                windows: [popupPlane, menuBarWin, docWindow],
                displays: [CGRect(x: 0, y: 0, width: 1440, height: 900)],
                bar: ids[0],
                read: { el in
                    guard let idx = ids.firstIndex(where: { CFEqual($0, el) }) else { return nil }
                    switch idx {
                    case 0:
                        return .init(pid: pid, role: kAXMenuBarRole, children: [ids[1], ids[2]])
                    case 1:
                        return .init(pid: pid, role: kAXMenuBarItemRole, title: "Apple", enabled: true, bounds: Rect(x: 0, y: 0, width: 40, height: 24))
                    case 2:
                        return .init(
                            pid: pid, role: kAXMenuBarItemRole, title: "Edit", enabled: true, selected: true,
                            bounds: Rect(x: 120, y: 0, width: 60, height: 24),
                            children: [ids[3], ids[4]] // > 1 child!
                        )
                    case 3:
                        return .init(pid: pid, role: kAXStaticTextRole, title: "Edit", enabled: true, bounds: Rect(x: 120, y: 0, width: 60, height: 24))
                    case 4:
                        return .init(pid: pid, role: kAXMenuRole, children: [ids[5], ids[6], ids[7]])
                    case 5:
                        return .init(pid: pid, role: kAXMenuItemRole, title: "Undo", enabled: true, bounds: Rect(x: 120, y: 24, width: 240, height: 24))
                    case 6:
                        return .init(pid: pid, role: kAXMenuItemRole, title: "Copy", enabled: true, bounds: Rect(x: 120, y: 48, width: 240, height: 24))
                    case 7:
                        return .init(pid: pid, role: kAXMenuItemRole, title: "BadBounds", enabled: true, bounds: Rect(x: .nan, y: 72, width: 240, height: 24))
                    default:
                        return nil
                    }
                },
                hitTest: { point in
                    if point.y < 24 { return ids[2] }
                    if point.y < 48 { return ids[8] } // Child AXStaticText inside "Undo"!
                    if point.y < 72 { return hitCopyWithUnrelated ? ids[9] : ids[6] }
                    return ids[7]
                },
                parentOf: { hit in
                    if CFEqual(hit, ids[8]) { return ids[5] } // Parent is "Undo" AXMenuItem
                    if CFEqual(hit, ids[9]) { return ids[3] } // Wrong parent!
                    return nil
                }
            )
        }

        // 1. WindowServer-owned popup plane + >1 child on Edit + child hitTest on "Undo" all succeed; NaN bounds skipped.
        let rows = makeMenu(popupPlane: wsPopup).rows(maxDepth: 8)
        let names = rows.compactMap(\.node.name)
        #expect(names == ["Edit", "Undo", "Copy"])

        // 2. Unrelated hitTest element whose parent != item is rejected cleanly.
        let rowsWithWrongParent = makeMenu(popupPlane: wsPopup, hitCopyWithUnrelated: true).rows(maxDepth: 8)
        #expect(rowsWithWrongParent.compactMap(\.node.name) == ["Edit", "Undo"])

        // 3. Spoofed third-party popup plane (different PID, non-WindowServer) MUST be rejected!
        let spoofedPopup = CursorWindow(
            pid: 999, id: "102", bounds: wsPopup.bounds,
            layer: Int(CGWindowLevelForKey(.popUpMenuWindow)), ownerName: "EvilOverlay", ownerBundleId: "com.evil.overlay"
        )
        let spoofedRows = makeMenu(popupPlane: spoofedPopup).rows(maxDepth: 8)
        #expect(spoofedRows.compactMap(\.node.name) == ["Edit"])
    }

    // MARK: - Wave 1 Remediation Regressions (B1/D1/D2, B2/D3, M1, M2)

    private final class SlowMockSharedPointerDriver: SharedPointerDriver, @unchecked Sendable {
        private let lock = NSLock()
        private var hideCount = 0
        private var showCount = 0
        private var maxBalance = 0
        private var minBalance = 0

        func currentCursorLocation() -> CGPoint? { CGPoint(x: 320, y: 240) }
        func activeDisplayBounds() -> [CGRect] { [CGRect(x: 0, y: 0, width: 1440, height: 900)] }

        func hideHardwareCursorAndShowMirror(at point: CGPoint) {
            sched_yield()
            lock.withLock {
                hideCount += 1
                let bal = hideCount - showCount
                maxBalance = max(maxBalance, bal)
            }
        }

        func updateUserCursorMirror(to point: CGPoint) {}

        func restoreHardwareCursor(to point: CGPoint?, showHardwareCursor: Bool) {
            sched_yield()
            lock.withLock {
                if showHardwareCursor {
                    showCount += 1
                    let bal = hideCount - showCount
                    minBalance = min(minBalance, bal)
                }
            }
        }

        func shutdown() {}

        func stats() -> (hides: Int, shows: Int, maxBal: Int, minBal: Int) {
            lock.withLock { (hideCount, showCount, maxBalance, minBalance) }
        }
    }

    @MainActor
    private final class SpyUserCursorMirror: UserCursorMirrorManaging {
        final class Telemetry: @unchecked Sendable {
            let lock = NSLock()
            var shownPoints: [CGPoint] = []
            var movedPoints: [CGPoint] = []
            var hideCount: Int = 0
            var closeCount: Int = 0
            var closedOnMain: Bool = false
            var deinitOnMain: Bool = false
            var isVisible: Bool = false
            let deinitSignal = DispatchSemaphore(value: 0)
        }

        let telemetry: Telemetry

        init(telemetry: Telemetry) {
            self.telemetry = telemetry
        }

        func show(at point: CGPoint) {
            telemetry.lock.withLock {
                telemetry.shownPoints.append(point)
                telemetry.isVisible = true
            }
        }

        func move(to point: CGPoint) {
            telemetry.lock.withLock {
                telemetry.movedPoints.append(point)
            }
        }

        func hide() {
            telemetry.lock.withLock {
                telemetry.hideCount += 1
                telemetry.isVisible = false
            }
        }

        func close() {
            let onMain = Thread.isMainThread
            telemetry.lock.withLock {
                telemetry.closeCount += 1
                telemetry.closedOnMain = onMain
                telemetry.isVisible = false
            }
        }

        deinit {
            let onMain = Thread.isMainThread
            telemetry.lock.withLock {
                telemetry.deinitOnMain = onMain
            }
            telemetry.deinitSignal.signal()
        }
    }

    @Test("B1: Concurrent beginInjection + endInjection + releaseAll across threads never strands CGDisplayHideCursor balance")
    func b1ConcurrentBeginEndReleaseBalance() {
        let monitor = PhysicalInputMonitor()
        monitor.armForTesting(initialPointerLocation: CGPoint(x: 320, y: 240), displayBounds: [CGRect(x: 0, y: 0, width: 1440, height: 900)])
        let driver = SlowMockSharedPointerDriver()
        let coordinator = SharedPointerCoordinator(physicalMonitor: monitor, driver: driver)

        DispatchQueue.concurrentPerform(iterations: 80) { idx in
            let leaseId = (idx % 3 == 0) ? "lease_a" : "lease_b"
            if idx % 5 == 0 {
                coordinator.releaseAll(forLease: leaseId)
            } else if idx % 7 == 0 {
                coordinator.releaseAll(forLease: nil)
            } else {
                let token = coordinator.beginInjection(forLease: leaseId)
                sched_yield()
                coordinator.endInjection(token)
            }
        }
        coordinator.releaseAll(forLease: nil)

        let st = driver.stats()
        #expect(st.hides > 0)
        #expect(st.hides == st.shows, "Expected exact hide/show balance; got hides=\(st.hides) shows=\(st.shows)")
        #expect(st.minBal >= 0, "Show count must never exceed hide count (minBal=\(st.minBal))")
        #expect(st.maxBal <= 1, "Hardware cursor must never be hidden more than once concurrently (maxBal=\(st.maxBal))")
        #expect(coordinator.activeDepth == 0)
        #expect(monitor.pointerState.isHardwareCursorHidden == false)
    }

    @Test("D1 + D2: SystemSharedPointerDriver reads freshest live mirror point on show and guards delayed hide() with generation counter")
    @MainActor
    func d1d2SystemDriverLivePointAndGenerationGuard() {
        let telemetry = SpyUserCursorMirror.Telemetry()
        let countLock = NSLock()
        nonisolated(unsafe) var hides = 0
        nonisolated(unsafe) var shows = 0
        nonisolated(unsafe) var pendingMain: [@MainActor @Sendable () -> Void] = []

        let driver = SystemSharedPointerDriver(
            hideCursorFn: { countLock.withLock { hides += 1 } },
            showCursorFn: { countLock.withLock { shows += 1 } },
            warpCursorFn: { _ in },
            currentPointerFn: { CGPoint(x: 100, y: 100) },
            mirrorFactory: { SpyUserCursorMirror(telemetry: telemetry) },
            mainDispatcher: { work in
                countLock.withLock { pendingMain.append(work) }
            }
        )

        func drainMain() {
            while true {
                let batch = countLock.withLock { () -> [@MainActor @Sendable () -> Void] in
                    let items = pendingMain
                    pendingMain.removeAll()
                    return items
                }
                if batch.isEmpty { break }
                for item in batch {
                    item()
                }
            }
        }

        // D2: Update mirror point BEFORE queued show() executes on main -> show() must receive freshest point (160, 240)!
        driver.hideHardwareCursorAndShowMirror(at: CGPoint(x: 100, y: 100))
        driver.updateUserCursorMirror(to: CGPoint(x: 160, y: 240))
        drainMain()
        #expect(telemetry.lock.withLock { telemetry.shownPoints } == [CGPoint(x: 160, y: 240)])
        #expect(telemetry.lock.withLock { telemetry.isVisible } == true)

        // D1: Back-to-back restore + immediate next burst BEFORE main drains -> stale hide() MUST be skipped!
        driver.restoreHardwareCursor(to: CGPoint(x: 160, y: 240), showHardwareCursor: true)
        driver.hideHardwareCursorAndShowMirror(at: CGPoint(x: 165, y: 245))
        drainMain()
        #expect(telemetry.lock.withLock { telemetry.hideCount } == 0, "Stale hide from burst 1 must not hide burst 2's mirror")
        #expect(telemetry.lock.withLock { telemetry.isVisible } == true)
        #expect(telemetry.lock.withLock { telemetry.shownPoints.last } == CGPoint(x: 165, y: 245))

        // Restoring burst 2 cleanly hides the mirror and balances hide/show counts.
        driver.restoreHardwareCursor(to: CGPoint(x: 165, y: 245), showHardwareCursor: true)
        drainMain()
        #expect(telemetry.lock.withLock { telemetry.hideCount } == 1)
        #expect(telemetry.lock.withLock { telemetry.isVisible } == false)
        #expect(countLock.withLock { (hides, shows) } == (2, 2))

        driver.shutdown()
        drainMain()
        #expect(telemetry.lock.withLock { telemetry.closeCount } == 1)
    }

    private static func waitSemaphoreOffMain(_ sem: DispatchSemaphore, timeoutSeconds: Double) async -> Bool {
        await withCheckedContinuation { cont in
            DispatchQueue.global(qos: .userInitiated).async {
                cont.resume(returning: sem.wait(timeout: .now() + timeoutSeconds) == .success)
            }
        }
    }

    private static func runOffMain(_ body: @escaping @Sendable () -> Void) async -> Bool {
        await withCheckedContinuation { cont in
            DispatchQueue.global(qos: .userInitiated).async {
                let offMain = !Thread.isMainThread
                body()
                cont.resume(returning: offMain)
            }
        }
    }

    @Test("B2 + D3: Off-main driver deinit and explicit coordinator.shutdown() close and deallocate mirror strictly on main thread and restore hide balance")
    func b2d3OffMainTeardownAndShutdownOnMainThread() async throws {
        // Case 1: Off-main `deinit` while hardware cursor is still hidden.
        do {
            let telemetry = SpyUserCursorMirror.Telemetry()
            let countLock = NSLock()
            nonisolated(unsafe) var hides = 0
            nonisolated(unsafe) var shows = 0

            let createdMain = DispatchSemaphore(value: 0)
            var driverRef: SystemSharedPointerDriver? = SystemSharedPointerDriver(
                hideCursorFn: { countLock.withLock { hides += 1 } },
                showCursorFn: { countLock.withLock { shows += 1 } },
                warpCursorFn: { _ in },
                currentPointerFn: { CGPoint(x: 120, y: 120) },
                mirrorFactory: {
                    let spy = SpyUserCursorMirror(telemetry: telemetry)
                    createdMain.signal()
                    return spy
                }
            )
            driverRef?.hideHardwareCursorAndShowMirror(at: CGPoint(x: 120, y: 120))
            // Wait for main queue to allocate and show the mirror controller.
            let createdWait = await Self.waitSemaphoreOffMain(createdMain, timeoutSeconds: 2.0)
            #expect(createdWait == true)

            // Drop the last reference to `driverRef` on a guaranteed background thread!
            let bgBox = UncheckedSendableBox(driverRef)
            driverRef = nil
            let droppedOffMain = await Self.runOffMain {
                bgBox.clear()
            }
            #expect(droppedOffMain == true)

            let deinitDone = await Self.waitSemaphoreOffMain(telemetry.deinitSignal, timeoutSeconds: 2.0)
            #expect(deinitDone == true, "Mirror controller must be closed and deallocated on main thread after off-main driver deinit")
            #expect(countLock.withLock { (hides, shows) } == (1, 1))
            #expect(telemetry.lock.withLock { (telemetry.closeCount, telemetry.closedOnMain, telemetry.deinitOnMain) } == (1, true, true))
        }

        // Case 2: Explicit `SharedPointerCoordinator.shutdown()` invoked from a background thread (mirrors AppDelegate teardown).
        do {
            let telemetry = SpyUserCursorMirror.Telemetry()
            let countLock = NSLock()
            nonisolated(unsafe) var hides = 0
            nonisolated(unsafe) var shows = 0
            let createdMain = DispatchSemaphore(value: 0)

            let driver = SystemSharedPointerDriver(
                hideCursorFn: { countLock.withLock { hides += 1 } },
                showCursorFn: { countLock.withLock { shows += 1 } },
                warpCursorFn: { _ in },
                currentPointerFn: { CGPoint(x: 200, y: 200) },
                mirrorFactory: {
                    let spy = SpyUserCursorMirror(telemetry: telemetry)
                    createdMain.signal()
                    return spy
                }
            )
            let monitor = PhysicalInputMonitor()
            monitor.armForTesting(initialPointerLocation: CGPoint(x: 200, y: 200), displayBounds: [CGRect(x: 0, y: 0, width: 1440, height: 900)])
            let coordinator = SharedPointerCoordinator(physicalMonitor: monitor, driver: driver)
            _ = coordinator.beginInjection(forLease: "lease_shutdown")

            let createdWait = await Self.waitSemaphoreOffMain(createdMain, timeoutSeconds: 2.0)
            #expect(createdWait == true)

            let shutdownOffMain = await Self.runOffMain {
                coordinator.shutdown()
            }
            #expect(shutdownOffMain == true)

            let deinitDone = await Self.waitSemaphoreOffMain(telemetry.deinitSignal, timeoutSeconds: 2.0)
            #expect(deinitDone == true)
            #expect(coordinator.activeDepth == 0)
            #expect(countLock.withLock { (hides, shows) } == (1, 1))
            #expect(telemetry.lock.withLock { (telemetry.closeCount, telemetry.closedOnMain, telemetry.deinitOnMain) } == (1, true, true))
        }
    }

    private final class UncheckedSendableBox<T>: @unchecked Sendable {
        private let lock = NSLock()
        private var value: T?
        init(_ value: T?) { self.value = value }
        func clear() { lock.withLock { value = nil } }
    }

    @Test("M1: Stale post-endInjection .mouseMoved carrying agent-warped coordinates stays in delta-only mode and never snaps user pointer")
    func m1StalePostRestoreMouseMovedStaysDeltaOnly() {
        let displays = [CGRect(x: 0, y: 0, width: 1440, height: 900)]
        let state = SharedPointerState()
        _ = state.recordPhysicalMouseMoved(
            location: CGPoint(x: 180, y: 220),
            deltaX: 0,
            deltaY: 0,
            displayBounds: displays,
            eventTimestampNs: 90_000_000_000,
            nowUptime: 90.0
        )

        let burst = state.beginInjection(leaseId: "lease_m1", currentCursorLocation: { nil }, displayBounds: displays)
        let end = state.endInjection(tokenId: burst.tokenId)
        #expect(end.restorePosition == CGPoint(x: 180, y: 220))
        state.markRestoreCompleted(nowUptime: 100.0, nowEventTimestampNs: 100_000_000_000)

        // 1. Pre-restore event timestamp arriving late on CFRunLoopGetMain (even after grace window) MUST use delta-only!
        let stalePreRestore = state.recordPhysicalMouseMoved(
            location: CGPoint(x: 1100, y: 750), // Agent-warped OS coordinate!
            deltaX: 8,
            deltaY: -5,
            displayBounds: displays,
            eventTimestampNs: 99_999_000_000,
            nowUptime: 101.0
        )
        #expect(stalePreRestore == SharedPointerState.PhysicalMoveResult(location: CGPoint(x: 188, y: 215), mirrorShouldUpdate: false))
        #expect(state.userPointerLocation == CGPoint(x: 188, y: 215))

        // 2. Event inside the 50 ms post-warp grace window MUST ALSO use delta-only!
        let inGrace = state.recordPhysicalMouseMoved(
            location: CGPoint(x: 1105, y: 748), // Still carrying warped coordinate!
            deltaX: 4,
            deltaY: 3,
            displayBounds: displays,
            eventTimestampNs: 100_010_000_000,
            nowUptime: 100.02
        )
        #expect(inGrace == SharedPointerState.PhysicalMoveResult(location: CGPoint(x: 192, y: 218), mirrorShouldUpdate: false))
        #expect(state.userPointerLocation == CGPoint(x: 192, y: 218))

        // 3. Once past the grace window with a post-restore timestamp, absolute tracking resumes cleanly.
        let postGrace = state.recordPhysicalMouseMoved(
            location: CGPoint(x: 210, y: 240),
            deltaX: 18,
            deltaY: 22,
            displayBounds: displays,
            eventTimestampNs: 100_100_000_000,
            nowUptime: 100.10
        )
        #expect(postGrace == SharedPointerState.PhysicalMoveResult(location: CGPoint(x: 210, y: 240), mirrorShouldUpdate: false))
        #expect(state.userPointerLocation == CGPoint(x: 210, y: 240))
    }

    @Test("M2: storeHeldButtonToken ignores already-ended token and performMouseDown interrupt balances hide/show via direct endInjection")
    func m2HeldButtonTokenRaceAndDirectReleaseBalance() throws {
        let displays = [CGRect(x: 0, y: 0, width: 1440, height: 900)]
        let monitor = PhysicalInputMonitor()
        monitor.armForTesting(initialPointerLocation: CGPoint(x: 150, y: 150), displayBounds: displays)
        let driver = MockSharedPointerDriver(initialPointer: CGPoint(x: 150, y: 150), displays: displays)
        let coordinator = SharedPointerCoordinator(physicalMonitor: monitor, driver: driver)

        // 1. Direct state-machine test: token ends concurrently BEFORE storeHeldButtonToken runs.
        let t1 = coordinator.beginInjection(forLease: "lease_m2")
        #expect(coordinator.activeDepth == 1)
        coordinator.endInjection(t1)
        #expect(coordinator.activeDepth == 0)
        // Storing the dead token must be a strict no-op (never re-inserts dead UUID or imbalances hide/show).
        coordinator.storeHeldButtonToken(t1, forLease: "lease_m2", button: .left)
        coordinator.releaseHeldButtonToken(forLease: "lease_m2", button: .left)
        #expect(coordinator.activeDepth == 0)
        var snap = driver.snapshot()
        #expect(snap.hides == 1 && snap.shows == 1)

        // 2. End-to-end InputEngine.performMouseDown race: background thread calls `interruptByUser`
        //    the instant `post(down)` emits `.leftMouseDown` (contending right at the window between
        //    `postGlobalInput` releasing `LeaseManager.lock` and `storeHeldButtonToken`) — `onRelease`
        //    calls `coordinator.endInjection(injectionToken)` directly so hide/show ALWAYS balances!
        let policy = PolicyEngine()
        let target = Target(appId: "com.example.Canvas")
        let focusEpoch = FocusEpochTracker()
        for iter in 0..<25 {
            let leaseMgr = LeaseManager()
            let lease = try leaseMgr.acquire(
                sessionId: "s_m2_\(iter)", turnId: nil, workerId: nil,
                mode: .input, target: target, ttlSeconds: 30, cursorScope: .desktop
            )
            let interruptDone = DispatchSemaphore(value: 0)
            let input = InputEngine(
                policy: policy,
                leaseManager: leaseMgr,
                axEngine: AccessibilityEngine(policy: policy, diffEngine: AXDiffEngine(), focusEpoch: focusEpoch),
                captureEngine: ScreenCaptureEngine(policy: policy, focusEpoch: focusEpoch, secureInputProvider: { false }),
                physicalMonitor: monitor,
                sharedPointer: coordinator,
                focusEpoch: focusEpoch,
                destinationDiagnoser: { _, _ in .valid(anchor: nil, windowBounds: Rect(x: 0, y: 0, width: 1440, height: 900)) },
                eventPoster: { ev in
                    if ev.type == .leftMouseDown {
                        // Spawn off-lock interrupt racing directly with the post(down) -> storeHeldButtonToken window.
                        DispatchQueue.global(qos: .userInteractive).async {
                            _ = leaseMgr.interruptByUser(reason: "physical_click")
                            interruptDone.signal()
                        }
                    }
                }
            )
            let dest = InputEngine.InputDestination(lease: lease, target: target, allowDisplayWideDispatch: true)
            try input.performMouseDown(input: dest, at: CGPoint(x: 400, y: 400), button: .left, modifiers: [])
            #expect(interruptDone.wait(timeout: .now() + 2.0) == .success)
            snap = driver.snapshot()
            #expect(coordinator.activeDepth == 0)
            #expect(snap.hides == snap.shows, "Iteration \(iter): hide/show must balance (hides=\(snap.hides), shows=\(snap.shows))")
        }
        snap = driver.snapshot()
        #expect(snap.hides == 26 && snap.shows == 26)
    }
}
