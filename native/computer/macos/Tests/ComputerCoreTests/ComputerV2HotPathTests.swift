import ApplicationServices
import Carbon
import CoreGraphics
import Foundation
import os
import Testing
@testable import ComputerCore
@testable import LocalOperatorComputer

/// Regression coverage for the Computer v2 native AX hot path, lease stop scoping and
/// policy trim. Pure-unit checks for the deterministic parts; real-path cancellation is
/// exercised end-to-end through `ComputerHTTPServer`.
@Suite("Computer v2 native hot path, leases and policy")
struct ComputerV2HotPathTests {
    // MARK: - P1: AX observation hot path

    @Test("Observation publishes action names only for interactive roles so the healthy path is one IPC per node")
    func lazyActionNamesOnlyForInteractiveRoles() {
        for role in [
            kAXButtonRole, kAXCheckBoxRole, kAXRadioButtonRole, kAXRadioGroupRole, kAXTabGroupRole,
            "AXLink", kAXMenuItemRole, kAXMenuBarItemRole, kAXMenuButtonRole, kAXPopUpButtonRole,
            kAXDisclosureTriangleRole, kAXTextFieldRole, kAXTextAreaRole, "AXSearchField",
            kAXComboBoxRole, kAXSliderRole, kAXIncrementorRole, kAXRowRole, "AXSwitch",
        ] {
            #expect(AccessibilityEngine.interactiveActionRoles.contains(role), "expected lazy action names for \(role)")
        }
        // Non-interactive roles never pay the AXUIElementCopyActionNames IPC.
        for role in [
            kAXStaticTextRole, kAXImageRole, kAXGroupRole, kAXWindowRole, kAXScrollAreaRole,
            kAXSplitGroupRole, "AXWebArea", "AXHeading", "AXUnknown",
        ] {
            #expect(!AccessibilityEngine.interactiveActionRoles.contains(role), "unexpected action-name IPC for \(role)")
        }
    }

    @Test("Batched AX read splits optional attributes from the core batch and degrades without failing the node")
    func batchedReadSplitsOptionalAttributes() {
        #expect(AccessibilityEngine.coreBatchedAttributes.count == 10)
        #expect(AccessibilityEngine.optionalBatchedAttributes == [kAXIdentifierAttribute, kAXPlaceholderValueAttribute])
        #expect(!AccessibilityEngine.coreBatchedAttributes.contains(kAXIdentifierAttribute))
        #expect(!AccessibilityEngine.coreBatchedAttributes.contains(kAXPlaceholderValueAttribute))
        #expect(Set(AccessibilityEngine.batchedAttributes) == Set(AccessibilityEngine.coreBatchedAttributes + AccessibilityEngine.optionalBatchedAttributes))

        var point = CGPoint(x: 10, y: 20)
        var size = CGSize(width: 300, height: 120)
        let posValue = AXValueCreate(.cgPoint, &point)!
        let sizeValue = AXValueCreate(.cgSize, &size)!
        var childError: AXError = .attributeUnsupported
        let childrenValue = AXValueCreate(.axError, &childError)!
        func batch(identifier: Any, placeholder: Any) -> [Any] {
            [
                "AXButton", "AXCloseButton", "Save", "Save document", "1",
                NSNumber(value: true), NSNumber(value: false),
                posValue, sizeValue, childrenValue, identifier, placeholder,
            ]
        }

        let full = AccessibilityEngine.parseNodeAttributes(
            batch(identifier: "save-button", placeholder: "Save as"),
            optionalStartIndex: 10
        )
        #expect(full.role == "AXButton")
        #expect(full.subrole == "AXCloseButton")
        #expect(full.title == "Save")
        #expect(full.description == "Save document")
        #expect(full.identifier == "save-button")
        #expect(full.placeholder == "Save as")
        #expect(full.enabled == true && full.focused == false)
        #expect(full.bounds?.width == 300 && full.bounds?.height == 120)
        #expect(full.childrenResolved == true)

        // Core-only retry after the optional attributes were rejected: everything except
        // identifier/placeholder is still parsed, and children error markers stay resolved.
        let coreOnly = AccessibilityEngine.parseNodeAttributes(
            batch(identifier: NSNull(), placeholder: NSNull()),
            optionalStartIndex: nil
        )
        #expect(coreOnly.role == "AXButton" && coreOnly.title == "Save")
        #expect(coreOnly.identifier == nil && coreOnly.placeholder == nil)
        #expect(coreOnly.bounds?.width == 300)
        #expect(coreOnly.childrenResolved == true)
    }

    @Test("Full observation budget carries a wall-clock deadline and cooperative cancellation stops traversal")
    func deadlineAndCancellationFlag() {
        let start: TimeInterval = 1_000.0
        let budget = AccessibilityEngine.TraversalBudget.fullObservation(nowUptime: start, maxNodes: 250)
        #expect(budget.maxNodes == 250)
        #expect(budget.deadlineUptime == start + AccessibilityEngine.fullObservationDeadlineSeconds)
        #expect(!budget.perNodeMessagingTimeout, "full observations must not spend an IPC per node setting timeouts")
        #expect(!budget.isExhausted(nodeCount: 10, nowUptime: start + 2.49))
        #expect(budget.isExhausted(nodeCount: 10, nowUptime: start + 2.5))

        let flag = AccessibilityEngine.CancellationFlag()
        #expect(!flag.isCancelled)
        flag.cancel()
        #expect(flag.isCancelled)
        #expect(AccessibilityEngine.settleDeadlineSeconds <= 1.2)
    }

