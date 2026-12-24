import AppKit
import CoreGraphics
import Foundation
import Testing
@testable import ComputerCore
@testable import LocalOperatorComputer

@Suite("Skydive-parity computer-use upgrades")
struct SkydiveParityTests {
    // MARK: - 1. System Settings & Collateral Window-Title Policy

    @Test("System Settings panes are gated fail-closed by locale-independent AX pane identifiers, never by localized titles")
    func systemSettingsPaneBoundaryPolicy() {
        let policy = PolicyEngine()

        for bundleId in ["com.apple.systempreferences", "com.apple.SystemSettings"] {
            // Bundle-level preflight allows acquiring a lease or launching System Settings.
            #expect(
                policy.evaluateAppAccess(bundleId: bundleId) == .allow,
                "Expected bundle-level app access allow for \(bundleId)"
            )
            // Fail-closed: without a positively identified ordinary pane identifier, every
            // System Settings observation/input/capture is denied regardless of localized
            // (or empty) window titles. Titles never allow OR deny on their own.
            for title in [nil, "", "   ", "Displays", "Privacy & Security", "Touch ID & Password", "Passwords", "Dateisystem"] as [String?] {
                #expect(
                    policy.isSensitiveSystemSettingsPane(bundleId: bundleId, paneIdentifier: nil) == true,
                    "Expected fail-closed deny with no pane identifier for \(bundleId)"
                )
                #expect(
                    policy.evaluateObservation(bundleId: bundleId, windowTitle: title) != .allow,
                    "Expected observation deny without a verified pane for \(bundleId) title '\(title ?? "nil")'"
                )
                #expect(
                    policy.evaluateInput(bundleId: bundleId, windowTitle: title) != .allow,
                    "Expected input deny without a verified pane for \(bundleId) title '\(title ?? "nil")'"
                )
                #expect(
                    policy.shouldExcludeFromDisplayCapture(bundleId: bundleId, windowTitle: title) == true,
                    "Expected display capture exclusion without a verified pane for \(bundleId) title '\(title ?? "nil")'"
                )
            }

            // Unknown or generic identifiers (the macOS 27 window root AXIdentifier is the
            // generic "Main") are not positively identified ordinary panes: deny.
            for unknownId in ["", "   ", "Main", "Main, SidebarNavigationSplitView", "com.apple.settings.unknownPane"] {
                #expect(
                    policy.isSensitiveSystemSettingsPane(bundleId: bundleId, paneIdentifier: unknownId) == true,
                    "Expected fail-closed deny for unknown pane identifier '\(unknownId)'"
                )
                #expect(policy.evaluateObservation(bundleId: bundleId, paneIdentifier: unknownId) != .allow)
                #expect(policy.evaluateInput(bundleId: bundleId, paneIdentifier: unknownId) != .allow)
            }

            // Sensitive panes are recognized by AX identifier regardless of the UI language:
            // pane extension bundle ids, legacy slugs and the macOS 27 sidebar slugs.
            for sensitiveId in [
                "com.apple.settings.PrivacySecurity.extension",
                "com.apple.Accessibility-Settings.extension",
                "com.apple.Lock-Screen-Settings.extension",
                "com.apple.Touch-ID-Settings.extension",
                "com.apple.Users-Groups-Settings.extension",
                "com.apple.Passwords-Settings.extension",
                "com.apple.settings.privacyAndSecurity",
                "com.apple.settings.accessibility",
                "com.apple.settings.passcodeAndBiometrics",
                "com.apple.settings.lockScreen",
                "com.apple.settings.usersAndGroups",
                "PrivacySecurity",
                "com.apple.settings.Pane.ScreenRecording",
                "com.example.FullDiskAccess-Pane",
            ] {
                #expect(
                    policy.isSensitiveSystemSettingsPane(bundleId: bundleId, paneIdentifier: sensitiveId) == true,
                    "Expected sensitive pane identifier match for '\(sensitiveId)'"
                )
                #expect(
                    policy.evaluateObservation(bundleId: bundleId, windowTitle: "Beliebige Überschrift", paneIdentifier: sensitiveId) != .allow,
                    "Expected observation deny for \(bundleId) pane '\(sensitiveId)'"
                )
                #expect(
                    policy.evaluateInput(bundleId: bundleId, windowTitle: "Beliebige Überschrift", paneIdentifier: sensitiveId) != .allow,
                    "Expected input deny for \(bundleId) pane '\(sensitiveId)'"
                )
            }

            // Positively identified ordinary panes (real macOS 27.3 sidebar slugs) stay
            // allowed for observation and input, regardless of localized titles.
            for ordinaryId in [
                "com.apple.settings.appearance",
                "com.apple.settings.displayAndBrightness",
                "com.apple.settings.general",
                "com.apple.settings.wifi",
                "com.apple.settings.desktopAndDock",
                "com.apple.systempreferences.AppleIDSettings*AppleIDSettings",
            ] {
                #expect(policy.isSensitiveSystemSettingsPane(bundleId: bundleId, paneIdentifier: ordinaryId) == false)
                for title in [nil, "Displays", "Privacy & Security", "Dateisystem"] as [String?] {
                    #expect(policy.evaluateObservation(bundleId: bundleId, windowTitle: title, paneIdentifier: ordinaryId) == .allow)
                    #expect(policy.evaluateInput(bundleId: bundleId, windowTitle: title, paneIdentifier: ordinaryId) == .allow)
                }
            }
        }

        // Pane identifiers only matter for System Settings itself.
        #expect(
            policy.evaluateObservation(bundleId: "com.apple.TextEdit", paneIdentifier: "com.apple.settings.PrivacySecurity.extension") == .allow
        )
        #expect(
            policy.evaluateObservation(bundleId: "com.apple.TextEdit", paneIdentifier: nil) == .allow
        )

        // System Settings stays user-blockable via blocked_apps (including bundle-level preflight).
        let userBlocked = PolicyEngine(userConfig: UserPolicyConfig(blockedApps: ["com.apple.systempreferences"]))
        #expect(userBlocked.evaluateAppAccess(bundleId: "com.apple.systempreferences") != .allow)
        #expect(userBlocked.evaluateObservation(bundleId: "com.apple.systempreferences", windowTitle: "Displays") != .allow)
        #expect(userBlocked.evaluateInput(bundleId: "com.apple.systempreferences", windowTitle: "Displays") != .allow)
        #expect(userBlocked.shouldExcludeFromDisplayCapture(bundleId: "com.apple.systempreferences", windowTitle: "Displays") == true)

        // OS security/TCC/credential-agent surfaces remain unconditionally hard-denied.
        for hardDenied in [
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

        // Password vaults are no longer a closed hard-deny list: they are ordinary apps that
        // users block through `blocked_apps` like any other application.
        for vault in ["com.1password.1password", "com.bitwarden.desktop", "org.keepassxc.keepassxc"] {
            #expect(policy.evaluateObservation(bundleId: vault, windowTitle: "Vault") == .allow)
            #expect(policy.shouldExcludeFromDisplayCapture(bundleId: vault) == false)
        }
        let blockedVault = PolicyEngine(userConfig: UserPolicyConfig(blockedApps: ["com.1password.1password"]))
        #expect(blockedVault.evaluateObservation(bundleId: "com.1password.1password", windowTitle: "Vault") != .allow)
        #expect(blockedVault.evaluateInput(bundleId: "com.1password.1password", windowTitle: "Vault") != .allow)
        #expect(blockedVault.shouldExcludeFromDisplayCapture(bundleId: "com.1password.1password") == true)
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

        // Fail-closed: a System Settings window is denied here because this cursor path has
        // no verified pane identifier; localized titles never allow or deny it.
        let titledSettings = CursorWindow(pid: 600, id: "601", bounds: mainBounds, layer: 0, isAXWindow: true, title: "Privacy & Security", ownerName: "System Settings", ownerBundleId: "com.apple.systempreferences")
        let settingsRes = CursorAnchor.diagnose(
            pid: 600,
            frontmostPID: 600,
            windowID: "601",
            windowBounds: nil,
            point: clickPt,
            windows: [titledSettings],
            scope: .desktop,
            allowInteractiveOverlays: true,
            policy: policy,
            targetBundleId: "com.apple.systempreferences",
            onDisplay: { _ in true }
        )
        if case let .failed(failure) = settingsRes {
            #expect(failure.reason == "policy_denied")
        } else {
            Issue.record("Expected unverified System Settings window to be denied fail-closed")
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
        // System Settings fails closed without a resolved pane identifier; with a positively
        // identified ordinary sidebar slug the same window is allowed.
        if case .policyDenied = CursorAnchor.diagnoseDisplayPoint(point: CGPoint(x: 600, y: 750), windows: stack, displayBounds: [screen], onDisplay: screen.contains, policy: policy) {
            // pass
        } else {
            Issue.record("Expected fail-closed policyDenied for unverified System Settings pane")
        }
        #expect(
            CursorAnchor.diagnoseDisplayPoint(
                point: CGPoint(x: 600, y: 750), windows: stack, displayBounds: [screen], onDisplay: screen.contains, policy: policy,
                paneIdentifier: { _, window in window.id == "4" ? "com.apple.settings.displayAndBrightness" : nil }
            ) == .anchored(CursorAnchor(point: CGPoint(x: 600, y: 750), window: settingsDisplay))
        )
        // Password managers are ordinary surfaces; sensitive or unverified System Settings panes deny.
        #expect(
            CursorAnchor.diagnoseDisplayPoint(point: CGPoint(x: 800, y: 100), windows: stack, displayBounds: [screen], onDisplay: screen.contains, policy: policy)
                == .anchored(CursorAnchor(point: CGPoint(x: 800, y: 100), window: onePass))
        )
        if case .policyDenied = CursorAnchor.diagnoseDisplayPoint(
            point: CGPoint(x: 100, y: 750), windows: stack, displayBounds: [screen], onDisplay: screen.contains, policy: policy,
            paneIdentifier: { _, window in window.id == "3" ? "com.apple.settings.privacyAndSecurity" : nil }
        ) {
            // pass
        } else {
            Issue.record("Expected policyDenied for the Privacy & Security pane even with a localized title")
        }
        if case .policyDenied = CursorAnchor.diagnoseDisplayPoint(point: CGPoint(x: 1050, y: 750), windows: stack, displayBounds: [screen], onDisplay: screen.contains, policy: policy) {
            // pass
        } else {
            Issue.record("Expected policyDenied for the user-blocked app at (1050, 750)")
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

    @Test("InlineScreenshotDeduplicator omits image_base64 on unchanged pixel hash and 1024px maxEdge preserves Retina mapping")
    func inlineScreenshotDedupAnd1024MaxEdgeGeometry() throws {
        // 1. Inline screenshot maxEdge aligns 1:1 with Core IMAGE_INGEST_MAX_EDGE (1024),
        //    capping 2x Retina 2880x1800 -> 1024x640 and mapping coordinates accurately.
        #expect(InputEngine.inlineScreenshotMaxEdge == 1_024)
        let logicalBounds = Rect(x: 100, y: 50, width: 1440, height: 900)
        let geoOut = try ScreenCaptureEngine.computeCaptureGeometry(
            logicalBounds: logicalBounds,
            backingScale: 2.0,
            crop: nil,
            scale: nil,
            maxEdge: InputEngine.inlineScreenshotMaxEdge
        )
        #expect(geoOut.modelWidth == 1024)
        #expect(geoOut.modelHeight == 640)
        let frameGeom = FrameGeometry(
            native: try FrameSize(width: geoOut.nativeWidth, height: geoOut.nativeHeight),
            modelVisible: try FrameSize(width: geoOut.modelWidth, height: geoOut.modelHeight),
            captureBounds: geoOut.effectiveBounds
        )
        let centerDesktop = try frameGeom.modelToDesktopLogical(x: 512, y: 320, captureBounds: logicalBounds)
        #expect(abs(centerDesktop.x - (100.0 + 720.0)) <= 1.0)
        #expect(abs(centerDesktop.y - (50.0 + 450.0)) <= 1.0)

        // 2. Unchanged-frame SHA-256 deduplication omits image_base64 and returns reusable obs/frame IDs.
        let dedup = InlineScreenshotDeduplicator()
        let firstShot = InlineScreenshot(
            observationId: "obs_1",
            frameId: "frame_1",
            mimeType: "image/jpeg",
            imageBase64: "AAAA",
            width: 1024,
            height: 640,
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
            width: 1024,
            height: 640,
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

        // Verify JSON encoding aligns with lop v0.130.0 `Receipt` wire schema:
        // - Changed frame emits `Frame` keys (`frame_id`, `mime_type`, `data_b64`, `sha256`, `geometry`) with ZERO extra keys.
        // - Unchanged dedup omits `screenshot` (`nil`), emits top-level `new_observation_id`, `frame_id`, and `screenshot_unchanged: true`.
        let changedReceipt = ActionReceipt(
            actionKind: "click",
            observationId: "obs_0",
            newObservationId: r1.screenshot.observationId,
            screenshot: r1.screenshot.wireFrame,
            frameId: r1.screenshot.frameId,
            screenshotUnchanged: false
        )
        let changedEncoded = try JSONEncoder().encode(changedReceipt)
        let changedObj = try #require(try JSONSerialization.jsonObject(with: changedEncoded) as? [String: Any])
        #expect(changedObj["screenshot_unchanged"] as? Bool == false)
        #expect(changedObj["new_observation_id"] as? String == "obs_1")
        #expect(changedObj["frame_id"] as? String == "frame_1")
        let changedShotObj = try #require(changedObj["screenshot"] as? [String: Any])
        #expect(changedShotObj["frame_id"] as? String == "frame_1")
        #expect(changedShotObj["data_b64"] as? String == "AAAA")
        #expect(changedShotObj["image_base64"] == nil)
        #expect(changedShotObj["width"] == nil)
        #expect(changedShotObj["height"] == nil)
        #expect(changedShotObj["observation_id"] == nil)
        #expect(changedShotObj["unchanged"] == nil)
        #expect(changedShotObj["window_title"] == nil)

        let unchangedReceipt = ActionReceipt(
            actionKind: "click",
            observationId: "obs_1",
            newObservationId: r2.screenshot.observationId,
            screenshot: r2.screenshot.wireFrame,
            frameId: r2.screenshot.frameId,
            screenshotUnchanged: true
        )
        let encoded = try JSONEncoder().encode(unchangedReceipt)
        let obj = try #require(try JSONSerialization.jsonObject(with: encoded) as? [String: Any])
        #expect(obj["screenshot_unchanged"] as? Bool == true)
        #expect(obj["new_observation_id"] as? String == "obs_1")
        #expect(obj["frame_id"] as? String == "frame_1")
        #expect(obj["screenshot"] == nil)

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
            width: 1024,
            height: 640,
            geometry: frameGeom,
            windowTitle: "CapCut",
            sha256: "digest_new_pixels"
        )
        let r4 = dedup.resolve(leaseId: "lease_1", scopeKey: "com.lemon.lvoverseas::1", captured: thirdChanged, isFrameStillCached: { _, _ in true })
        #expect(r4.unchanged == false)
        #expect(r4.screenshot.imageBase64 == "BBBB")
        #expect(r4.screenshot.observationId == "obs_3")
    }

    @Test("Inline 1024px maxEdge preserves exact 1:1 coordinate mapping across Retina Electron, 1x, cropped, and negative-origin multi-display captures")
    func inline1024CoordinateMappingAcrossMultiAppGeometries() throws {
        #expect(InputEngine.inlineScreenshotMaxEdge == 1_024)

        // 1. Retina 2x Electron window with non-zero y=33 menu-bar offset (e.g., 1728x1084 below 33pt menu bar).
        let electronBounds = Rect(x: 0, y: 33, width: 1728, height: 1084)
        let electronGeo = try ScreenCaptureEngine.computeCaptureGeometry(
            logicalBounds: electronBounds,
            backingScale: 2.0,
            crop: nil,
            scale: nil,
            maxEdge: InputEngine.inlineScreenshotMaxEdge
        )
        #expect(electronGeo.nativeWidth == 3456)
        #expect(electronGeo.nativeHeight == 2168)
        #expect(electronGeo.modelWidth == 1024)
        #expect(electronGeo.modelHeight == 642)
        #expect(electronGeo.effectiveBounds == electronBounds)
        let electronFrame = FrameGeometry(
            native: try FrameSize(width: electronGeo.nativeWidth, height: electronGeo.nativeHeight),
            modelVisible: try FrameSize(width: electronGeo.modelWidth, height: electronGeo.modelHeight),
            captureBounds: electronGeo.effectiveBounds
        )
        // Top-left maps to exact (0, 33) menu-bar origin (zero y-drift).
        let electronTL = try electronFrame.modelToDesktopLogical(x: 0, y: 0, captureBounds: electronGeo.effectiveBounds)
        #expect(electronTL.x == 0.0 && electronTL.y == 33.0)
        // Center maps cleanly to (864, 575).
        let electronCenter = try electronFrame.modelToDesktopLogical(x: 512, y: 321, captureBounds: electronGeo.effectiveBounds)
        #expect(abs(electronCenter.x - 864.0) <= 1.0)
        #expect(abs(electronCenter.y - 575.0) <= 1.0)
        // Regression for session 67d8e56bb8eb (1093/1366 = 0.800 mismatch when Swift used 1280 vs Core 1024):
        // At 1024px longest edge, model pixel x=809 maps to desktop x=1365.0 (within 1pt of 1366, NOT 1093!).
        let electronTarget = try electronFrame.modelToDesktopLogical(x: 809, y: 321, captureBounds: electronGeo.effectiveBounds)
        #expect(abs(electronTarget.x - 1366.0) <= 1.5)
        #expect(abs(electronTarget.y - 575.0) <= 1.0)

        // 2. 1x display windows: large (1920x1080 -> 1024x576) and small (800x600 -> 800x600, no upscaling).
        let large1xBounds = Rect(x: 120, y: 40, width: 1920, height: 1080)
        let large1xGeo = try ScreenCaptureEngine.computeCaptureGeometry(
            logicalBounds: large1xBounds,
            backingScale: 1.0,
            crop: nil,
            scale: nil,
            maxEdge: InputEngine.inlineScreenshotMaxEdge
        )
        #expect(large1xGeo.nativeWidth == 1920 && large1xGeo.nativeHeight == 1080)
        #expect(large1xGeo.modelWidth == 1024 && large1xGeo.modelHeight == 576)
        let large1xFrame = FrameGeometry(
            native: try FrameSize(width: large1xGeo.nativeWidth, height: large1xGeo.nativeHeight),
            modelVisible: try FrameSize(width: large1xGeo.modelWidth, height: large1xGeo.modelHeight),
            captureBounds: large1xGeo.effectiveBounds
        )
        let large1xCenter = try large1xFrame.modelToDesktopLogical(x: 512, y: 288, captureBounds: large1xGeo.effectiveBounds)
        #expect(large1xCenter.x == 1080.0 && large1xCenter.y == 580.0)

        let small1xBounds = Rect(x: 200, y: 80, width: 800, height: 600)
        let small1xGeo = try ScreenCaptureEngine.computeCaptureGeometry(
            logicalBounds: small1xBounds,
            backingScale: 1.0,
            crop: nil,
            scale: nil,
            maxEdge: InputEngine.inlineScreenshotMaxEdge
        )
        #expect(small1xGeo.modelWidth == 800 && small1xGeo.modelHeight == 600)
        let small1xFrame = FrameGeometry(
            native: try FrameSize(width: small1xGeo.nativeWidth, height: small1xGeo.nativeHeight),
            modelVisible: try FrameSize(width: small1xGeo.modelWidth, height: small1xGeo.modelHeight),
            captureBounds: small1xGeo.effectiveBounds
        )
        let small1xPt = try small1xFrame.modelToDesktopLogical(x: 250, y: 150, captureBounds: small1xGeo.effectiveBounds)
        #expect(small1xPt.x == 450.0 && small1xPt.y == 230.0)

        // 3. Cropped capture inside an offset Retina 2x Electron window (y=33 menu-bar offset).
        let cropWinBounds = Rect(x: 100, y: 33, width: 1440, height: 900)
        let cropRegion = Rect(x: 240, y: 120, width: 640, height: 480)
        let cropGeo = try ScreenCaptureEngine.computeCaptureGeometry(
            logicalBounds: cropWinBounds,
            backingScale: 2.0,
            crop: cropRegion,
            scale: nil,
            maxEdge: InputEngine.inlineScreenshotMaxEdge
        )
        // sourceRect stays window-local; effectiveBounds offsets into global desktop coordinates.
        #expect(cropGeo.sourceRect == CGRect(x: 240, y: 120, width: 640, height: 480))
        #expect(cropGeo.effectiveBounds == Rect(x: 340, y: 153, width: 640, height: 480))
        #expect(cropGeo.nativeWidth == 1280 && cropGeo.nativeHeight == 960)
        #expect(cropGeo.modelWidth == 1024 && cropGeo.modelHeight == 768)
        let cropFrame = FrameGeometry(
            native: try FrameSize(width: cropGeo.nativeWidth, height: cropGeo.nativeHeight),
            modelVisible: try FrameSize(width: cropGeo.modelWidth, height: cropGeo.modelHeight),
            captureBounds: cropGeo.effectiveBounds,
            cropRect: cropGeo.cropRect
        )
        let cropTL = try cropFrame.modelToDesktopLogical(x: 0, y: 0, captureBounds: cropGeo.effectiveBounds)
        #expect(cropTL.x == 340.0 && cropTL.y == 153.0)
        let cropCenter = try cropFrame.modelToDesktopLogical(x: 512, y: 384, captureBounds: cropGeo.effectiveBounds)
        #expect(cropCenter.x == 660.0 && cropCenter.y == 393.0)

        // 4. Multi-display negative-origin secondary screen (full display + cropped Retina window).
        let negDisplayBounds = Rect(x: -1920, y: -120, width: 1920, height: 1080)
        let negDisplayGeo = try ScreenCaptureEngine.computeCaptureGeometry(
            logicalBounds: negDisplayBounds,
            backingScale: 1.0,
            crop: nil,
            scale: nil,
            maxEdge: InputEngine.inlineScreenshotMaxEdge
        )
        #expect(negDisplayGeo.modelWidth == 1024 && negDisplayGeo.modelHeight == 576)
        let negDisplayFrame = FrameGeometry(
            native: try FrameSize(width: negDisplayGeo.nativeWidth, height: negDisplayGeo.nativeHeight),
            modelVisible: try FrameSize(width: negDisplayGeo.modelWidth, height: negDisplayGeo.modelHeight),
            captureBounds: negDisplayGeo.effectiveBounds
        )
        let negTL = try negDisplayFrame.modelToDesktopLogical(x: 0, y: 0, captureBounds: negDisplayGeo.effectiveBounds)
        #expect(negTL.x == -1920.0 && negTL.y == -120.0)
        let negCenter = try negDisplayFrame.modelToDesktopLogical(x: 512, y: 288, captureBounds: negDisplayGeo.effectiveBounds)
        #expect(negCenter.x == -960.0 && negCenter.y == 420.0)
        let negBR = try negDisplayFrame.modelToDesktopLogical(x: 1023, y: 575, captureBounds: negDisplayGeo.effectiveBounds)
        #expect(negBR.x == -1.0 && negBR.y == 959.0)

        let negCropWin = Rect(x: -1500, y: 33, width: 1200, height: 800)
        let negCropGeo = try ScreenCaptureEngine.computeCaptureGeometry(
            logicalBounds: negCropWin,
            backingScale: 2.0,
            crop: Rect(x: 100, y: 50, width: 500, height: 400),
            scale: nil,
            maxEdge: InputEngine.inlineScreenshotMaxEdge
        )
        // sourceRect stays positive window-local even when the window lives at negative global X.
        #expect(negCropGeo.sourceRect == CGRect(x: 100, y: 50, width: 500, height: 400))
        #expect(negCropGeo.effectiveBounds == Rect(x: -1400, y: 83, width: 500, height: 400))
        #expect(negCropGeo.modelWidth == 1000 && negCropGeo.modelHeight == 800)
        let negCropFrame = FrameGeometry(
            native: try FrameSize(width: negCropGeo.nativeWidth, height: negCropGeo.nativeHeight),
            modelVisible: try FrameSize(width: negCropGeo.modelWidth, height: negCropGeo.modelHeight),
            captureBounds: negCropGeo.effectiveBounds,
            cropRect: negCropGeo.cropRect
        )
        let negCropCenter = try negCropFrame.modelToDesktopLogical(x: 500, y: 400, captureBounds: negCropGeo.effectiveBounds)
        #expect(negCropCenter.x == -1150.0 && negCropCenter.y == 283.0)

        // 5. End-to-end InputEngine.resolveDesktopPoint against cached Electron + negative-display frames.
        let policy = PolicyEngine()
        let focusEpoch = FocusEpochTracker()
        let capture = ScreenCaptureEngine(policy: policy, focusEpoch: focusEpoch, secureInputProvider: { false })
        let leaseMgr = LeaseManager()
        let target = Target(appId: "com.electron.Example", windowId: "42")
        let lease = try leaseMgr.acquire(
            sessionId: "s_coords", turnId: nil, workerId: nil,
            mode: .input, target: target, ttlSeconds: 30, cursorScope: .desktop
        )
        let input = InputEngine(
            policy: policy,
            leaseManager: leaseMgr,
            axEngine: AccessibilityEngine(policy: policy, diffEngine: AXDiffEngine(), focusEpoch: focusEpoch),
            captureEngine: capture,
            physicalMonitor: PhysicalInputMonitor(),
            focusEpoch: focusEpoch
        )
        capture.cacheFrame(RecordedFrameMetadata(
            observationId: "obs_electron",
            frameId: "f_electron",
            target: target,
            geometry: electronFrame,
            captureBounds: electronGeo.effectiveBounds,
            capturedAt: 1.0
        ))
        let resolvedElectron = try input.resolveDesktopPoint(
            observationId: "obs_electron",
            frameId: "f_electron",
            x: 809,
            y: 321,
            expectedTarget: target,
            lease: lease
        )
        #expect(resolvedElectron.isDisplayFrame == false)
        #expect(abs(resolvedElectron.desktopPoint.x - 1366.0) <= 1.5)
        #expect(abs(resolvedElectron.desktopPoint.y - 575.0) <= 1.0)

        capture.cacheFrame(RecordedFrameMetadata(
            observationId: "obs_neg_disp",
            frameId: "f_neg_disp",
            target: nil,
            geometry: negDisplayFrame,
            captureBounds: negDisplayGeo.effectiveBounds,
            capturedAt: 2.0
        ))
        let resolvedNegDisp = try input.resolveDesktopPoint(
            observationId: "obs_neg_disp",
            frameId: "f_neg_disp",
            x: 512,
            y: 288,
            expectedTarget: target,
            lease: lease
        )
        #expect(resolvedNegDisp.isDisplayFrame == true)
        #expect(resolvedNegDisp.desktopPoint == CGPoint(x: -960.0, y: 420.0))
    }

    // MARK: - 6. Wave 1 Remediation Regression Tests

    @Test("R-BLOCKER-1: System Settings live AX title enrichment resolves localized titles without title-based denial, and filter cache bypasses")
    func systemSettingsAXTitleEnrichmentAndFilterCacheBypass() {
        let policy = PolicyEngine()
        let screen = CGRect(x: 0, y: 0, width: 1440, height: 900)
        let settingsWinNoCGName = CursorWindow(
            pid: 600,
            id: "601",
            bounds: CGRect(x: 100, y: 100, width: 715, height: 620),
            layer: 0,
            isAXWindow: true,
            title: nil, // Simulates kCGWindowName == nil when Screen Recording is not granted
            alpha: 1.0,
            ownerName: "System Settings",
            ownerBundleId: "com.apple.systempreferences"
        )
        let pt = CGPoint(x: 300, y: 300)

        // 1. Fail-closed: title enrichment never grants allow on its own. Without a verified
        //    pane identifier, unreadable or localized titles alike are denied.
        let axUnreadable = AccessibilityEngine(
            policy: policy,
            diffEngine: AXDiffEngine(),
            axWindowTitleResolver: { _, _ in nil }
        )
        let unreadableStack = axUnreadable.enrichSystemSettingsWindowTitles(in: [settingsWinNoCGName])
        if case .policyDenied = CursorAnchor.diagnoseDisplayPoint(
            point: pt, windows: unreadableStack, displayBounds: [screen], onDisplay: screen.contains, policy: policy
        ) {
            // pass
        } else {
            Issue.record("Expected fail-closed policyDenied for unverified System Settings window")
        }

        // 2. Live AX titles still enrich the window metadata, but titles are not a policy input:
        //    the pane is allowed only through a positively identified ordinary identifier.
        for safeTitle in ["Desktop & Dock", "Displays"] {
            let axSafe = AccessibilityEngine(
                policy: policy,
                diffEngine: AXDiffEngine(),
                axWindowTitleResolver: { _, _ in safeTitle }
            )
            let safeStack = axSafe.enrichSystemSettingsWindowTitles(in: [settingsWinNoCGName])
            #expect(safeStack.first?.title == safeTitle)
            if case .policyDenied = CursorAnchor.diagnoseDisplayPoint(
                point: pt, windows: safeStack, displayBounds: [screen], onDisplay: screen.contains, policy: policy
            ) {
                // pass
            } else {
                Issue.record("Expected fail-closed policyDenied without a pane identifier for '\(safeTitle)'")
            }
            if case .anchored = CursorAnchor.diagnoseDisplayPoint(
                point: pt, windows: safeStack, displayBounds: [screen], onDisplay: screen.contains, policy: policy,
                paneIdentifier: { _, _ in "com.apple.settings.appearance" }
            ) {
                // pass
            } else {
                Issue.record("Expected anchored allow for a positively identified ordinary pane")
            }
        }

        // 3. Sensitive-looking localized titles never allow on their own, and a sensitive slug
        //    denies even when the window title looks ordinary.
        let staleCGNameWin = CursorWindow(
            pid: 600,
            id: "601",
            bounds: settingsWinNoCGName.bounds,
            layer: 0,
            isAXWindow: true,
            title: "Displays", // Stale kCGWindowName after pane switch
            alpha: 1.0,
            ownerName: "System Settings",
            ownerBundleId: "com.apple.systempreferences"
        )
        for sensitiveTitle in ["Privacy & Security", "Passwords", "Touch ID & Password"] {
            let axSensitive = AccessibilityEngine(
                policy: policy,
                diffEngine: AXDiffEngine(),
                axWindowTitleResolver: { _, _ in sensitiveTitle }
            )
            for win in [settingsWinNoCGName, staleCGNameWin] {
                let stack = axSensitive.enrichSystemSettingsWindowTitles(in: [win])
                #expect(stack.first?.title == sensitiveTitle)
                if case .policyDenied = CursorAnchor.diagnoseDisplayPoint(
                    point: pt, windows: stack, displayBounds: [screen], onDisplay: screen.contains, policy: policy
                ) {
                    // pass
                } else {
                    Issue.record("Expected fail-closed policyDenied for unverified pane titled '\(sensitiveTitle)'")
                }
                if case .policyDenied = CursorAnchor.diagnoseDisplayPoint(
                    point: pt, windows: stack, displayBounds: [screen], onDisplay: screen.contains, policy: policy,
                    paneIdentifier: { _, _ in "com.apple.settings.privacyAndSecurity" }
                ) {
                    // pass
                } else {
                    Issue.record("Expected policyDenied for sensitive slug '\(sensitiveTitle)'")
                }
            }
        }

        // 4. ScreenCaptureEngine bypasses 500 ms cachedFilter whenever System Settings is targeted OR on screen.
        let engineNoSettings = ScreenCaptureEngine(
            policy: policy,
            secureInputProvider: { false },
            systemSettingsOnScreenProbe: { false }
        )
        #expect(engineNoSettings.shouldBypassFilterCache(target: Target(appId: "com.apple.Safari")) == false)
        #expect(engineNoSettings.shouldBypassFilterCache(target: nil) == false)
        #expect(engineNoSettings.shouldBypassFilterCache(target: Target(appId: "com.apple.systempreferences")) == true)
        #expect(engineNoSettings.shouldBypassFilterCache(target: Target(appId: "com.apple.SystemSettings")) == true)

        let engineWithSettingsOnScreen = ScreenCaptureEngine(
            policy: policy,
            secureInputProvider: { false },
            systemSettingsOnScreenProbe: { true }
        )
        #expect(engineWithSettingsOnScreen.shouldBypassFilterCache(target: Target(appId: "com.apple.Safari")) == true)
        #expect(engineWithSettingsOnScreen.shouldBypassFilterCache(target: nil) == true)
    }

    @Test("R-BLOCKER-2: Pinned-window isolation rejects same-PID sibling AX windows and unannotated overlays for both keyboard and pointer input")
    func pinnedWindowIsolationRejectsSamePIDSiblingAndUnannotatedOverlays() {
        let policy = PolicyEngine()
        let bounds = CGRect(x: 100, y: 100, width: 900, height: 600)
        let clickPt = CGPoint(x: 350, y: 300)

        let pinnedWin = CursorWindow(
            pid: 500, id: "10", bounds: bounds, layer: 0, isAXWindow: true,
            title: "Doc A", alpha: 1.0, ownerName: "Editor", ownerBundleId: "com.example.Editor"
        )
        let siblingAXWin = CursorWindow(
            pid: 500, id: "11", bounds: bounds, layer: 0, isAXWindow: true,
            title: "Doc B", alpha: 1.0, ownerName: "Editor", ownerBundleId: "com.example.Editor"
        )
        let unannotatedLayer0Win = CursorWindow(
            pid: 500, id: "12", bounds: bounds, layer: 0, isAXWindow: nil,
            title: "Doc C", alpha: 1.0, ownerName: "Editor", ownerBundleId: "com.example.Editor"
        )
        let sheetOverlay = CursorWindow(
            pid: 500, id: "13", bounds: CGRect(x: 250, y: 200, width: 400, height: 220), layer: 0, isAXWindow: false,
            title: "Sheet", alpha: 1.0, ownerName: "Editor", ownerBundleId: "com.example.Editor"
        )
        let modalPanel = CursorWindow(
            pid: 500, id: "14", bounds: CGRect(x: 250, y: 200, width: 400, height: 220), layer: 8, isAXWindow: true,
            title: "Export", alpha: 1.0, ownerName: "Editor", ownerBundleId: "com.example.Editor"
        )
        let filePicker = CursorWindow(
            pid: 999, id: "300", bounds: CGRect(x: 200, y: 150, width: 600, height: 420), layer: 8, isAXWindow: false,
            title: "Save", alpha: 1.0, ownerName: "Open and Save Panel Service",
            ownerBundleId: "com.apple.appkit.xpc.openAndSavePanelService"
        )

        // 1. Keyboard (`type`/`key`) pinned-window overlay checks:
        //    - Same-PID sibling AX window above pinned -> REJECTED.
        #expect(CursorAnchor.activePinnedWindowKeyboardOverlay(pid: 500, pinnedWindowID: "10", windows: [siblingAXWin, pinnedWin]) == nil)
        //    - Unannotated layer-0 window (`isAXWindow == nil`) -> FAILS CLOSED (REJECTED).
        #expect(CursorAnchor.activePinnedWindowKeyboardOverlay(pid: 500, pinnedWindowID: "10", windows: [unannotatedLayer0Win, pinnedWin]) == nil)
        //    - Modal panel / file picker BELOW pinned window -> REJECTED.
        #expect(CursorAnchor.activePinnedWindowKeyboardOverlay(pid: 500, pinnedWindowID: "10", windows: [pinnedWin, modalPanel]) == nil)
        #expect(CursorAnchor.activePinnedWindowKeyboardOverlay(pid: 500, pinnedWindowID: "10", windows: [pinnedWin, filePicker]) == nil)
        //    - Missing pinned window -> REJECTED.
        #expect(CursorAnchor.activePinnedWindowKeyboardOverlay(pid: 500, pinnedWindowID: "10", windows: [modalPanel, siblingAXWin]) == nil)
        //    - Confirmed non-AX sheet, modal panel (layer > 0), and sandboxed file picker ABOVE pinned -> ALLOWED.
        #expect(CursorAnchor.activePinnedWindowKeyboardOverlay(pid: 500, pinnedWindowID: "10", windows: [sheetOverlay, pinnedWin]) == sheetOverlay)
        #expect(CursorAnchor.activePinnedWindowKeyboardOverlay(pid: 500, pinnedWindowID: "10", windows: [modalPanel, pinnedWin]) == modalPanel)
        #expect(CursorAnchor.activePinnedWindowKeyboardOverlay(pid: 500, pinnedWindowID: "10", windows: [filePicker, pinnedWin]) == filePicker)

        // 2. Pointer (`CursorAnchor.diagnose`) pinned-window isolation:
        //    - Same-PID layer-0 sibling AX window occluding pinned window "10" -> REJECTED!
        for occluder in [siblingAXWin, unannotatedLayer0Win] {
            let res = CursorAnchor.diagnose(
                pid: 500,
                frontmostPID: 500,
                windowID: "10",
                windowBounds: nil,
                point: clickPt,
                windows: [occluder, pinnedWin],
                scope: .desktop,
                allowInteractiveOverlays: true,
                policy: policy,
                targetBundleId: "com.example.Editor",
                onDisplay: { _ in true }
            )
            if case .failed = res {
                // pass
            } else {
                Issue.record("Expected pinned-window diagnosis failure for same-PID layer-0 occluder \(occluder.id)")
            }
        }
        //    - Confirmed non-AX sheet and layer-8 modal panel remain allowed over pinned window "10".
        for allowedOverlay in [sheetOverlay, modalPanel] {
            let res = CursorAnchor.diagnose(
                pid: 500,
                frontmostPID: 500,
                windowID: "10",
                windowBounds: nil,
                point: clickPt,
                windows: [allowedOverlay, pinnedWin],
                scope: .desktop,
                allowInteractiveOverlays: true,
                policy: policy,
                targetBundleId: "com.example.Editor",
                onDisplay: { _ in true }
            )
            #expect(res == .anchored(CursorAnchor(point: clickPt, window: allowedOverlay)))
        }
    }

    @Test("R-MAJOR-1: Drag schedule avoids Int overflow, fast/display drags reject denied endpoints before mouseDown, and long drag sleeps abort on lease interrupt")
    func dragOverflowSafetyInterruptibleSleepAndEndpointPolicyGate() async throws {
        // 1. Overflow-safe schedule for huge `duration_ms` (never traps SIGILL).
        let hugeMax = InputEngine.computeDragSchedule(durationMs: Int.max, waypointCount: 0)
        #expect(hugeMax.steps == 1_000)
        #expect(hugeMax.stepNs == UInt64.max)

        let tenTrillion = InputEngine.computeDragSchedule(durationMs: 10_000_000_000_000, waypointCount: 0)
        #expect(tenTrillion.steps == 1_000)
        #expect(tenTrillion.stepNs == 10_000_000_000_000_000)

        let zeroInstant = InputEngine.computeDragSchedule(durationMs: 0, waypointCount: 2)
        #expect(zeroInstant.steps == 3 && zeroInstant.stepNs == 0)

        let policy = PolicyEngine()
        let target = Target(appId: "com.lemon.lvoverseas")
        let leaseMgr = LeaseManager()
        let focusEpoch = FocusEpochTracker()
        let lease = try leaseMgr.acquire(sessionId: "s_drag", turnId: nil, workerId: nil, mode: .input, target: target, ttlSeconds: 30, cursorScope: .desktop)
        let allowedBounds = Rect(x: 0, y: 0, width: 1000, height: 1000)

        // Pre-populate FocusEpochTracker covering the entire 1000x1000 area to prove display-wide
        // drag NEVER skips destination policy diagnosis via epoch cache!
        focusEpoch.recordValidated(
            leaseId: lease.leaseId,
            target: target,
            observedEpoch: focusEpoch.currentEpoch,
            windowBounds: allowedBounds
        )

        let postedLock = NSLock()
        nonisolated(unsafe) var postedCount = 0
        nonisolated(unsafe) var diagnosedPoints: [CGPoint] = []
        let deniedEnd = CGPoint(x: 600, y: 500)

        let input = InputEngine(
            policy: policy,
            leaseManager: leaseMgr,
            axEngine: AccessibilityEngine(policy: policy, diffEngine: AXDiffEngine(), focusEpoch: focusEpoch),
            captureEngine: ScreenCaptureEngine(policy: policy, focusEpoch: focusEpoch, secureInputProvider: { false }),
            physicalMonitor: PhysicalInputMonitor(),
            focusEpoch: focusEpoch,
            destinationDiagnoser: { _, pt in
                if let pt {
                    postedLock.withLock { diagnosedPoints.append(pt) }
                    if pt.x >= 550 {
                        return .policyDenied(code: "policy_denied", message: "Denied window at drag endpoint")
                    }
                }
                return .valid(anchor: nil, windowBounds: allowedBounds)
            },
            eventPoster: { _ in
                postedLock.withLock { postedCount += 1 }
            }
        )

        let dest = InputEngine.InputDestination(lease: lease, target: target, allowDisplayWideDispatch: true)

        // 2. Instant 0ms display-wide drag into a denied endpoint MUST fail with 403 BEFORE posting any events!
        do {
            _ = try await input.performDrag(
                input: dest,
                label: "Dragging",
                from: CGPoint(x: 100, y: 100),
                waypoints: [CGPoint(x: 300, y: 300)],
                to: deniedEnd,
                button: .left,
                durationMs: 0,
                modifiers: []
            )
            Issue.record("Expected 403 policy_denied for instant drag into denied endpoint")
        } catch let err as ComputerAPIError {
            #expect(err.httpStatus == 403)
            #expect(err.code == "policy_denied")
        }
        #expect(postedLock.withLock { postedCount } == 0)
        #expect(postedLock.withLock { diagnosedPoints.contains(deniedEnd) })

        // 3. Long per-step drag sleep (durationMs = 500_000 -> 500 ms per step across 1,000 steps)
        //    MUST abort promptly (<= 350 ms) when the lease is interrupted by the user!
        let startTime = ProcessInfo.processInfo.systemUptime
        let dragTask = Task {
            try await input.performDrag(
                input: dest,
                label: "Dragging",
                from: CGPoint(x: 100, y: 100),
                waypoints: [],
                to: CGPoint(x: 400, y: 400),
                button: .left,
                durationMs: 500_000,
                modifiers: []
            )
        }
        try await Task.sleep(nanoseconds: 40_000_000)
        _ = leaseMgr.interruptByUser(reason: "human_mouse_move")
        do {
            _ = try await dragTask.value
            Issue.record("Expected LeaseError.userInterrupted during long drag sleep")
        } catch let leaseErr as LeaseError {
            if case .userInterrupted = leaseErr {
                // pass
            } else {
                Issue.record("Unexpected LeaseError: \(leaseErr)")
            }
        }
        let elapsedSec = ProcessInfo.processInfo.systemUptime - startTime
        #expect(elapsedSec < 0.45, "Long drag step sleep should abort well before 500ms step duration (got \(elapsedSec)s)")
        #expect(leaseMgr.heldKeyIdentities(leaseId: lease.leaseId).isEmpty)
    }

    @Test("R-MAJOR-2: performMouseUp keeps held-button emergency release if post(up) fails and performMouseDown rolls back modifiers on error")
    func mouseDownModifierRollbackAndMouseUpPreservesEmergencyReleaseOnFailure() throws {
        let policy = PolicyEngine()
        let target = Target(appId: "com.example.Canvas")
        let leaseMgr = LeaseManager()
        let focusEpoch = FocusEpochTracker()
        let lease = try leaseMgr.acquire(sessionId: "s_mouse", turnId: nil, workerId: nil, mode: .input, target: target, ttlSeconds: 30, cursorScope: .desktop)
        let allowedBounds = Rect(x: 0, y: 0, width: 1000, height: 1000)

        let stateLock = NSLock()
        nonisolated(unsafe) var failDestinationOnCall = -1
        nonisolated(unsafe) var diagnoseCallCount = 0
        nonisolated(unsafe) var postedTypes: [CGEventType] = []

        let input = InputEngine(
            policy: policy,
            leaseManager: leaseMgr,
            axEngine: AccessibilityEngine(policy: policy, diffEngine: AXDiffEngine(), focusEpoch: focusEpoch),
            captureEngine: ScreenCaptureEngine(policy: policy, focusEpoch: focusEpoch, secureInputProvider: { false }),
            physicalMonitor: PhysicalInputMonitor(),
            focusEpoch: focusEpoch,
            destinationDiagnoser: { _, _ in
                let call = stateLock.withLock { () -> Int in
                    diagnoseCallCount += 1
                    return diagnoseCallCount
                }
                let shouldFail = stateLock.withLock { failDestinationOnCall > 0 && call >= failDestinationOnCall }
                if shouldFail {
                    return .policyDenied(code: "policy_denied", message: "Simulated post destination denial")
                }
                return .valid(anchor: nil, windowBounds: allowedBounds)
            },
            eventPoster: { ev in
                stateLock.withLock { postedTypes.append(ev.type) }
            }
        )
        let dest = InputEngine.InputDestination(lease: lease, target: target, allowDisplayWideDispatch: true)

        // 1. mouse_down registers both modifier and paired emergency mouseUp.
        try input.performMouseDown(input: dest, at: CGPoint(x: 200, y: 200), button: .left, modifiers: ["shift"])
        #expect(leaseMgr.heldKeyIdentities(leaseId: lease.leaseId) == ["shift", "mouse:left"])

        // 2. If `post(up)` fails (destination denied right on the mouseUp post!), emergency release MUST remain registered!
        //    In performMouseUp: call +1 = initial validateDestination, +2 = moveEv post, +3 = up post.
        let baseCalls = stateLock.withLock { diagnoseCallCount }
        stateLock.withLock { failDestinationOnCall = baseCalls + 3 }
        #expect(throws: ComputerAPIError.self) {
            try input.performMouseUp(input: dest, at: CGPoint(x: 220, y: 220), button: .left, modifiers: ["shift"])
        }
        #expect(leaseMgr.heldKeyIdentities(leaseId: lease.leaseId).contains("mouse:left"))

        // 3. When `performMouseUp` succeeds, both `"mouse:left"` and `"shift"` clear cleanly.
        stateLock.withLock { failDestinationOnCall = -1 }
        try input.performMouseUp(input: dest, at: CGPoint(x: 220, y: 220), button: .left, modifiers: ["shift"])
        #expect(leaseMgr.heldKeyIdentities(leaseId: lease.leaseId).isEmpty)

        // 4. If `performMouseDown` fails on `moveEv`/`down` AFTER pushing `"shift"`, `"shift"` rolls back immediately!
        let base2 = stateLock.withLock { diagnoseCallCount }
        // Call +1 = initial validateDestination, +2 = shift keyDown post (succeeds!), +3 = moveEv post (fails!).
        stateLock.withLock { failDestinationOnCall = base2 + 3 }
        #expect(throws: ComputerAPIError.self) {
            try input.performMouseDown(input: dest, at: CGPoint(x: 200, y: 200), button: .left, modifiers: ["shift"])
        }
        #expect(leaseMgr.heldKeyIdentities(leaseId: lease.leaseId).isEmpty)
    }

    @Test("R-MAJOR-3: Desktop inline screenshots cache with target=nil, preserve display-wide clickability, and deduplicate across click -> type")
    func desktopInlineScreenshotTargetNilAndDedupConsistency() throws {
        let policy = PolicyEngine()
        let capcut = Target(appId: "com.lemon.lvoverseas", windowId: "42")
        let otherApp = Target(appId: "com.apple.Finder")
        let desktopLease = LeaseInfo(
            leaseId: "l_desk", mode: .input, sessionId: "s1", turnId: nil, workerId: nil,
            target: capcut, acquiredAt: 0, expiresAt: 100, cursorScope: .desktop
        )
        let appLease = LeaseInfo(
            leaseId: "l_app", mode: .input, sessionId: "s1", turnId: nil, workerId: nil,
            target: capcut, acquiredAt: 0, expiresAt: 100, cursorScope: .app
        )

        // 1. Desktop inline scope always captures full display with target=nil and stable display scopeKey.
        let deskMain = InputEngine.inlineScreenshotScope(lease: desktopLease, target: capcut, displayId: nil)
        #expect(deskMain.windowScoped == false)
        #expect(deskMain.captureTarget == nil)
        #expect(deskMain.scopeKey == "display:main")

        let deskExt = InputEngine.inlineScreenshotScope(lease: desktopLease, target: capcut, displayId: "2")
        #expect(deskExt.windowScoped == false)
        #expect(deskExt.captureTarget == nil)
        #expect(deskExt.scopeKey == "display:2")

        let appScope = InputEngine.inlineScreenshotScope(lease: appLease, target: capcut, displayId: nil)
        #expect(appScope.windowScoped == true)
        #expect(appScope.captureTarget == capcut)
        #expect(appScope.scopeKey == "com.lemon.lvoverseas::42")

        // 2. ScreenCaptureEngine cached frame target is ALWAYS nil for windowScoped == false.
        #expect(ScreenCaptureEngine.cachedFrameTarget(requestedTarget: capcut, windowScoped: false) == nil)
        #expect(ScreenCaptureEngine.cachedFrameTarget(requestedTarget: capcut, windowScoped: true) == capcut)

        // 3. Cached desktop inline frame stays clickable anywhere on the display (even for another target app).
        let capture = ScreenCaptureEngine(policy: policy, secureInputProvider: { false })
        let geom = FrameGeometry(
            native: try FrameSize(width: 2880, height: 1800),
            modelVisible: try FrameSize(width: 1280, height: 800),
            captureBounds: Rect(x: 0, y: 0, width: 1440, height: 900)
        )
        capture.cacheFrame(RecordedFrameMetadata(
            observationId: "obs_inline_1",
            frameId: "f_inline_1",
            target: ScreenCaptureEngine.cachedFrameTarget(requestedTarget: deskMain.captureTarget, windowScoped: deskMain.windowScoped),
            geometry: geom,
            captureBounds: Rect(x: 0, y: 0, width: 1440, height: 900),
            capturedAt: 1.0
        ))
        let input = InputEngine(
            policy: policy,
            leaseManager: LeaseManager(),
            axEngine: AccessibilityEngine(policy: policy, diffEngine: AXDiffEngine()),
            captureEngine: capture,
            physicalMonitor: PhysicalInputMonitor()
        )
        let resolved = try input.resolveDesktopPoint(
            observationId: "obs_inline_1",
            frameId: "f_inline_1",
            x: 640,
            y: 400,
            expectedTarget: otherApp,
            lease: desktopLease
        )
        #expect(resolved.isDisplayFrame == true)

        // 4. executeBatch preserves lastUsedDisplayFrame across non-pointer actions (click -> type -> key -> wait).
        var usedDisp = InputEngine.nextUsedDisplayFrame(
            current: false,
            action: .click(observationId: "obs_inline_1", frameId: "f_inline_1", x: 10, y: 10, button: .left, modifiers: []),
            stepUsedDisplayFrame: true
        )
        #expect(usedDisp == true)
        for nonPointer in [
            ComputerAction.type(observationId: "obs_inline_1", text: "hello"),
            .key(observationId: "obs_inline_1", keys: ["enter"], phase: .press),
            .pasteText(observationId: "obs_inline_1", text: "paste", keys: ["meta", "v"], clipboardPolicy: "restore"),
            .wait(observationId: "obs_inline_1", durationMs: 10),
        ] {
            usedDisp = InputEngine.nextUsedDisplayFrame(current: usedDisp, action: nonPointer, stepUsedDisplayFrame: false)
            #expect(usedDisp == true, "Non-pointer batch action must not clobber lastUsedDisplayFrame")
        }

        // 5. SHA-256 dedup stays consistent across alternating click -> type steps on `.desktop` lease.
        let dedup = InlineScreenshotDeduplicator()
        let clickShot = InlineScreenshot(
            observationId: "obs_inline_1", frameId: "f_inline_1", mimeType: "image/jpeg",
            imageBase64: "DATA", width: 1280, height: 800, geometry: geom,
            windowTitle: nil, sha256: "same_hash"
        )
        let typeShot = InlineScreenshot(
            observationId: "obs_inline_2", frameId: "f_inline_2", mimeType: "image/jpeg",
            imageBase64: "DATA", width: 1280, height: 800, geometry: geom,
            windowTitle: nil, sha256: "same_hash"
        )
        let afterClick = dedup.resolve(
            leaseId: desktopLease.leaseId,
            scopeKey: deskMain.scopeKey,
            captured: clickShot,
            isFrameStillCached: { o, f in capture.lookupFrame(observationId: o, frameId: f) != nil }
        )
        #expect(afterClick.unchanged == false)
        let afterType = dedup.resolve(
            leaseId: desktopLease.leaseId,
            scopeKey: InputEngine.inlineScreenshotScope(lease: desktopLease, target: capcut, displayId: nil).scopeKey,
            captured: typeShot,
            isFrameStillCached: { o, f in capture.lookupFrame(observationId: o, frameId: f) != nil }
        )
        #expect(afterType.unchanged == true)
        #expect(afterType.screenshot.imageBase64 == nil)
        #expect(afterType.screenshot.frameId == "f_inline_1")
    }

    @Test("D2/D4/D5/R-MINOR-5: Scroll badge clears micro-pill in normal & mirrorY, triple-click ring 3 renders under Reduce Motion, QA renderer includes right/triple click, and visual wait honors >60s timeouts")
    @MainActor
    func cursorGeometryQATilesAndUnclampedVisualWait() async throws {
        // D2: Scroll chevron capsule bottom (including 0.5 * stroke width) under +/-0.8 scale clears micro-pill by >= 6pt.
        let rect = AgentCursorView.scrollChevronBadgeRect
        let halfStroke = AgentCursorView.scrollChevronBadgeStrokeWidth * 0.5
        let scaledMaxY = (rect.maxY + halfStroke) * 0.8
        let normalPill = CursorBadgeLayout.rect(at: CGPoint(x: 200, y: 200), in: CGRect(x: 0, y: 0, width: 1440, height: 900), width: 100)
        let mirroredPill = CursorBadgeLayout.rect(at: CGPoint(x: 200, y: 892), in: CGRect(x: 0, y: 0, width: 1440, height: 900), width: 100)
        #expect(normalPill.minY - scaledMaxY >= 6.0, "Normal scroll badge gap should be >= 6pt (got \(normalPill.minY - scaledMaxY))")
        // When mirrorY == true, capsule top is `-scaledMaxY` and pill bottom is `mirroredPill.maxY` (-22).
        let mirroredGap = (-scaledMaxY) - mirroredPill.maxY
        #expect(mirroredGap >= 6.0, "Mirrored scroll badge gap should be >= 6pt (got \(mirroredGap))")

        // D4: Reduce Motion static click progress (0.36) comfortably clears both ring 2 (0.14) and ring 3 (0.26).
        let reducedFrame = CursorMotion(
            from: .zero, to: CGPoint(x: 100, y: 100), mode: .doubleClick, at: 0, reducedMotion: true
        ).frame(at: 0)
        #expect(reducedFrame.progress == 0.36)
        #expect(AgentCursorView.rippleSecondRingThreshold == 0.14)
        #expect(AgentCursorView.rippleThirdRingThreshold == 0.26)
        #expect(reducedFrame.progress > AgentCursorView.rippleThirdRingThreshold)

        // D5: QA cursor snapshot renderer outputs right-click and triple-click tiles without creating visible windows.
        let tmpDir = FileManager.default.temporaryDirectory.appendingPathComponent("qa-cursor-remediation-\(UUID().uuidString)")
        defer { try? FileManager.default.removeItem(at: tmpDir) }
        let artifacts = try QASnapshotRenderer.renderCursorSnapshots(to: tmpDir)
        let names = Set(artifacts.map(\.filename))
        #expect(names.contains("cursor-right-click-ripple.png"))
        #expect(names.contains("cursor-triple-click-ripple.png"))
        #expect(names.contains("cursor-states-sheet.png"))

        // R-MINOR-5: Single-shot visual wait honors caller timeoutMs > 60_000 and stops cleanly on shouldContinue() == false.
        let engine = ScreenCaptureEngine(policy: PolicyEngine(), secureInputProvider: { false })
        let black = try Self.makeSolidCGImage(gray: 20)
        let stopLock = NSLock()
        nonisolated(unsafe) var polls = 0
        let outcome = try await engine.waitForVisualTrigger(
            kind: .visualChange,
            target: Target(appId: "com.lemon.lvoverseas"),
            region: nil,
            threshold: 0.5,
            timeoutMs: 120_000,
            pollIntervalMs: 10,
            singleShotSampler: {
                stopLock.withLock { polls += 1 }
                return black
            },
            shouldContinue: { stopLock.withLock { polls < 2 } }
        )
        #expect(outcome.matched == false)
        #expect(outcome.framesScanned == 2)
    }

    @Test("M3: Combined return_diff=True + return_screenshot=True aliases unchanged dedup frame to receipt's new_observation_id so resolveDesktopPoint never 409s")
    func m3ReturnDiffAndReturnScreenshotAliasing() async throws {
        let policy = PolicyEngine()
        let leaseMgr = LeaseManager()
        let focusEpoch = FocusEpochTracker()
        let capture = ScreenCaptureEngine(policy: policy, focusEpoch: focusEpoch, secureInputProvider: { false })
        let ax = AccessibilityEngine(policy: policy, diffEngine: AXDiffEngine(), focusEpoch: focusEpoch)
        let monitor = PhysicalInputMonitor()
        let input = InputEngine(
            policy: policy,
            leaseManager: leaseMgr,
            axEngine: ax,
            captureEngine: capture,
            physicalMonitor: monitor,
            sharedPointer: SharedPointerCoordinator(physicalMonitor: monitor, driver: NoOpSharedPointerDriver()),
            focusEpoch: focusEpoch
        )
        let target = Target(appId: "com.example.Editor")
        let lease = try leaseMgr.acquire(
            sessionId: "s_m3", turnId: nil, workerId: nil,
            mode: .input, target: target, ttlSeconds: 30, cursorScope: .desktop
        )
        let ctx = AuthenticatedRequestContext(
            requestId: "req_m3",
            invocationSource: .agentTool,
            sessionId: lease.sessionId,
            turnId: nil,
            workerId: nil,
            leaseId: lease.leaseId,
            hasValidControlKey: false,
            cursorScope: .desktop
        )
        let geom = FrameGeometry(
            native: try FrameSize(width: 2880, height: 1800),
            modelVisible: try FrameSize(width: 1440, height: 900),
            captureBounds: Rect(x: 0, y: 0, width: 1440, height: 900)
        )
        let scopeKey = InputEngine.inlineScreenshotScope(lease: lease, target: target, displayId: nil).scopeKey
        let action = ComputerAction.click(observationId: "obs_init", frameId: "f_init", x: 100, y: 100, button: .left, modifiers: [])

        // Step 1: Fresh capture with return_diff=True (postObservation = "obs_diff_1") + return_screenshot=True.
        let finish1 = try await leaseMgr.finishAction(
            context: ctx,
            action: action,
            started: Date(),
            resolvedPoint: nil,
            targetRef: nil,
            settle: .none,
            feedback: { nil },
            settleAction: { true },
            postObservation: {
                ObservationResult(
                    observationId: "obs_diff_1",
                    target: target,
                    capturedAt: 1.0,
                    mode: .ax,
                    tree: nil,
                    frame: nil
                )
            },
            postScreenshot: { preferredObsId in
                #expect(preferredObsId == "obs_diff_1")
                let obsId = preferredObsId ?? "obs_fallback_1"
                capture.cacheFrame(RecordedFrameMetadata(
                    observationId: obsId,
                    frameId: "f_m3_1",
                    target: nil,
                    geometry: geom,
                    captureBounds: Rect(x: 0, y: 0, width: 1440, height: 900),
                    capturedAt: 1.0
                ))
                let raw = InlineScreenshot(
                    observationId: obsId,
                    frameId: "f_m3_1",
                    mimeType: "image/jpeg",
                    imageBase64: "AAA=",
                    width: 1440,
                    height: 900,
                    geometry: geom,
                    sha256: "sha_identical_m3"
                )
                return input.resolveInlineScreenshot(
                    lease: lease,
                    scopeKey: scopeKey,
                    captured: raw,
                    preferredObservationId: preferredObsId
                )
            }
        )
        let receipt1 = finish1.receipt
        #expect(receipt1.newObservationId == "obs_diff_1")
        #expect(receipt1.frameId == "f_m3_1")
        #expect(receipt1.screenshot != nil)
        #expect(receipt1.screenshotUnchanged == false)
        let pt1 = try input.resolveDesktopPoint(
            observationId: try #require(receipt1.newObservationId),
            frameId: try #require(receipt1.frameId),
            x: 240,
            y: 180,
            expectedTarget: target,
            lease: lease
        )
        #expect(abs(pt1.desktopPoint.x - 240.0) <= 1.0 && abs(pt1.desktopPoint.y - 180.0) <= 1.0)

        // Step 2: Unchanged dedup hit while AX diff mints a fresh "obs_diff_2" -> must alias ("obs_diff_2", "f_m3_1")!
        let finish2 = try await leaseMgr.finishAction(
            context: ctx,
            action: action,
            started: Date(),
            resolvedPoint: nil,
            targetRef: nil,
            settle: .none,
            feedback: { nil },
            settleAction: { false },
            postObservation: {
                ObservationResult(
                    observationId: "obs_diff_2",
                    target: target,
                    capturedAt: 2.0,
                    mode: .ax,
                    tree: nil,
                    frame: nil
                )
            },
            postScreenshot: { preferredObsId in
                #expect(preferredObsId == "obs_diff_2")
                let obsId = preferredObsId ?? "obs_fallback_2"
                capture.cacheFrame(RecordedFrameMetadata(
                    observationId: obsId,
                    frameId: "f_m3_2",
                    target: nil,
                    geometry: geom,
                    captureBounds: Rect(x: 0, y: 0, width: 1440, height: 900),
                    capturedAt: 2.0
                ))
                let raw = InlineScreenshot(
                    observationId: obsId,
                    frameId: "f_m3_2",
                    mimeType: "image/jpeg",
                    imageBase64: "AAA=",
                    width: 1440,
                    height: 900,
                    geometry: geom,
                    sha256: "sha_identical_m3"
                )
                return input.resolveInlineScreenshot(
                    lease: lease,
                    scopeKey: scopeKey,
                    captured: raw,
                    preferredObservationId: preferredObsId
                )
            }
        )
        let receipt2 = finish2.receipt
        #expect(receipt2.newObservationId == "obs_diff_2")
        #expect(receipt2.frameId == "f_m3_1")
        #expect(receipt2.screenshot == nil)
        #expect(receipt2.screenshotUnchanged == true)
        // Pointer resolution using receipt2's (new_observation_id, frame_id) MUST succeed (no 409 stale_observation)!
        let pt2 = try input.resolveDesktopPoint(
            observationId: try #require(receipt2.newObservationId),
            frameId: try #require(receipt2.frameId),
            x: 320,
            y: 260,
            expectedTarget: target,
            lease: lease
        )
        #expect(abs(pt2.desktopPoint.x - 320.0) <= 1.0 && abs(pt2.desktopPoint.y - 260.0) <= 1.0)
        // Original ("obs_diff_1", "f_m3_1") must remain cached too.
        #expect(capture.lookupFrame(observationId: "obs_diff_1", frameId: "f_m3_1") != nil)
    }

    @Test("Active-lease thinking TTL is 30s, pasteboard restore grace is 200ms, and lease acquire immediately shows .thinking cursor with cursorIntent")
    func leaseAcquireImmediateThinkingCursorAndConstants() async throws {
        #expect(AgentCursorOverlay.activeLeaseThinkingTTLMs == 30_000)
        #expect(InputEngine.pasteboardRestoreGraceMs == 200)

        let tmpDir = FileManager.default.temporaryDirectory
            .appendingPathComponent("lop-lease-cursor-t0-\(UUID().uuidString.lowercased())")
        try FileManager.default.createDirectory(at: tmpDir, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: tmpDir) }

        let delegate = CompanionAppDelegate(
            options: CompanionLaunchOptions(
                configDirOverride: tmpDir.path,
                controlKeyOverride: "ctrl-t0",
                disableHotkey: true,
                isHeadless: true
            )
        )

        // 1. Desktop input lease acquire with cursorIntent immediately shows `.thinking` at t = 0 with that label and a finite point.
        let acquireCtx = AuthenticatedRequestContext(
            requestId: "req-t0-1",
            invocationSource: .directUI,
            sessionId: "sess-t0",
            turnId: "turn-t0",
            workerId: nil,
            leaseId: nil,
            hasValidControlKey: true,
            cursorIntent: "Opening Steam",
            cursorScope: .desktop
        )
        let lease = try #require(try await delegate.handleLease(
            context: acquireCtx,
            params: LeaseParams(operation: .acquire, mode: .input, target: Target(appId: "com.example.NotRunning"), ttlSeconds: 30)
        ).lease)
        let snap = try #require(delegate.leaseCursorSnapshotForTesting(leaseId: lease.leaseId))
        #expect(snap.visible == true)
        #expect(snap.mode == .thinking)
        #expect(snap.label == "Opening Steam")
        #expect(snap.cgPoint != nil)

        // Release clears cursor cleanly.
        _ = try await delegate.handleLease(
            context: AuthenticatedRequestContext(
                requestId: "req-t0-rel",
                invocationSource: .directUI,
                sessionId: "sess-t0",
                turnId: "turn-t0",
                workerId: nil,
                leaseId: lease.leaseId,
                hasValidControlKey: true,
                cursorScope: .desktop
            ),
            params: LeaseParams(operation: .release)
        )

        // 2. Desktop input lease acquire without cursorIntent falls back to localized "cursor.thinking".
        let defaultCtx = AuthenticatedRequestContext(
            requestId: "req-t0-2",
            invocationSource: .directUI,
            sessionId: "sess-t0",
            turnId: "turn-t0-2",
            workerId: nil,
            leaseId: nil,
            hasValidControlKey: true,
            cursorScope: .desktop
        )
        let lease2 = try #require(try await delegate.handleLease(
            context: defaultCtx,
            params: LeaseParams(operation: .acquire, mode: .input, target: Target(appId: "com.example.NotRunning"), ttlSeconds: 30)
        ).lease)
        let snap2 = try #require(delegate.leaseCursorSnapshotForTesting(leaseId: lease2.leaseId))
        #expect(snap2.visible == true)
        #expect(snap2.mode == .thinking)
        #expect(snap2.label == L10n.t("cursor.thinking"))
        #expect(snap2.cgPoint != nil)

        _ = try await delegate.handleLease(
            context: AuthenticatedRequestContext(
                requestId: "req-t0-rel2",
                invocationSource: .directUI,
                sessionId: "sess-t0",
                turnId: "turn-t0-2",
                workerId: nil,
                leaseId: lease2.leaseId,
                hasValidControlKey: true,
                cursorScope: .desktop
            ),
            params: LeaseParams(operation: .release)
        )
    }
}
