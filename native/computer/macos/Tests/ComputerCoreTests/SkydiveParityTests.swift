import AppKit
import CoreGraphics
import Foundation
import Testing
@testable import ComputerCore
@testable import LocalOperatorComputer

@Suite("Skydive-parity computer-use upgrades")
struct SkydiveParityTests {
    // MARK: - 1. System Settings & Collateral Window-Title Policy

    @Test("Ordinary System Settings panes are allowed while sensitive security/TCC/credential panes are denied")
    func systemSettingsPaneBoundaryPolicy() {
        let policy = PolicyEngine()

        for bundleId in ["com.apple.systempreferences", "com.apple.SystemSettings"] {
            for safePane in [
                nil,
                "System Settings",
                "Desktop & Dock",
                "Appearance",
                "Displays",
                "Sound",
                "Wi-Fi",
                "Bluetooth",
                "Keyboard",
                "Trackpad",
                "Notifications",
                "Wallpaper",
                "Battery",
                "Focus",
                "General",
                "Date & Time",
                "Language & Region",
            ] as [String?] {
                #expect(
                    policy.evaluateObservation(bundleId: bundleId, windowTitle: safePane) == .allow,
                    "Expected observation allow for \(bundleId) pane '\(safePane ?? "nil")'"
                )
                #expect(
                    policy.evaluateInput(bundleId: bundleId, windowTitle: safePane) == .allow,
                    "Expected input allow for \(bundleId) pane '\(safePane ?? "nil")'"
                )
                #expect(
                    policy.shouldExcludeFromDisplayCapture(bundleId: bundleId, windowTitle: safePane) == false,
                    "Expected display capture allow for \(bundleId) pane '\(safePane ?? "nil")'"
                )
            }

            for sensitivePane in [
                "Privacy & Security",
                "Privacy and Security",
                "Accessibility",
                "Screen & System Audio Recording",
                "Screen Recording",
                "Input Monitoring",
                "Full Disk Access",
                "Touch ID & Password",
                "Touch ID",
                "Passwords",
                "FileVault",
                "Lock Screen",
                "Login Password",
                "Users & Groups",
            ] {
                #expect(
                    policy.isSensitiveSystemSettingsPane(bundleId: bundleId, windowTitle: sensitivePane) == true,
                    "Expected sensitive pane match for '\(sensitivePane)'"
                )
                #expect(
                    policy.evaluateObservation(bundleId: bundleId, windowTitle: sensitivePane) != .allow,
                    "Expected observation deny for \(bundleId) pane '\(sensitivePane)'"
                )
                #expect(
                    policy.evaluateInput(bundleId: bundleId, windowTitle: sensitivePane) != .allow,
                    "Expected input deny for \(bundleId) pane '\(sensitivePane)'"
                )
                #expect(
                    policy.shouldExcludeFromDisplayCapture(bundleId: bundleId, windowTitle: sensitivePane) == true,
                    "Expected display capture exclusion for \(bundleId) pane '\(sensitivePane)'"
                )
            }
        }

        // System Settings stays user-blockable via blocked_apps.
        let userBlocked = PolicyEngine(userConfig: UserPolicyConfig(blockedApps: ["com.apple.systempreferences"]))
        #expect(userBlocked.evaluateObservation(bundleId: "com.apple.systempreferences", windowTitle: "Displays") != .allow)
        #expect(userBlocked.evaluateInput(bundleId: "com.apple.systempreferences", windowTitle: "Displays") != .allow)
        #expect(userBlocked.shouldExcludeFromDisplayCapture(bundleId: "com.apple.systempreferences", windowTitle: "Displays") == true)

        // All password vaults & OS security surfaces remain unconditionally hard-denied.
        for hardDenied in [
            "com.1password.1password",
            "com.bitwarden.desktop",
            "org.keepassxc.keepassxc",
            "com.lastpass.LastPass",
            "com.dashlane.Dashlane",
            "com.authy.AuthyDesktop",
            "com.yubico.yubioath",
            "com.nordpass.macos",
            "me.proton.pass.electron",
            "com.apple.keychainaccess",
            "com.apple.Passwords",
            "com.apple.SecurityAgent",
            "com.apple.LocalAuthentication.UIAgent",
            "com.apple.CoreAuthUI",
            "com.apple.authorizationhost",
            "com.apple.ctkahp",
            "com.apple.TCC",
            "com.apple.UserNotificationCenter",
            ComputerProtocol.bundleID,
        ] {
            #expect(policy.evaluateObservation(bundleId: hardDenied, windowTitle: nil) != .allow, "Expected obs deny for \(hardDenied)")
            #expect(policy.evaluateInput(bundleId: hardDenied, windowTitle: nil) != .allow, "Expected input deny for \(hardDenied)")
        }
    }

    @Test("Normal user apps are never blocked by web page or document titles while OS consent daemons stay denied")
    func collateralWindowTitleFalsePositiveFix() {
        let policy = PolicyEngine()

        // Normal apps viewing pages/documents containing security words MUST stay allowed.
        for (bundleId, title) in [
            ("com.apple.Safari", "Web Accessibility - MDN Web Docs"),
            ("com.apple.Safari", "OAuth 2.0 Authentication Guide"),
            ("com.apple.Safari", "Screen Recording API Tutorial"),
            ("com.apple.Notes", "Keychain & Administrator Checklist"),
            ("com.apple.Preview", "Privacy & Security Whitepaper.pdf"),
            ("com.apple.finder", "Accessibility Assets"),
            ("com.apple.dt.Xcode", "AuthenticationController.swift"),
            ("com.google.Chrome", "How Touch ID & Keychain Work"),
            ("company.thebrowser.Browser", "Enter your password UX best practices"),
            ("com.lemon.lvoverseas", "Would like to access - CapCut Project"),
        ] {
            #expect(
                policy.isSensitiveConsentWindow(bundleId: bundleId, windowTitle: title) == false,
                "Expected no false positive for \(bundleId) title '\(title)'"
            )
            #expect(policy.evaluateObservation(bundleId: bundleId, windowTitle: title) == .allow)
            #expect(policy.evaluateInput(bundleId: bundleId, windowTitle: title) == .allow)
        }

        // Actual macOS system dialog/agent processes and unbundled consent sheets stay blocked.
        for (bundleId, title) in [
            ("com.apple.coreservices.uiagent", "“App” would like to control this computer"),
            ("com.apple.coreautha", "Touch ID"),
            ("com.apple.security.agent", "Enter your password"),
            ("com.apple.systemuiserver", "Screen Recording"),
            ("com.apple.TCC.prompt", "Privacy & Security"),
            ("unknown", "App would like to record this computer's screen"),
            ("SystemDialog", "Enter your password to allow this"),
        ] {
            #expect(
                policy.isSensitiveConsentWindow(bundleId: bundleId, windowTitle: title) == true,
                "Expected consent denial for \(bundleId) title '\(title)'"
            )
            #expect(policy.evaluateInput(bundleId: bundleId, windowTitle: title) != .allow)
        }
    }

    // MARK: - 2. Overlay Hit-Testing & Display-Frame Policy Gate

    @Test("Context menus, sheets, popovers, modal panels, sandboxed file pickers, and desktop OS chrome unblock safely")
    func interactiveOverlayHitTesting() {
        let policy = PolicyEngine(userConfig: UserPolicyConfig(blockedApps: ["com.example.blocked"]))
        let mainBounds = CGRect(x: 100, y: 100, width: 1200, height: 800)
        let mainWin = CursorWindow(
            pid: 500,
            id: "10",
            bounds: mainBounds,
            layer: 0,
            isAXWindow: true,
            title: "CapCut Project",
            alpha: 1.0,
            ownerName: "CapCut",
            ownerBundleId: "com.lemon.lvoverseas"
        )
        let clickPt = CGPoint(x: 450, y: 350)

        // 1. Same-PID popup/context menu (layer 101), even extending slightly outside mainWin.
        let outsideMenuPt = CGPoint(x: 1350, y: 350)
        let samePIDMenu = CursorWindow(
            pid: 500,
            id: "101",
            bounds: CGRect(x: 1250, y: 300, width: 220, height: 180),
            layer: 101,
            isAXWindow: false,
            title: "",
            alpha: 1.0,
            ownerName: "CapCut",
            ownerBundleId: "com.lemon.lvoverseas"
        )
        let resSameMenu = CursorAnchor.diagnose(
            pid: 500,
            frontmostPID: 500,
            windowID: "10",
            windowBounds: nil,
            point: outsideMenuPt,
            windows: [samePIDMenu, mainWin],
            scope: .desktop,
            allowInteractiveOverlays: true,
            policy: policy,
            targetBundleId: "com.lemon.lvoverseas",
            onDisplay: { _ in true }
        )
        #expect(resSameMenu == .anchored(CursorAnchor(point: outsideMenuPt, window: samePIDMenu)))

        // 2. Window Server system context menu (layer 101) while target app is frontmost.
        let serverMenu = CursorWindow(
            pid: 88,
            id: "102",
            bounds: CGRect(x: 400, y: 300, width: 220, height: 180),
            layer: 101,
            isAXWindow: false,
            title: "",
            alpha: 1.0,
            ownerName: "Window Server",
            ownerBundleId: nil
        )
        let resServerMenu = CursorAnchor.diagnose(
            pid: 500,
            frontmostPID: 500,
            windowID: "10",
            windowBounds: nil,
            point: clickPt,
            windows: [serverMenu, mainWin],
            scope: .desktop,
            allowInteractiveOverlays: true,
            policy: policy,
            targetBundleId: "com.lemon.lvoverseas",
            onDisplay: { _ in true }
        )
        #expect(resServerMenu == .anchored(CursorAnchor(point: clickPt, window: serverMenu)))

        // 3. Same-PID sheet (layer 0), popover, and modal panel (layer 8).
        for overlay in [
            CursorWindow(pid: 500, id: "21", bounds: CGRect(x: 350, y: 250, width: 320, height: 200), layer: 0, isAXWindow: false, title: "", alpha: 1.0, ownerName: "CapCut", ownerBundleId: "com.lemon.lvoverseas"),
            CursorWindow(pid: 500, id: "22", bounds: CGRect(x: 350, y: 250, width: 320, height: 200), layer: 8, isAXWindow: false, title: "Export", alpha: 1.0, ownerName: "CapCut", ownerBundleId: "com.lemon.lvoverseas"),
        ] {
            let res = CursorAnchor.diagnose(
                pid: 500,
                frontmostPID: 500,
                windowID: "10",
                windowBounds: nil,
                point: clickPt,
                windows: [overlay, mainWin],
                scope: .desktop,
                allowInteractiveOverlays: true,
                policy: policy,
                targetBundleId: "com.lemon.lvoverseas",
                onDisplay: { _ in true }
            )
            #expect(res == .anchored(CursorAnchor(point: clickPt, window: overlay)))
        }

        // 4. Sandboxed Open/Save file picker (cross-PID) allowed ONLY when target app is frontmost.
        let filePicker = CursorWindow(
            pid: 999,
            id: "300",
            bounds: CGRect(x: 300, y: 200, width: 700, height: 480),
            layer: 8,
            isAXWindow: false,
            title: "Export",
            alpha: 1.0,
            ownerName: "Open and Save Panel Service",
            ownerBundleId: "com.apple.appkit.xpc.openAndSavePanelService"
        )
        let pickerFront = CursorAnchor.diagnose(
            pid: 500,
            frontmostPID: 500,
            windowID: "10",
            windowBounds: nil,
            point: clickPt,
            windows: [filePicker, mainWin],
            scope: .desktop,
            allowInteractiveOverlays: true,
            policy: policy,
            targetBundleId: "com.lemon.lvoverseas",
            onDisplay: { _ in true }
        )
        #expect(pickerFront == .anchored(CursorAnchor(point: clickPt, window: filePicker)))

        let pickerNotFront = CursorAnchor.diagnose(
            pid: 500,
            frontmostPID: 777,
            windowID: "10",
            windowBounds: nil,
            point: clickPt,
            windows: [filePicker, mainWin],
            scope: .desktop,
            allowInteractiveOverlays: true,
            policy: policy,
            targetBundleId: "com.lemon.lvoverseas",
            onDisplay: { _ in true }
        )
        if case .failed = pickerNotFront { } else { Issue.record("Expected failure when leased app is not frontmost") }

        // 5. Desktop-scope OS chrome (Dock, Spotlight, Control Center, Menu Bar) allowed in .desktop, denied in .app.
        for chrome in [
            CursorWindow(pid: 200, id: "400", bounds: CGRect(x: 300, y: 850, width: 600, height: 60), layer: 20, title: "", ownerName: "Dock", ownerBundleId: "com.apple.dock"),
            CursorWindow(pid: 201, id: "401", bounds: CGRect(x: 400, y: 200, width: 680, height: 60), layer: 23, title: "Spotlight", ownerName: "Spotlight", ownerBundleId: "com.apple.Spotlight"),
            CursorWindow(pid: 202, id: "402", bounds: CGRect(x: 1000, y: 30, width: 320, height: 420), layer: 25, title: "Control Center", ownerName: "Control Center", ownerBundleId: "com.apple.controlcenter"),
            CursorWindow(pid: 203, id: "403", bounds: CGRect(x: 0, y: 0, width: 1440, height: 25), layer: 24, title: "", ownerName: "SystemUIServer", ownerBundleId: "com.apple.SystemUIServer"),
        ] {
            let pt = CGPoint(x: chrome.bounds.midX, y: chrome.bounds.midY)
            let desktopRes = CursorAnchor.diagnose(
                pid: 500,
                frontmostPID: 500,
                windowID: "10",
                windowBounds: nil,
                point: pt,
                windows: [chrome, mainWin],
                scope: .desktop,
                allowInteractiveOverlays: true,
                policy: policy,
                targetBundleId: "com.lemon.lvoverseas",
                onDisplay: { _ in true }
            )
            #expect(desktopRes == .anchored(CursorAnchor(point: pt, window: chrome)))

            let appScopeRes = CursorAnchor.diagnose(
                pid: 500,
                frontmostPID: 500,
                windowID: "10",
                windowBounds: nil,
                point: pt,
                windows: [chrome, mainWin],
                scope: .app,
                allowInteractiveOverlays: true,
                policy: policy,
                targetBundleId: "com.lemon.lvoverseas",
                onDisplay: { _ in true }
            )
            if case .failed = appScopeRes { } else { Issue.record("Expected .app scope to reject OS chrome") }
        }

        // 6. SecurityAgent (layer 1000) and sensitive System Settings pane MUST ALWAYS fail closed!
        let securityAgent = CursorWindow(pid: 900, id: "900", bounds: mainBounds, layer: 1000, title: "Authenticate", ownerName: "SecurityAgent", ownerBundleId: "com.apple.SecurityAgent")
        let secRes = CursorAnchor.diagnose(
            pid: 500,
            frontmostPID: 500,
            windowID: "10",
            windowBounds: nil,
            point: clickPt,
            windows: [securityAgent, mainWin],
            scope: .desktop,
            allowInteractiveOverlays: true,
            policy: policy,
            targetBundleId: "com.lemon.lvoverseas",
            onDisplay: { _ in true }
        )
        if case .failed = secRes { } else { Issue.record("SecurityAgent must NEVER be allowed") }

        let sensitiveSettings = CursorWindow(pid: 600, id: "601", bounds: mainBounds, layer: 0, isAXWindow: true, title: "Privacy & Security", ownerName: "System Settings", ownerBundleId: "com.apple.systempreferences")
        let sensitiveRes = CursorAnchor.diagnose(
            pid: 600,
            frontmostPID: 600,
            windowID: "601",
            windowBounds: nil,
            point: clickPt,
            windows: [sensitiveSettings],
            scope: .desktop,
            allowInteractiveOverlays: true,
            policy: policy,
            targetBundleId: "com.apple.systempreferences",
            onDisplay: { _ in true }
        )
        if case let .failed(f) = sensitiveRes {
            #expect(f.reason == "policy_denied")
        } else {
            Issue.record("Expected policy_denied for sensitive System Settings pane")
        }
    }

    @Test("Display-frame clicks (meta.target == nil) enforce PolicyEngine on top window and require desktop scope")
    func displayFrameClicksAndPolicyGate() throws {
        let policy = PolicyEngine(userConfig: UserPolicyConfig(blockedApps: ["com.example.userblocked"]))
        let screen = CGRect(x: 0, y: 0, width: 1440, height: 900)
        let capcut = CursorWindow(pid: 10, id: "1", bounds: CGRect(x: 0, y: 0, width: 700, height: 700), layer: 0, title: "CapCut", ownerName: "CapCut", ownerBundleId: "com.lemon.lvoverseas")
        let onePass = CursorWindow(pid: 11, id: "2", bounds: CGRect(x: 700, y: 0, width: 700, height: 700), layer: 0, title: "1Password", ownerName: "1Password", ownerBundleId: "com.1password.1password")
        let settingsPrivacy = CursorWindow(pid: 12, id: "3", bounds: CGRect(x: 0, y: 700, width: 500, height: 200), layer: 0, title: "Privacy & Security", ownerName: "System Settings", ownerBundleId: "com.apple.systempreferences")
        let settingsDisplay = CursorWindow(pid: 12, id: "4", bounds: CGRect(x: 500, y: 700, width: 500, height: 200), layer: 0, title: "Displays", ownerName: "System Settings", ownerBundleId: "com.apple.systempreferences")
        let userBlocked = CursorWindow(pid: 13, id: "5", bounds: CGRect(x: 1000, y: 700, width: 200, height: 200), layer: 0, title: "Secret", ownerName: "Blocked", ownerBundleId: "com.example.userblocked")

        let stack = [capcut, onePass, settingsPrivacy, settingsDisplay, userBlocked]

        // Allowed normal app & ordinary System Settings pane.
        #expect(
            CursorAnchor.diagnoseDisplayPoint(point: CGPoint(x: 100, y: 100), windows: stack, displayBounds: [screen], onDisplay: screen.contains, policy: policy)
                == .anchored(CursorAnchor(point: CGPoint(x: 100, y: 100), window: capcut))
        )
        #expect(
            CursorAnchor.diagnoseDisplayPoint(point: CGPoint(x: 600, y: 750), windows: stack, displayBounds: [screen], onDisplay: screen.contains, policy: policy)
                == .anchored(CursorAnchor(point: CGPoint(x: 600, y: 750), window: settingsDisplay))
        )
        // Denied surfaces: 1Password, sensitive System Settings pane, user-blocked app.
        for blockedPt in [CGPoint(x: 800, y: 100), CGPoint(x: 100, y: 750), CGPoint(x: 1050, y: 750)] {
            if case .policyDenied = CursorAnchor.diagnoseDisplayPoint(point: blockedPt, windows: stack, displayBounds: [screen], onDisplay: screen.contains, policy: policy) {
                // pass
            } else {
                Issue.record("Expected policyDenied at \(blockedPt)")
            }
        }
        // Empty desktop wallpaper.
        #expect(
            CursorAnchor.diagnoseDisplayPoint(point: CGPoint(x: 1350, y: 850), windows: stack, displayBounds: [screen], onDisplay: screen.contains, policy: policy)
                == .desktopSurface(point: CGPoint(x: 1350, y: 850))
        )

        // InputEngine.resolveDesktopPoint accepts display frame (target == nil) ONLY in .desktop scope.
        let capture = ScreenCaptureEngine(policy: policy, secureInputProvider: { false })
        let geom = FrameGeometry(
            native: try FrameSize(width: 2880, height: 1800),
            modelVisible: try FrameSize(width: 1440, height: 900),
            captureBounds: Rect(x: 0, y: 0, width: 1440, height: 900)
        )
        capture.cacheFrame(RecordedFrameMetadata(
            observationId: "obs_disp",
            frameId: "f_disp",
            target: nil,
            geometry: geom,
            captureBounds: Rect(x: 0, y: 0, width: 1440, height: 900),
            capturedAt: 1.0
        ))
        let leaseMgr = LeaseManager()
        let ax = AccessibilityEngine(policy: policy, diffEngine: AXDiffEngine())
        let input = InputEngine(policy: policy, leaseManager: leaseMgr, axEngine: ax, captureEngine: capture, physicalMonitor: PhysicalInputMonitor())
        let target = Target(appId: "com.lemon.lvoverseas")
        let desktopLease = LeaseInfo(leaseId: "l1", mode: .input, sessionId: "s1", turnId: nil, workerId: nil, target: target, acquiredAt: 0, expiresAt: 100, cursorScope: .desktop)
        let appLease = LeaseInfo(leaseId: "l2", mode: .input, sessionId: "s1", turnId: nil, workerId: nil, target: target, acquiredAt: 0, expiresAt: 100, cursorScope: .app)

        let resolved = try input.resolveDesktopPoint(observationId: "obs_disp", frameId: "f_disp", x: 300, y: 200, expectedTarget: target, lease: desktopLease)
        #expect(resolved.isDisplayFrame == true)
        #expect(abs(resolved.desktopPoint.x - 300.0) <= 1.0)
        #expect(abs(resolved.desktopPoint.y - 200.0) <= 1.0)

        #expect(throws: ComputerAPIError.self) {
            _ = try input.resolveDesktopPoint(observationId: "obs_disp", frameId: "f_disp", x: 300, y: 200, expectedTarget: target, lease: appLease)
        }
    }

    // MARK: - 3. Fast AX-Settle Timing & Expressive Cursor Semantics

    @Test("Settle budgets eliminate the 1000ms non-AX stall and new actions map cleanly to expressive cursor feedback")
    func settleBudgetsAndCursorFeedback() {
        #expect(InputEngine.settleChangeTimeoutSeconds(for: .hover(observationId: "o", frameId: "f", x: 1, y: 2)) == 0.0)
        #expect(InputEngine.settleChangeTimeoutSeconds(for: .mouseDown(observationId: "o", frameId: "f", x: 1, y: 2, button: .left, modifiers: [])) == 0.0)
        #expect(InputEngine.settleChangeTimeoutSeconds(for: .mouseUp(observationId: "o", frameId: "f", x: 1, y: 2, button: .left, modifiers: [])) == 0.0)
        #expect(InputEngine.settleChangeTimeoutSeconds(for: .click(observationId: "o", frameId: "f", x: 1, y: 2, button: .left, modifiers: [])) == 0.18)
        #expect(InputEngine.settleChangeTimeoutSeconds(for: .tripleClick(observationId: "o", frameId: "f", x: 1, y: 2, button: .left, modifiers: [])) == 0.18)
        #expect(InputEngine.settleChangeTimeoutSeconds(for: .drag(observationId: "o", frameId: "f", startX: 0, startY: 0, endX: 10, endY: 10, button: .left, durationMs: 200, modifiers: [])) == 0.18)
        #expect(InputEngine.settleChangeTimeoutSeconds(for: .axAction(observationId: "o", ref: "e1", axOp: .press, value: nil)) == 0.40)

        let leftClick = CursorFeedback(.click(observationId: "o", frameId: "f", x: 1, y: 2, button: .left, modifiers: []))
        #expect(leftClick.mode == .click && leftClick.labelKey == "cursor.click" && !leftClick.isSecondaryClick && leftClick.rippleCount == 1)

        let rightClick = CursorFeedback(.click(observationId: "o", frameId: "f", x: 1, y: 2, button: .right, modifiers: []))
        #expect(rightClick.mode == .click && rightClick.labelKey == "cursor.right_click" && rightClick.isSecondaryClick && rightClick.rippleCount == 1)

        let triple = CursorFeedback(.tripleClick(observationId: "o", frameId: "f", x: 1, y: 2, button: .left, modifiers: []))
        #expect(triple.mode == .doubleClick && triple.labelKey == "cursor.triple_click" && triple.rippleCount == 3)

        let hover = CursorFeedback(.hover(observationId: "o", frameId: "f", x: 1, y: 2))
        #expect(hover.mode == .hover && hover.labelKey == "cursor.hover")

        let down = CursorFeedback(.mouseDown(observationId: "o", frameId: "f", x: 1, y: 2, button: .left, modifiers: []))
        #expect(down.mode == .dragClosed && down.labelKey == "cursor.mouse_down")

        let up = CursorFeedback(.mouseUp(observationId: "o", frameId: "f", x: 1, y: 2, button: .left, modifiers: []))
        #expect(up.mode == .dragOpen && up.labelKey == "cursor.mouse_up")
    }

    @Test("Multi-display unanchored receipts stay on the active/external display and desktop mounts stay visible")
    func multiDisplayUnanchoredReceiptsAndLeaseCursor() throws {
        let primaryScreen = CGRect(x: 0, y: 0, width: 1512, height: 982)
        let primaryVisible = CGRect(x: 0, y: 37, width: 1512, height: 870)
        let leftExternalScreen = CGRect(x: -1920, y: 0, width: 1920, height: 1080)
        let leftExternalVisible = CGRect(x: -1920, y: 25, width: 1920, height: 1055)
        let rightExternalScreen = CGRect(x: 1512, y: -120, width: 2560, height: 1440)
        let rightExternalVisible = CGRect(x: 1512, y: -95, width: 2560, height: 1415)

        let screens = [primaryScreen, leftExternalScreen, rightExternalScreen]
        let visibles = [primaryVisible, leftExternalVisible, rightExternalVisible]

        // Last point on left external monitor keeps receipt on left monitor.
        let leftPt = AgentCursorOverlay.unanchoredReceiptPoint(
            lastPoint: CGPoint(x: -800, y: 400),
            targetWindowBounds: nil,
            screenFramesCG: screens,
            visibleFramesCG: visibles,
            preferredScreenIndex: 0,
            primaryBounds: primaryScreen
        )
        #expect(leftExternalVisible.contains(leftPt))
        #expect(leftPt.x == leftExternalVisible.midX)
        #expect(leftPt.y == leftExternalVisible.minY + 12)

        // Target window on right external monitor keeps receipt on right monitor.
        let rightPt = AgentCursorOverlay.unanchoredReceiptPoint(
            lastPoint: nil,
            targetWindowBounds: CGRect(x: 1700, y: 50, width: 900, height: 600),
            screenFramesCG: screens,
            visibleFramesCG: visibles,
            preferredScreenIndex: 0,
            primaryBounds: primaryScreen
        )
        #expect(rightExternalVisible.contains(rightPt))
        #expect(rightPt.x == rightExternalVisible.midX)

        // Desktop-scope free point mount never hides when hitting a menu or display point.
        let menuWin = CursorWindow(pid: 99, id: "999", bounds: CGRect(x: 200, y: 200, width: 180, height: 120), layer: 101)
        let menuAnchor = CursorAnchor(point: CGPoint(x: 250, y: 240), window: menuWin)
        let mountMenu = CursorMount(
            scope: .desktop,
            target: Target(appId: "com.lemon.lvoverseas", windowId: "10"),
            anchor: menuAnchor,
            point: menuAnchor.point,
            allowDesktopFreePoint: true
        )
        #expect(mountMenu == .desktopPoint(menuAnchor))

        let mountWallpaper = CursorMount(
            scope: .desktop,
            target: Target(appId: "com.lemon.lvoverseas", windowId: "10"),
            anchor: nil,
            point: CGPoint(x: 800, y: 450),
            allowDesktopFreePoint: true
        )
        #expect(mountWallpaper == .desktop)

        // Lease-authenticated thinking cursor honors leaseGuard and active-lease thinking TTL.
        let overlay = AgentCursorOverlay(isHeadless: true)
        let validSnap = overlay.showLeaseState(
            mode: .thinking,
            at: CGPoint(x: 500, y: 300),
            label: "Thinking",
            ttlMs: AgentCursorOverlay.activeLeaseThinkingTTLMs,
            scope: .desktop,
            target: Target(appId: "com.lemon.lvoverseas"),
            anchor: nil,
            leaseGuard: { true }
        )
        #expect(validSnap.visible == true && validSnap.mode == .thinking && validSnap.cgPoint == CGPoint(x: 500, y: 300))

        overlay.hideImmediately()
        let revokedSnap = overlay.showLeaseState(
            mode: .thinking,
            at: CGPoint(x: 500, y: 300),
            label: "Thinking",
            ttlMs: AgentCursorOverlay.activeLeaseThinkingTTLMs,
            scope: .desktop,
            target: Target(appId: "com.lemon.lvoverseas"),
            anchor: nil,
            leaseGuard: { false }
        )
        #expect(revokedSnap.visible == false && revokedSnap.mode == .hidden)
    }

    // MARK: - 4. New Native Wire Primitives, Unlimited Caps, Clipboard Restore & PeriodSubstitutionGuard

    @Test("Wire decoding supports hover, triple_click, mouse_down/up, unlimited drag duration/waypoints, window ops, label_key, and return_screenshot")
    func newNativePrimitivesWireContracts() throws {
        let decoder = JSONDecoder()

        let hoverVal = try decoder.decode(JSONValue.self, from: Data(#"{"kind":"hover","observation_id":"o1","frame_id":"f1","x":120,"y":240}"#.utf8))
        #expect(try ComputerAction.decode(from: hoverVal) == .hover(observationId: "o1", frameId: "f1", x: 120, y: 240))

        let tripleVal = try decoder.decode(JSONValue.self, from: Data(#"{"kind":"triple_click","observation_id":"o1","frame_id":"f1","x":50,"y":60}"#.utf8))
        #expect(try ComputerAction.decode(from: tripleVal) == .tripleClick(observationId: "o1", frameId: "f1", x: 50, y: 60, button: .left, modifiers: []))

        let downVal = try decoder.decode(JSONValue.self, from: Data(#"{"kind":"mouse_down","observation_id":"o1","frame_id":"f1","x":10,"y":20,"button":"right","modifiers":["shift"]}"#.utf8))
        #expect(try ComputerAction.decode(from: downVal) == .mouseDown(observationId: "o1", frameId: "f1", x: 10, y: 20, button: .right, modifiers: ["shift"]))

        let upVal = try decoder.decode(JSONValue.self, from: Data(#"{"kind":"mouse_up","observation_id":"o1","frame_id":"f1","x":30,"y":40,"button":"right"}"#.utf8))
        #expect(try ComputerAction.decode(from: upVal) == .mouseUp(observationId: "o1", frameId: "f1", x: 30, y: 40, button: .right, modifiers: []))

        // No artificial drag duration or waypoint caps (0ms instant drag and 25s long timeline drag with 100 waypoints).
        let waypointsJSON = (0..<100).map { "{\"x\":\($0),\"y\":\($0)}" }.joined(separator: ",")
        let longDragVal = try decoder.decode(
            JSONValue.self,
            from: Data(#"{"kind":"drag","observation_id":"o1","frame_id":"f1","start_x":0,"start_y":0,"end_x":999,"end_y":500,"duration_ms":25000,"waypoints":[\#(waypointsJSON)]}"#.utf8)
        )
        if case let .drag(_, _, _, _, _, _, _, dur, _, wps) = try ComputerAction.decode(from: longDragVal) {
            #expect(dur == 25_000)
            #expect(wps.count == 100)
        } else {
            Issue.record("Expected long drag to decode cleanly")
        }

        let zeroDragVal = try decoder.decode(
            JSONValue.self,
            from: Data(#"{"kind":"drag","observation_id":"o1","frame_id":"f1","start_x":0,"start_y":0,"end_x":50,"end_y":50,"duration_ms":0}"#.utf8)
        )
        if case let .drag(_, _, _, _, _, _, _, dur, _, _) = try ComputerAction.decode(from: zeroDragVal) {
            #expect(dur == 0)
        } else {
            Issue.record("Expected 0ms drag to decode cleanly")
        }

        let negDragVal = try decoder.decode(
            JSONValue.self,
            from: Data(#"{"kind":"drag","observation_id":"o1","frame_id":"f1","start_x":0,"start_y":0,"end_x":50,"end_y":50,"duration_ms":-1}"#.utf8)
        )
        #expect(throws: RequestValidationError.self) { _ = try ComputerAction.decode(from: negDragVal) }

        // Window management operations on /apps.
        let moveParams = try decoder.decode(AppsParams.self, from: Data(#"{"operation":"move","target":{"app_id":"com.apple.Safari"},"x":120,"y":80}"#.utf8))
        #expect(moveParams.operation == .move && moveParams.x == 120 && moveParams.y == 80)

        let resizeParams = try decoder.decode(AppsParams.self, from: Data(#"{"operation":"resize","target":{"app_id":"com.apple.Safari"},"width":1024,"height":768}"#.utf8))
        #expect(resizeParams.operation == .resize && resizeParams.width == 1024 && resizeParams.height == 768)

        for simpleOp in ["minimize", "zoom", "close"] {
            let p = try decoder.decode(AppsParams.self, from: Data(#"{"operation":"\#(simpleOp)","target":{"app_id":"com.apple.Safari"}}"#.utf8))
            #expect(p.operation.isWindowManagement == true)
        }
        #expect(throws: Error.self) {
            _ = try decoder.decode(AppsParams.self, from: Data(#"{"operation":"move","target":{"app_id":"com.apple.Safari"}}"#.utf8))
        }
        #expect(throws: Error.self) {
            _ = try decoder.decode(AppsParams.self, from: Data(#"{"operation":"resize","target":{"app_id":"com.apple.Safari"},"width":0,"height":400}"#.utf8))
        }

        // CursorStateParams label_key + ActParams/BatchParams return_screenshot.
        let cursorParams = try decoder.decode(CursorStateParams.self, from: Data(#"{"mode":"thinking","label_key":"cursor.thinking","ttl_ms":15000}"#.utf8))
        #expect(cursorParams.mode == .thinking && cursorParams.labelKey == "cursor.thinking" && cursorParams.ttlMs == 15_000)

        let actParams = try decoder.decode(ActParams.self, from: Data(#"{"action":{"kind":"wait","observation_id":"o1","duration_ms":10},"return_screenshot":true}"#.utf8))
        #expect(actParams.returnScreenshot == true)

        let batchParams = try decoder.decode(BatchParams.self, from: Data(#"{"actions":[{"kind":"wait","observation_id":"o1","duration_ms":10}],"return_screenshot":true}"#.utf8))
        #expect(batchParams.returnScreenshot == true)
    }

    @Test("PeriodSubstitutionGuard keeps consecutive spaces atomic across chunk boundaries without mangling Unicode")
    func periodSubstitutionGuardSegments() {
        // Double space right at the 8-char chunk boundary (7 chars + "  " + "end") MUST NOT split the two spaces!
        let text = "1234567  end"
        let segments = InputEngine.splitTypeSegments(for: text)
        let reconstructed = segments.map { seg -> String in
            switch seg {
            case let .text(units): return String(utf16CodeUnits: units, count: units.count)
            case .tab: return "\t"
            case .returnKey: return "\n"
            }
        }.joined()
        #expect(reconstructed == text)
        // Verify no segment ends with " " immediately followed by another segment starting with " ".
        for i in 0..<(segments.count - 1) {
            if case let .text(a) = segments[i], case let .text(b) = segments[i + 1] {
                #expect(!(a.last == 0x0020 && b.first == 0x0020), "Double space must never split across CGEvent boundaries")
            }
        }
        // Surrogate pairs + tabs/newlines remain intact.
        let unicode = "hi  \u{1F600}\tline2  ok\n"
        let uniSegs = InputEngine.splitTypeSegments(for: unicode)
        let uniRebuilt = uniSegs.map { seg -> String in
            switch seg {
            case let .text(units): return String(utf16CodeUnits: units, count: units.count)
            case .tab: return "\t"
            case .returnKey: return "\n"
            }
        }.joined()
        #expect(uniRebuilt == unicode)
    }

    @Test("PasteboardSnapshot restores original clipboard contents when unmodified and skips if overwritten")
    @MainActor
    func pasteboardSnapshotRestore() {
        let pb = NSPasteboard(name: NSPasteboard.Name("com.local-operator.test.pb.\(UUID().uuidString)"))
        defer { pb.releaseGlobally() }

        pb.clearContents()
        pb.setString("original-user-clipboard", forType: .string)

        let snapshot = InputEngine.PasteboardSnapshot.capture(from: pb)
        pb.clearContents()
        pb.setString("pasted-agent-text", forType: .string)
        let writtenCount = pb.changeCount
        #expect(pb.string(forType: .string) == "pasted-agent-text")

        // Unmodified since paste -> restores original clipboard.
        #expect(snapshot.restore(to: pb, expectedChangeCount: writtenCount) == true)
        #expect(pb.string(forType: .string) == "original-user-clipboard")

        // If another app modified clipboard in the meantime -> do NOT clobber the newer value.
        let snapshot2 = InputEngine.PasteboardSnapshot.capture(from: pb)
        pb.clearContents()
        pb.setString("agent-text-2", forType: .string)
        let writtenCount2 = pb.changeCount
        pb.clearContents()
        pb.setString("user-copied-something-else", forType: .string)
        #expect(snapshot2.restore(to: pb, expectedChangeCount: writtenCount2) == false)
        #expect(pb.string(forType: .string) == "user-copied-something-else")
    }

    // MARK: - 5. Single-Shot Visual Wait Fallback & Inline Screenshot Deduplication

    private static func makeSolidCGImage(gray: UInt8, width: Int = 64, height: Int = 64) throws -> CGImage {
        var bytes = [UInt8](repeating: gray, count: width * height)
        let ctx = try #require(CGContext(
            data: &bytes,
            width: width,
            height: height,
            bitsPerComponent: 8,
            bytesPerRow: width,
            space: CGColorSpaceCreateDeviceGray(),
            bitmapInfo: CGImageAlphaInfo.none.rawValue
        ))
        return try #require(ctx.makeImage())
    }

    @Test("waitForVisualTrigger falls back to single-shot polling when no HFR stream is active and respects Secure Input")
    func singleShotVisualTriggerFallback() async throws {
        let policy = PolicyEngine()
        let engine = ScreenCaptureEngine(policy: policy, secureInputProvider: { false })
        let black = try Self.makeSolidCGImage(gray: 10)
        let white = try Self.makeSolidCGImage(gray: 245)

        // 1. visual_change triggers on frame 3 without needing an active HFR stream!
        let callLock = NSLock()
        nonisolated(unsafe) var callCount = 0
        let changeOutcome = try await engine.waitForVisualTrigger(
            kind: .visualChange,
            target: Target(appId: "com.lemon.lvoverseas"),
            region: nil,
            threshold: 0.05,
            timeoutMs: 2_000,
            pollIntervalMs: 15,
            singleShotSampler: {
                let n = callLock.withLock { () -> Int in callCount += 1; return callCount }
                return n < 3 ? black : white
            },
            shouldContinue: { true }
        )
        #expect(changeOutcome.matched == true)
        #expect(changeOutcome.framesScanned == 3)
        #expect(changeOutcome.delta >= 0.8)

        // 2. motion_stop triggers after 2 consecutive quiet frames.
        let stopOutcome = try await engine.waitForVisualTrigger(
            kind: .motionStop,
            target: Target(appId: "com.lemon.lvoverseas"),
            region: nil,
            threshold: 0.01,
            timeoutMs: 2_000,
            pollIntervalMs: 15,
            singleShotSampler: { black },
            shouldContinue: { true }
        )
        #expect(stopOutcome.matched == true)
        #expect(stopOutcome.framesScanned == 3)

        // 3. Secure Input active immediately fails closed with 403 secure_input_active.
        let secureEngine = ScreenCaptureEngine(policy: policy, secureInputProvider: { true })
        do {
            _ = try await secureEngine.waitForVisualTrigger(
                kind: .visualChange,
                target: Target(appId: "com.lemon.lvoverseas"),
                region: nil,
                threshold: 0.05,
                timeoutMs: 1_000,
                pollIntervalMs: 15,
                singleShotSampler: { white },
                shouldContinue: { true }
            )
            Issue.record("Expected 403 secure_input_active")
        } catch let err as ComputerAPIError {
            #expect(err.httpStatus == 403)
            #expect(err.code == "secure_input_active")
        }
    }

    @Test("InlineScreenshotDeduplicator omits image_base64 on unchanged pixel hash and 1280px maxEdge preserves Retina mapping")
    func inlineScreenshotDedupAnd1280MaxEdgeGeometry() throws {
        // 1. 1280px maxEdge caps 2x Retina 2880x1800 -> 1280x800 and maps coordinates accurately.
        let logicalBounds = Rect(x: 100, y: 50, width: 1440, height: 900)
        let geoOut = try ScreenCaptureEngine.computeCaptureGeometry(
            logicalBounds: logicalBounds,
            backingScale: 2.0,
            crop: nil,
            scale: nil,
            maxEdge: InputEngine.inlineScreenshotMaxEdge
        )
        #expect(geoOut.modelWidth == 1280)
        #expect(geoOut.modelHeight == 800)
        let frameGeom = FrameGeometry(
            native: try FrameSize(width: geoOut.nativeWidth, height: geoOut.nativeHeight),
            modelVisible: try FrameSize(width: geoOut.modelWidth, height: geoOut.modelHeight),
            captureBounds: geoOut.effectiveBounds
        )
        let centerDesktop = try frameGeom.modelToDesktopLogical(x: 640, y: 400, captureBounds: logicalBounds)
        #expect(abs(centerDesktop.x - (100.0 + 720.0)) <= 1.0)
        #expect(abs(centerDesktop.y - (50.0 + 450.0)) <= 1.0)

        // 2. Unchanged-frame SHA-256 deduplication omits image_base64 and returns reusable obs/frame IDs.
        let dedup = InlineScreenshotDeduplicator()
        let firstShot = InlineScreenshot(
            observationId: "obs_1",
            frameId: "frame_1",
            mimeType: "image/jpeg",
            imageBase64: "AAAA",
            width: 1280,
            height: 800,
            geometry: frameGeom,
            windowTitle: "CapCut",
            sha256: "digest_same_pixels"
        )
        let r1 = dedup.resolve(leaseId: "lease_1", scopeKey: "com.lemon.lvoverseas::1", captured: firstShot, isFrameStillCached: { _, _ in true })
        #expect(r1.unchanged == false)
        #expect(r1.screenshot.imageBase64 == "AAAA")
        #expect(r1.screenshot.observationId == "obs_1")

        let secondSamePixels = InlineScreenshot(
            observationId: "obs_2",
            frameId: "frame_2",
            mimeType: "image/jpeg",
            imageBase64: "AAAA",
            width: 1280,
            height: 800,
            geometry: frameGeom,
            windowTitle: "CapCut",
            sha256: "digest_same_pixels"
        )
        let r2 = dedup.resolve(leaseId: "lease_1", scopeKey: "com.lemon.lvoverseas::1", captured: secondSamePixels, isFrameStillCached: { obs, fid in obs == "obs_1" && fid == "frame_1" })
        #expect(r2.unchanged == true)
        #expect(r2.screenshot.imageBase64 == nil)
        #expect(r2.screenshot.unchanged == true)
        #expect(r2.screenshot.observationId == "obs_1")
        #expect(r2.screenshot.frameId == "frame_1")

        // Verify JSON encoding omits image_base64 and sets screenshot_unchanged: true on Receipt.
        let receipt = ActionReceipt(
            actionKind: "click",
            observationId: "obs_1",
            screenshot: r2.screenshot,
            screenshotUnchanged: true
        )
        let encoded = try JSONEncoder().encode(receipt)
        let obj = try #require(try JSONSerialization.jsonObject(with: encoded) as? [String: Any])
        #expect(obj["screenshot_unchanged"] as? Bool == true)
        let shotObj = try #require(obj["screenshot"] as? [String: Any])
        #expect(shotObj["image_base64"] == nil)
        #expect(shotObj["observation_id"] as? String == "obs_1")
        #expect(shotObj["frame_id"] as? String == "frame_1")

        // If frame was evicted from cache, emit full pixels instead of handing out a stale frame_id.
        let r3Evicted = dedup.resolve(leaseId: "lease_1", scopeKey: "com.lemon.lvoverseas::1", captured: secondSamePixels, isFrameStillCached: { _, _ in false })
        #expect(r3Evicted.unchanged == false)
        #expect(r3Evicted.screenshot.imageBase64 == "AAAA")
        #expect(r3Evicted.screenshot.observationId == "obs_2")

        // New pixel hash emits full frame.
        let thirdChanged = InlineScreenshot(
            observationId: "obs_3",
            frameId: "frame_3",
            mimeType: "image/jpeg",
            imageBase64: "BBBB",
            width: 1280,
            height: 800,
            geometry: frameGeom,
            windowTitle: "CapCut",
            sha256: "digest_new_pixels"
        )
        let r4 = dedup.resolve(leaseId: "lease_1", scopeKey: "com.lemon.lvoverseas::1", captured: thirdChanged, isFrameStillCached: { _, _ in true })
        #expect(r4.unchanged == false)
        #expect(r4.screenshot.imageBase64 == "BBBB")
        #expect(r4.screenshot.observationId == "obs_3")
    }
}