    @Test("Sheet window ids resolve through exact CGWindowID match or unique bounds fallback")
    func sheetWindowResolution() {
        let main = CGRect(x: 100, y: 100, width: 600, height: 400)
        let sheet = CGRect(x: 220, y: 260, width: 360, height: 160)
        // TextEdit save sheet reported as window_id=308 alongside the document window 300.
        #expect(AccessibilityEngine.matchWindowCandidateIndex(
            windowId: "308", candidateWindowIds: ["300", "308"], candidateBounds: [main, sheet], targetBounds: sheet
        ) == 1)
        // A sheet whose AX element carries no CGWindowID still resolves by unique bounds.
        #expect(AccessibilityEngine.matchWindowCandidateIndex(
            windowId: "308", candidateWindowIds: ["300", nil], candidateBounds: [main, sheet], targetBounds: sheet
        ) == 1)
        // Sub-point drift within tolerance resolves uniquely.
        let drifted = CGRect(x: 220.4, y: 260.2, width: 360, height: 160)
        #expect(AccessibilityEngine.matchWindowCandidateIndex(
            windowId: "308", candidateWindowIds: [nil, nil], candidateBounds: [main, sheet], targetBounds: drifted
        ) == 1)
        // Ambiguous identical bounds never select a window.
        #expect(AccessibilityEngine.matchWindowCandidateIndex(
            windowId: "308", candidateWindowIds: [nil, nil], candidateBounds: [sheet, sheet], targetBounds: sheet
        ) == nil)
        // Exact CGWindowID match wins regardless of bounds.
        #expect(AccessibilityEngine.matchWindowCandidateIndex(
            windowId: "300", candidateWindowIds: ["300", "308"], candidateBounds: [main, sheet], targetBounds: sheet
        ) == 0)
    }

    @Test("ObserveParams accepts the additive max_nodes cap while older payloads keep decoding")
    func observeMaxNodesParamIsAdditive() throws {
        let decoder = JSONDecoder()
        let withCap = try decoder.decode(
            ObserveParams.self,
            from: Data(#"{"mode":"ax","target":{"app_id":"com.apple.finder","window_id":"55"},"max_nodes":300}"#.utf8)
        )
        #expect(withCap.maxNodes == 300)
        #expect(withCap.maxDepth == nil)
        let legacy = try decoder.decode(
            ObserveParams.self,
            from: Data(#"{"mode":"ax","target":{"app_id":"com.apple.finder"},"max_depth":4}"#.utf8)
        )
        #expect(legacy.maxNodes == nil)
        #expect(legacy.maxDepth == 4)
    }

    @Test("A client abort cancels the in-flight /observe handler task")
    func abortedClientCancelsInflightObserve() async throws {
        final class SlowObserveHandler: ComputerHostHandler, @unchecked Sendable {
            let started = OSAllocatedUnfairLock(initialState: false)
            let cancelled = OSAllocatedUnfairLock(initialState: false)
            func isReady() async -> Bool { true }
            func handleStatus(context: AuthenticatedRequestContext, params: StatusParams) async throws -> StatusResult {
                throw ComputerAPIError(httpStatus: 501, code: "unsupported", message: "unused")
            }
            func handleApps(context: AuthenticatedRequestContext, params: AppsParams) async throws -> AppsResult {
                throw ComputerAPIError(httpStatus: 501, code: "unsupported", message: "unused")
            }
            func handleObserve(context: AuthenticatedRequestContext, params: ObserveParams) async throws -> ObservationResult {
                started.withLock { $0 = true }
                try await withTaskCancellationHandler {
                    try await Task.sleep(nanoseconds: 10_000_000_000)
                } onCancel: {
                    cancelled.withLock { $0 = true }
                }
                throw ComputerAPIError(httpStatus: 500, code: "not_cancelled", message: "handler ran to completion")
            }
            func handleAct(context: AuthenticatedRequestContext, params: ActParams) async throws -> ActionReceipt {
                throw ComputerAPIError(httpStatus: 501, code: "unsupported", message: "unused")
            }
            func handleBatch(context: AuthenticatedRequestContext, params: BatchParams) async throws -> BatchResult {
                throw ComputerAPIError(httpStatus: 501, code: "unsupported", message: "unused")
            }
            func handleLease(context: AuthenticatedRequestContext, params: LeaseParams) async throws -> LeaseResult {
                throw ComputerAPIError(httpStatus: 501, code: "unsupported", message: "unused")
            }
            func handlePermissionsGuide(context: AuthenticatedRequestContext, params: PermissionsGuideParams) async throws -> PermissionsGuideResult {
                throw ComputerAPIError(httpStatus: 501, code: "unsupported", message: "unused")
            }
            func handleHUDShow(context: AuthenticatedRequestContext, params: HUDShowParams) async throws -> HUDVisibilityResult {
                throw ComputerAPIError(httpStatus: 501, code: "unsupported", message: "unused")
            }
            func handleHUDHide(context: AuthenticatedRequestContext, params: HUDHideParams) async throws -> HUDVisibilityResult {
                throw ComputerAPIError(httpStatus: 501, code: "unsupported", message: "unused")
            }
            func handleHUDDisplay(context: AuthenticatedRequestContext, params: HUDDisplayParams) async throws -> HUDDisplayResult {
                throw ComputerAPIError(httpStatus: 501, code: "unsupported", message: "unused")
            }
            func handleVoiceToggle(context: AuthenticatedRequestContext, params: VoiceToggleParams) async throws -> VoiceToggleResult {
                throw ComputerAPIError(httpStatus: 501, code: "unsupported", message: "unused")
            }
            func handleShortcutConfigure(context: AuthenticatedRequestContext, params: ShortcutConfigureParams) async throws -> ShortcutConfigureResult {
                throw ComputerAPIError(httpStatus: 501, code: "unsupported", message: "unused")
            }
            func handleShortcutTest(context: AuthenticatedRequestContext, params: ShortcutTestParams) async throws -> ShortcutTestResult {
                throw ComputerAPIError(httpStatus: 501, code: "unsupported", message: "unused")
            }
            func handleDirectEvents(context: AuthenticatedRequestContext, params: DirectEventsParams) async throws -> DirectEventsResult {
                throw ComputerAPIError(httpStatus: 501, code: "unsupported", message: "unused")
            }
            func handleDirectAck(context: AuthenticatedRequestContext, params: DirectAckParams) async throws -> DirectAckResult {
                throw ComputerAPIError(httpStatus: 501, code: "unsupported", message: "unused")
            }
            func handleRestart(context: AuthenticatedRequestContext, params: RestartParams) async throws -> RestartResult {
                throw ComputerAPIError(httpStatus: 501, code: "unsupported", message: "unused")
            }
        }

        let handler = SlowObserveHandler()
        let server = ComputerHTTPServer(
            instanceId: "inst-cancel",
            sessionKey: "k-cancel",
            controlKey: "c-cancel",
            handler: handler
        )
        let port = try await server.start()
        defer { server.stop() }

        var request = URLRequest(url: URL(string: "http://127.0.0.1:\(port)/observe")!)
        request.httpMethod = "POST"
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        request.setValue("k-cancel", forHTTPHeaderField: ComputerProtocol.keyHeader)
        request.setValue("inst-cancel", forHTTPHeaderField: ComputerProtocol.instanceHeader)
        request.httpBody = Data("""
        {"proto":1,"request_id":"req-cancel-1","invocation_source":"agent_tool","session_id":"sess-cancel","turn_id":null,"worker_id":null,"lease_id":null,"params":{"mode":"ax","target":{"app_id":"com.apple.finder","window_id":"55"}}}
        """.utf8)

        let urlSession = URLSession(configuration: .ephemeral)
        defer { urlSession.invalidateAndCancel() }
        let requestTask = Task { try await urlSession.data(for: request) }

        let startedDeadline = Date().addingTimeInterval(5)
        while !handler.started.withLock({ $0 }) && Date() < startedDeadline {
            try await Task.sleep(nanoseconds: 10_000_000)
        }
        #expect(handler.started.withLock { $0 }, "handler never started")

        // Abort the client: closing the connection must cancel the in-flight handler task.
        requestTask.cancel()
        let cancelDeadline = Date().addingTimeInterval(5)
        while !handler.cancelled.withLock({ $0 }) && Date() < cancelDeadline {
            try await Task.sleep(nanoseconds: 10_000_000)
        }
        #expect(handler.cancelled.withLock { $0 }, "aborted client must cancel the in-flight observe task")
        _ = try? await requestTask.value
    }

    // MARK: - P2: leases and stop scoping

    @Test("A bare default stop yields foreground leases only and never revokes or poisons another session's background lease")
    func scopedInterruptLeavesPeerBackgroundLeasesIntact() throws {
        let manager = LeaseManager()
        defer { manager.interruptByUser(scope: .global) }
        let peerSession = "session-peer"
        let peerBackground = try manager.acquire(
            sessionId: peerSession, turnId: nil, workerId: "w-peer", mode: .background,
            target: Target(appId: "org.example.Peer", windowId: "77"), ttlSeconds: 30, backgroundPID: 707
        )
        let otherBackground = try manager.acquire(
            sessionId: "session-other", turnId: nil, workerId: "w-other", mode: .background,
            target: Target(appId: "org.example.Other", windowId: "88"), ttlSeconds: 30, backgroundPID: 808
        )

        // Bare default stop with no foreground owner: nothing is revoked, and neither
        // session's background lease id is poisoned.
        #expect(manager.interruptByUser(reason: "hud_stop") == nil)
        #expect(try manager.validate(leaseId: peerBackground.leaseId, sessionId: peerSession) == peerBackground)
        #expect(try manager.validate(leaseId: otherBackground.leaseId, sessionId: "session-other") == otherBackground)
        #expect(manager.interruptionReason(for: peerBackground.leaseId) == nil)
        #expect(manager.interruptionReason(for: otherBackground.leaseId) == nil)

        // Caller-scoped stop revokes only that session's lease; the peer keeps working and is not poisoned.
        let scoped = manager.interruptByUser(reason: "stop", sessionId: peerSession)
        #expect(scoped?.leaseId == peerBackground.leaseId)
        #expect(manager.interruptionReason(for: peerBackground.leaseId) != nil)
        #expect(try manager.validate(leaseId: otherBackground.leaseId, sessionId: "session-other") == otherBackground)
        #expect(manager.interruptionReason(for: otherBackground.leaseId) == nil)
        let renewed = try manager.renew(leaseId: otherBackground.leaseId, sessionId: "session-other", ttlSeconds: 30)
        #expect(renewed.leaseId == otherBackground.leaseId)

        // A non-matching lease id revokes nothing.
        #expect(manager.interruptByUser(reason: "stop", matchingLeaseId: "does-not-exist") == nil)
        #expect(try manager.validate(leaseId: otherBackground.leaseId, sessionId: "session-other").leaseId == otherBackground.leaseId)

        // Explicit global stop (command-period emergency hotkey / shutdown) still revokes everything.
        let globalStop = manager.interruptByUser(reason: "emergency_stop", scope: .global)
        #expect(globalStop?.leaseId == otherBackground.leaseId)
        #expect(manager.currentLease() == nil)
        #expect(throws: LeaseError.userInterrupted(reason: "emergency_stop")) {
            try manager.validate(leaseId: otherBackground.leaseId, sessionId: "session-other")
        }

        // A bare default stop still yields foreground desktop ownership (input/stream).
        let foreground = try manager.acquire(
            sessionId: "session-ui", turnId: nil, workerId: nil, mode: .input,
            target: Target(appId: "com.apple.TextEdit"), ttlSeconds: 30
        )
        let yielded = manager.interruptByUser(reason: "hud_stop")
        #expect(yielded?.leaseId == foreground.leaseId)
        #expect(throws: LeaseError.userInterrupted(reason: "hud_stop")) {
            try manager.validate(leaseId: foreground.leaseId, sessionId: "session-ui")
        }
    }

    @Test("One session/worker may hold background leases on distinct targets while the same app still conflicts")
    func sameSessionMultipleBackgroundLeases() throws {
        let manager = LeaseManager()
        defer { manager.interruptByUser(scope: .global) }
        let first = try manager.acquire(
            sessionId: "s1", turnId: "t1", workerId: "w1", mode: .background,
            target: Target(appId: "org.example.A", windowId: "11"), ttlSeconds: 30, backgroundPID: 101
        )
        let second = try manager.acquire(
            sessionId: "s1", turnId: "t1", workerId: "w1", mode: .background,
            target: Target(appId: "org.example.B", windowId: "22"), ttlSeconds: 30, backgroundPID: 202
        )
        #expect(first.leaseId != second.leaseId)
        #expect(try manager.validate(leaseId: first.leaseId, sessionId: "s1").leaseId == first.leaseId)
        #expect(try manager.validate(leaseId: second.leaseId, sessionId: "s1").leaseId == second.leaseId)
        // The same application (even another window) still conflicts.
        do {
            _ = try manager.acquire(
                sessionId: "s1", turnId: "t1", workerId: "w1", mode: .background,
                target: Target(appId: "ORG.EXAMPLE.a", windowId: "33"), ttlSeconds: 30, backgroundPID: 303
            )
            Issue.record("Expected desktopBusy for a second lease on the same application")
        } catch let LeaseError.desktopBusy(holder, _) {
            #expect(holder.leaseId == first.leaseId)
        }
        // Releasing one keeps the other usable.
        _ = try manager.release(leaseId: first.leaseId, sessionId: "s1")
        #expect(try manager.validate(leaseId: second.leaseId, sessionId: "s1") == second)
    }

    @Test("Emergency-stop (cmd-.) registration failure is best-effort and never blocks lease registration")
    func emergencyStopRegistrationIsBestEffort() throws {
        let failing = HotkeyManager(registrar: { _, _, _ in (OSStatus(eventHotKeyExistsErr), nil) }, unregistrar: { _ in })
        let outcome = failing.armEmergencyStopBestEffort()
        #expect(outcome.status == .taken)
        #expect(!outcome.message.isEmpty)
        #expect(failing.emergencyStopAvailability().available == false)

        // The acquire-time arm closure completes without throwing: the lease registers.
        let manager = LeaseManager()
        defer { manager.interruptByUser(scope: .global) }
        let clients = LeaseClients(headless: true)
        let lease = try manager.acquire(
            sessionId: "s-stop", turnId: nil, workerId: nil, mode: .background,
            target: Target(appId: "org.example.A", windowId: "11"), ttlSeconds: 30, backgroundPID: 101
        )
        try clients.register(lease, origin: .agentTool, manager: manager) {
            failing.armEmergencyStopBestEffort()
        }
        #expect(clients.client(for: lease.leaseId) != nil)

        let succeeding = HotkeyManager(
            registrar: { _, _, _ in (noErr, OpaquePointer(bitPattern: 0xC0DE)) },
            unregistrar: { _ in }
        )
        let ok = succeeding.armEmergencyStopBestEffort()
        #expect(ok.status == .registered)
        #expect(succeeding.emergencyStopAvailability().available == true)
    }

    // MARK: - P3: policy trim

    @Test("Policy trims: ordinary panes, identifier-gated sensitive panes, scoped Secure Input, no closed app lists")
    func policyTrimContract() {
        let policy = PolicyEngine()

        // Locale-independent System Settings pane detection, fail-closed: a sensitive pane,
        // an unknown pane or no identifier at all denies; a positively identified ordinary
        // sidebar slug (macOS 27.3) allows observation and input regardless of titles.
        #expect(policy.isSensitiveSystemSettingsPane(
            bundleId: "com.apple.SystemSettings",
            paneIdentifier: "com.apple.settings.privacyAndSecurity"
        ))
        #expect(policy.isSensitiveSystemSettingsPane(bundleId: "com.apple.SystemSettings", paneIdentifier: nil))
        #expect(policy.isSensitiveSystemSettingsPane(bundleId: "com.apple.SystemSettings", paneIdentifier: ""))
        #expect(policy.evaluateObservation(bundleId: "com.apple.SystemSettings", windowTitle: nil) != .allow)
        #expect(policy.evaluateInput(bundleId: "com.apple.SystemSettings", windowTitle: "Touch ID & Password") != .allow)
        if case .deny = policy.evaluateObservation(
            bundleId: "com.apple.SystemSettings",
            paneIdentifier: "com.apple.settings.PrivacySecurity.extension"
        ) {} else {
            Issue.record("Expected sensitive pane identifier to deny observation")
        }
        // Positively identified ordinary pane works; unknown pane fails closed.
        #expect(policy.evaluateObservation(
            bundleId: "com.apple.SystemSettings",
            paneIdentifier: "com.apple.settings.appearance"
        ) == .allow)
        if case .deny = policy.evaluateObservation(
            bundleId: "com.apple.SystemSettings",
            paneIdentifier: "Main"
        ) {} else {
            Issue.record("Expected unverified System Settings pane to deny observation")
        }

        // Secure Input blocks typing/AX input into secure fields, never observation or screenshots.
        #expect(policy.evaluateInput(
            bundleId: "com.apple.TextEdit",
            focusedRole: "AXTextField",
            focusedSubrole: "AXSecureTextField",
            secureInputActive: false
        ) != .allow)
        #expect(policy.evaluateInput(bundleId: "com.apple.TextEdit", secureInputActive: true) != .allow)
        #expect(policy.evaluateObservation(bundleId: "com.apple.TextEdit", secureInputActive: true) == .allow)
        #expect(policy.evaluateVisualObservation(bundleId: "com.apple.TextEdit", secureInputActive: true) == .allow)
        #expect(policy.evaluateAppAccess(bundleId: "com.apple.TextEdit", secureInputActive: true) == .allow)
        #expect(policy.evaluateDisplayVisualObservation(secureInputActive: true) == .allow)

        // No closed credential-app list: vaults are ordinary apps governed by blocked_apps.
        #expect(policy.evaluateAppAccess(bundleId: "com.1password.1password") == .allow)
        #expect(policy.evaluateObservation(bundleId: "com.bitwarden.desktop") == .allow)
        let blockedVault = PolicyEngine(userConfig: UserPolicyConfig(blockedApps: ["com.1password.1password"]))
        #expect(blockedVault.evaluateAppAccess(bundleId: "com.1password.1password") != .allow)

        // Kept: hard deny of OS consent/security agents, user blocklist, secure-field redaction.
        #expect(policy.isHardDenied(bundleId: "com.apple.SecurityAgent"))
        #expect(policy.isHardDenied(bundleId: "com.apple.UserNotificationCenter"))
        #expect(policy.isHardDenied(bundleId: ComputerProtocol.bundleID))
        #expect(policy.isBlocked(bundleId: "com.1password.1password") == false)
        let node = policy.sanitizeAXNode(
            identityKey: "pw",
            parentIdentityKey: nil,
            index: 0,
            role: "AXTextField",
            subrole: "AXSecureTextField",
            name: "Password",
            value: "hunter2",
            enabled: true,
            focused: true,
            bounds: nil,
            actions: ["AXPress"]
        )
        #expect(node.redacted && node.value == nil && node.actions.isEmpty)
    }

    // MARK: - Remediation round 1: System Settings real identifiers, direct_actions, watcher lifecycle

    @Test("Real macOS 27.3 System Settings sidebar slugs gate fail-closed while ordinary panes stay usable")
    func systemSettingsRealSidebarSlugPolicy() {
        let policy = PolicyEngine()
        for bundleId in ["com.apple.systempreferences", "com.apple.SystemSettings"] {
            // Observed on macOS 27.3: the selected sidebar row's AXButton carries
            // com.apple.settings.<pane>; the window root only carries the generic "Main".
            let sensitive = ["com.apple.settings.privacyAndSecurity", "com.apple.settings.accessibility",
                             "com.apple.settings.lockScreen", "com.apple.settings.passcodeAndBiometrics",
                             "com.apple.settings.usersAndGroups"]
            for slug in sensitive {
                #expect(policy.isSensitiveSystemSettingsPane(bundleId: bundleId, paneIdentifier: slug))
                #expect(policy.evaluateObservation(bundleId: bundleId, paneIdentifier: slug) != .allow)
                #expect(policy.evaluateInput(bundleId: bundleId, paneIdentifier: slug) != .allow)
            }
            let ordinary = ["com.apple.settings.appearance", "com.apple.settings.displayAndBrightness",
                            "com.apple.settings.general", "com.apple.settings.wifi"]
            for slug in ordinary {
                #expect(!policy.isSensitiveSystemSettingsPane(bundleId: bundleId, paneIdentifier: slug))
                #expect(policy.evaluateObservation(bundleId: bundleId, paneIdentifier: slug) == .allow)
                #expect(policy.evaluateInput(bundleId: bundleId, paneIdentifier: slug) == .allow)
            }
            // Unknown pane or the generic window identifier fails closed.
            for unknown in ["Main", "Main, SidebarNavigationSplitView", "com.apple.settings.newPane", ""] {
                #expect(policy.isSensitiveSystemSettingsPane(bundleId: bundleId, paneIdentifier: unknown))
                #expect(policy.evaluateObservation(bundleId: bundleId, paneIdentifier: unknown) != .allow)
            }
        }
    }

    @Test("direct_actions: observation_id optional for pointer/keyboard/wait, frame_id optional for screen-point pointers, strict elsewhere")
    func directActionDecodeContract() throws {
        func decode(_ json: String) throws -> ComputerAction {
            try JSONDecoder().decode(ComputerAction.self, from: Data(json.utf8))
        }

        // Frame-less pointer actions: top-left screen coordinates, no observation/frame.
        let click = try decode(#"{"kind":"click","x":120,"y":240}"#)
        #expect(click == .click(observationId: nil, frameId: nil, x: 120, y: 240, button: .left, modifiers: []))
        #expect(click.isDirectPointerAction)
        #expect(click.pointerFrameId == nil)
        #expect(try decode(#"{"kind":"double_click","x":1,"y":2}"#).isDirectPointerAction)
        #expect(try decode(#"{"kind":"triple_click","x":1,"y":2}"#).isDirectPointerAction)
        #expect(try decode(#"{"kind":"hover","x":1,"y":2}"#).isDirectPointerAction)
        #expect(try decode(#"{"kind":"mouse_down","x":1,"y":2}"#).isDirectPointerAction)
        #expect(try decode(#"{"kind":"mouse_up","x":1,"y":2}"#).isDirectPointerAction)
        let scroll = try decode(#"{"kind":"scroll","x":5,"y":6,"delta_x":1,"delta_y":0}"#)
        #expect(scroll.isDirectPointerAction)
        let drag = try decode(#"{"kind":"drag","start_x":1,"start_y":2,"end_x":30,"end_y":40,"duration_ms":10}"#)
        if case let .drag(obs, fid, sx, sy, ex, ey, _, _, _, _) = drag {
            #expect(obs == nil && fid == nil && sx == 1 && sy == 2 && ex == 30 && ey == 40)
        } else {
            Issue.record("Expected drag to decode")
        }
        #expect(drag.isDirectPointerAction)

        // Frame-relative pointer still works and requires both ids.
        let framed = try decode(#"{"kind":"click","observation_id":"obs_1","frame_id":"f_1","x":10,"y":20}"#)
        #expect(framed.pointerFrameId == "f_1")
        #expect(!framed.isDirectPointerAction)
        #expect(throws: RequestValidationError.self) {
            _ = try decode(#"{"kind":"click","frame_id":"f_1","x":10,"y":20}"#)
        }
        #expect(throws: RequestValidationError.self) {
            _ = try decode(#"{"kind":"click","observation_id":"","x":10,"y":20}"#)
        }

        // Keyboard and wait actions accept observation_id-less requests.
        let typed = try decode(#"{"kind":"type","text":"hello"}"#)
        #expect(typed == .type(observationId: nil, text: "hello"))
        let keyed = try decode(#"{"kind":"key","keys":["meta","c"]}"#)
        #expect(keyed.observationId == nil)
        let waited = try decode(#"{"kind":"wait","duration_ms":5}"#)
        #expect(waited == .wait(observationId: nil, durationMs: 5))

        // Anything needing an observation stays strict.
        #expect(throws: RequestValidationError.self) {
            _ = try decode(#"{"kind":"ax_action","ref":"e1","ax_op":"press"}"#)
        }
        #expect(throws: RequestValidationError.self) {
            _ = try decode(#"{"kind":"wait_until","until":"visual_change","timeout_ms":100}"#)
        }
        #expect(throws: RequestValidationError.self) {
            _ = try decode(#"{"kind":"paste_text","text":"x","keys":["meta","v"],"clipboard_policy":"overwrite"}"#)
        }

        // Direct screen-point mapping stays inside an active display and applies display scale.
        let main = CGMainDisplayID()
        let bounds = CGDisplayBounds(main)
        let sampleX = Int(bounds.minX + bounds.width * 0.5)
        let sampleY = Int(bounds.minY + bounds.height * 0.5)
        let mapped = try #require(InputEngine.directScreenPoint(x: sampleX, y: sampleY))
        #expect(mapped.desktop == CGPoint(x: sampleX, y: sampleY))
        let scale = Double(CGDisplayPixelsWide(main)) / Double(bounds.width)
        #expect(abs(Double(mapped.native.x) - Double(sampleX - Int(bounds.minX)) * scale) <= 2.0)
    }

    @Test("default capabilities and discovery/status records advertise direct_actions")
    func directActionsCapabilityAdvertised() throws {
        #expect(ComputerProtocol.defaultCapabilities.contains("direct_actions"))
        let record = DiscoveryRecord(
            instanceId: "inst-cap",
            pid: 1,
            port: 1,
            sessionKey: String(repeating: "a", count: 64),
            startedAt: 0,
            heartbeatAt: 0
        )
        #expect(record.capabilities.contains("direct_actions"))
        let status = StatusResult(permissions: PermissionsStatus(
            accessibility: .granted, screenRecording: .granted, microphone: .granted, input: .granted
        ), frontmostAppId: nil, displays: [], activeLease: nil, listening: false, captureTier: 0)
        #expect(status.capabilities.contains("direct_actions"))
        let recordObject = try #require(
            JSONSerialization.jsonObject(with: JSONEncoder().encode(record)) as? [String: Any]
        )
        let recordCaps = try #require(recordObject["capabilities"] as? [String])
        #expect(recordCaps.contains("direct_actions"))
        let statusObject = try #require(
            JSONSerialization.jsonObject(with: JSONEncoder().encode(status)) as? [String: Any]
        )
        let statusCaps = try #require(statusObject["capabilities"] as? [String])
        #expect(statusCaps.contains("direct_actions"))
    }

    @Test("Fast-failing watched request ends inflight and a pipelined request is drained without waiting for a receive event")
    func watcherHandoffLifecycle() async throws {
        let handler = WatcherLifecycleHandler()
        let server = ComputerHTTPServer(
            instanceId: "inst-watcher",
            sessionKey: "k-watcher-session",
            controlKey: "c-watcher",
            handler: handler
        )
        let port = try await server.start()
        defer { server.stop() }

        func openSocket() throws -> Int32 {
            let fd = socket(AF_INET, SOCK_STREAM, 0)
            #expect(fd >= 0)
            var timeout = timeval(tv_sec: 6, tv_usec: 0)
            setsockopt(fd, SOL_SOCKET, SO_RCVTIMEO, &timeout, socklen_t(MemoryLayout<timeval>.size))
            var addr = sockaddr_in()
            addr.sin_len = UInt8(MemoryLayout<sockaddr_in>.size)
            addr.sin_family = sa_family_t(AF_INET)
            addr.sin_port = port.bigEndian
            inet_pton(AF_INET, "127.0.0.1", &addr.sin_addr)
            let res = withUnsafePointer(to: &addr) { ptr in
                ptr.withMemoryRebound(to: sockaddr.self, capacity: 1) { sockPtr in
                    Darwin.connect(fd, sockPtr, socklen_t(MemoryLayout<sockaddr_in>.size))
                }
            }
            #expect(res == 0)
            return fd
        }
        func requestBytes(path: String, requestId: String, connection: String = "keep-alive") -> Data {
            let params = path == "/observe" ? #"{"mode":"ax","target":{"app_id":"com.apple.finder"}}"# : "{}"
            let body = "{\"proto\":1,\"request_id\":\"\(requestId)\",\"invocation_source\":\"agent_tool\",\"session_id\":\"sess-watcher\",\"turn_id\":null,\"worker_id\":null,\"lease_id\":null,\"params\":\(params)}"
            let raw = [
                "POST \(path) HTTP/1.1",
                "Host: 127.0.0.1:\(port)",
                "Content-Type: application/json",
                "Content-Length: \(body.utf8.count)",
                "\(ComputerProtocol.keyHeader): k-watcher-session",
                "\(ComputerProtocol.instanceHeader): inst-watcher",
                "Connection: \(connection)",
                "",
                body,
            ].joined(separator: "\r\n")
            return Data(raw.utf8)
        }
        func readResponse(fd: Int32, carry: inout Data) throws -> String {
            let delim = Data([0x0D, 0x0A, 0x0D, 0x0A])
            var buf = [UInt8](repeating: 0, count: 8192)
            while carry.range(of: delim) == nil {
                let n = Darwin.read(fd, &buf, buf.count)
                if n <= 0 { break }
                carry.append(contentsOf: buf[0..<n])
            }
            let range = try #require(carry.range(of: delim), "server stalled before sending response headers")
            let headerStr = try #require(String(data: carry[..<range.lowerBound], encoding: .utf8))
            var contentLen = 0
            for line in headerStr.components(separatedBy: "\r\n") where line.lowercased().hasPrefix("content-length:") {
                contentLen = Int(line.split(separator: ":")[1].trimmingCharacters(in: .whitespaces)) ?? 0
            }
            let total = range.upperBound + contentLen
            while carry.count < total {
                let n = Darwin.read(fd, &buf, buf.count)
                if n <= 0 { break }
                carry.append(contentsOf: buf[0..<n])
            }
            #expect(carry.count >= total, "server stalled before sending response body")
            let body = Data(carry[range.upperBound..<min(total, carry.count)])
            carry = total <= carry.count ? Data(carry[total...]) : Data()
            return headerStr + "\r\n" + String(decoding: body, as: UTF8.self)
        }

        // 1. Fast-failing watched request, then a second request on the same keep-alive socket.
        do {
            let fd = try openSocket()
            defer { close(fd) }
            var carry = Data()
            handler.mode.withLock { $0 = .fastFail }
            let first = requestBytes(path: "/observe", requestId: "fast-fail-1")
            _ = first.withUnsafeBytes { Darwin.write(fd, $0.baseAddress, first.count) }
            let resp1 = try readResponse(fd: fd, carry: &carry)
            #expect(resp1.contains("fast-fail-1") || resp1.contains("HTTP/1.1 501"))

            let second = requestBytes(path: "/status", requestId: "after-fast-fail")
            _ = second.withUnsafeBytes { Darwin.write(fd, $0.baseAddress, second.count) }
            let resp2 = try readResponse(fd: fd, carry: &carry)
            #expect(resp2.contains("after-fast-fail"), "keep-alive request stalled behind a stale inflight watcher")
        }

        // 2. Bytes arriving while a watched request is in flight are drained at response time.
        do {
            let fd = try openSocket()
            defer { close(fd) }
            var carry = Data()
            handler.mode.withLock { $0 = .slow(delayMs: 250) }
            let slow = requestBytes(path: "/observe", requestId: "slow-watch-1")
            _ = slow.withUnsafeBytes { Darwin.write(fd, $0.baseAddress, slow.count) }
            let startedDeadline = Date().addingTimeInterval(4)
            while !handler.observeStarted.withLock({ $0 }) && Date() < startedDeadline {
                try await Task.sleep(nanoseconds: 5_000_000)
            }
            #expect(handler.observeStarted.withLock { $0 }, "slow observe never started")
            // Pipeline the next request while the watched dispatch is still running.
            let second = requestBytes(path: "/status", requestId: "prefetched-2")
            _ = second.withUnsafeBytes { Darwin.write(fd, $0.baseAddress, second.count) }
            let resp1 = try readResponse(fd: fd, carry: &carry)
            #expect(resp1.contains("slow-watch-1") || resp1.contains("HTTP/1.1 500"))
            let resp2 = try readResponse(fd: fd, carry: &carry)
            #expect(resp2.contains("prefetched-2"), "prefetched bytes were not drained after the response")
        }
    }
}

/// Minimal handler for the HTTPServer watcher lifecycle regression tests.
private final class WatcherLifecycleHandler: ComputerHostHandler, @unchecked Sendable {
    enum Mode {
        case fastFail
        case slow(delayMs: Int)
    }
    let mode = OSAllocatedUnfairLock(initialState: Mode.fastFail)
    let observeStarted = OSAllocatedUnfairLock(initialState: false)

    func isReady() async -> Bool { true }

    func handleObserve(context: AuthenticatedRequestContext, params: ObserveParams) async throws -> ObservationResult {
        let current = mode.withLock { $0 }
        switch current {
        case .fastFail:
            throw ComputerAPIError(httpStatus: 501, code: "unsupported", message: "fast-fail watch")
        case let .slow(delayMs):
            observeStarted.withLock { $0 = true }
            try await Task.sleep(nanoseconds: UInt64(max(0, delayMs)) * 1_000_000)
            throw ComputerAPIError(httpStatus: 500, code: "slow_done", message: "slow watch finished")
        }
    }

    func handleStatus(context: AuthenticatedRequestContext, params: StatusParams) async throws -> StatusResult {
        throw ComputerAPIError(httpStatus: 501, code: "unsupported", message: "status stub")
    }
    func handleApps(context: AuthenticatedRequestContext, params: AppsParams) async throws -> AppsResult {
        throw ComputerAPIError(httpStatus: 501, code: "unsupported", message: "unused")
    }
    func handleAct(context: AuthenticatedRequestContext, params: ActParams) async throws -> ActionReceipt {
        throw ComputerAPIError(httpStatus: 501, code: "unsupported", message: "unused")
    }
    func handleBatch(context: AuthenticatedRequestContext, params: BatchParams) async throws -> BatchResult {
        throw ComputerAPIError(httpStatus: 501, code: "unsupported", message: "unused")
    }
    func handleLease(context: AuthenticatedRequestContext, params: LeaseParams) async throws -> LeaseResult {
        throw ComputerAPIError(httpStatus: 501, code: "unsupported", message: "unused")
    }
    func handlePermissionsGuide(context: AuthenticatedRequestContext, params: PermissionsGuideParams) async throws -> PermissionsGuideResult {
        throw ComputerAPIError(httpStatus: 501, code: "unsupported", message: "unused")
    }
    func handleHUDShow(context: AuthenticatedRequestContext, params: HUDShowParams) async throws -> HUDVisibilityResult {
        throw ComputerAPIError(httpStatus: 501, code: "unsupported", message: "unused")
    }
    func handleHUDHide(context: AuthenticatedRequestContext, params: HUDHideParams) async throws -> HUDVisibilityResult {
        throw ComputerAPIError(httpStatus: 501, code: "unsupported", message: "unused")
    }
    func handleHUDDisplay(context: AuthenticatedRequestContext, params: HUDDisplayParams) async throws -> HUDDisplayResult {
        throw ComputerAPIError(httpStatus: 501, code: "unsupported", message: "unused")
    }
    func handleVoiceToggle(context: AuthenticatedRequestContext, params: VoiceToggleParams) async throws -> VoiceToggleResult {
        throw ComputerAPIError(httpStatus: 501, code: "unsupported", message: "unused")
    }
    func handleShortcutConfigure(context: AuthenticatedRequestContext, params: ShortcutConfigureParams) async throws -> ShortcutConfigureResult {
        throw ComputerAPIError(httpStatus: 501, code: "unsupported", message: "unused")
    }
    func handleShortcutTest(context: AuthenticatedRequestContext, params: ShortcutTestParams) async throws -> ShortcutTestResult {
        throw ComputerAPIError(httpStatus: 501, code: "unsupported", message: "unused")
    }
    func handleDirectEvents(context: AuthenticatedRequestContext, params: DirectEventsParams) async throws -> DirectEventsResult {
        throw ComputerAPIError(httpStatus: 501, code: "unsupported", message: "unused")
    }
    func handleDirectAck(context: AuthenticatedRequestContext, params: DirectAckParams) async throws -> DirectAckResult {
        throw ComputerAPIError(httpStatus: 501, code: "unsupported", message: "unused")
    }
    func handleRestart(context: AuthenticatedRequestContext, params: RestartParams) async throws -> RestartResult {
        throw ComputerAPIError(httpStatus: 501, code: "unsupported", message: "unused")
    }
}
