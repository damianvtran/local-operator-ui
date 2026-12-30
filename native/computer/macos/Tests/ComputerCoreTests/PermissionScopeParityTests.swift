import ApplicationServices
import CoreGraphics
import Foundation
import Testing
@testable import ComputerCore
@testable import LocalOperatorComputer

/// macOS permission-scope parity (Skydive deconstruction):
/// - explicit Screen Recording usage string + request
/// - macOS 27 "Device Control and Data Access" (all-applications Accessibility grant)
/// - post-event preflight with an actionable message
/// - `input` now reports real Input Monitoring instead of aliasing Accessibility
@Suite("Permission scope parity")
struct PermissionScopeParityTests {
    private func version(_ major: Int, _ minor: Int, _ patch: Int = 0) -> OperatingSystemVersion {
        OperatingSystemVersion(majorVersion: major, minorVersion: minor, patchVersion: patch)
    }

    // MARK: - macOS 27.3 "Device Control and Data Access" policy

    @Test("Only macOS 27.3+ requires the all-applications Accessibility grant")
    func allApplicationsGateBounds() {
        #expect(DesktopInputPolicy.requiresAllApplications(version(14, 0)) == false)
        #expect(DesktopInputPolicy.requiresAllApplications(version(26, 5)) == false)
        #expect(DesktopInputPolicy.requiresAllApplications(version(27, 0)) == false)
        #expect(DesktopInputPolicy.requiresAllApplications(version(27, 2)) == false)
        #expect(DesktopInputPolicy.requiresAllApplications(version(27, 3)) == true)
        #expect(DesktopInputPolicy.requiresAllApplications(version(27, 4)) == true)
        #expect(DesktopInputPolicy.requiresAllApplications(version(28, 0)) == true)
    }

    @Test("Device Control grant mirrors Accessibility before 27.3 and requires the all-applications grant from 27.3")
    func deviceControlGrantMatrix() {
        let cases: [OperatingSystemVersion] = [version(26, 4), version(27, 0), version(27, 2)]
        for v in cases {
            #expect(DesktopInputPolicy.deviceControlGranted(.denied, version: v) == false)
            #expect(DesktopInputPolicy.deviceControlGranted(.trusted, version: v) == true)
            #expect(DesktopInputPolicy.deviceControlGranted(.allApplications, version: v) == true)
        }
        for v in [version(27, 3), version(27, 4), version(28, 0)] {
            #expect(DesktopInputPolicy.deviceControlGranted(.denied, version: v) == false)
            #expect(DesktopInputPolicy.deviceControlGranted(.trusted, version: v) == false)
            #expect(DesktopInputPolicy.deviceControlGranted(.allApplications, version: v) == true)
        }
    }

    @Test("Synthetic input preflight reports the exact blocking grant")
    func desktopInputBlockMatrix() {
        // Before 27.3 a plain Accessibility trust is enough; post-event still gates.
        #expect(DesktopInputPolicy.desktopInputBlock(trust: .denied, postEventAccess: true, version: version(26, 4)) == .accessibilityRequired)
        #expect(DesktopInputPolicy.desktopInputBlock(trust: .trusted, postEventAccess: true, version: version(26, 4)) == nil)
        #expect(DesktopInputPolicy.desktopInputBlock(trust: .trusted, postEventAccess: false, version: version(26, 4)) == .postEventBlocked)
        #expect(DesktopInputPolicy.desktopInputBlock(trust: .allApplications, postEventAccess: false, version: version(26, 4)) == .postEventBlocked)

        // macOS 27.3+: a per-target Accessibility grant without the all-applications grant blocks input.
        #expect(DesktopInputPolicy.desktopInputBlock(trust: .denied, postEventAccess: true, version: version(27, 3)) == .accessibilityRequired)
        #expect(DesktopInputPolicy.desktopInputBlock(trust: .trusted, postEventAccess: true, version: version(27, 3)) == .deviceControlRequired)
        #expect(DesktopInputPolicy.desktopInputBlock(trust: .trusted, postEventAccess: false, version: version(27, 3)) == .deviceControlRequired)
        #expect(DesktopInputPolicy.desktopInputBlock(trust: .allApplications, postEventAccess: true, version: version(27, 3)) == nil)
        #expect(DesktopInputPolicy.desktopInputBlock(trust: .allApplications, postEventAccess: false, version: version(27, 3)) == .postEventBlocked)
        #expect(DesktopInputPolicy.desktopInputBlock(trust: .allApplications, postEventAccess: nil, version: version(27, 3)) == nil)

        // On 27.3 the missing Device Control grant is reported even when post-event is unknown.
        #expect(DesktopInputPolicy.desktopInputBlock(trust: .trusted, postEventAccess: nil, version: version(27, 3)) == .deviceControlRequired)
    }

    @Test("Desktop-input grants gate only actions that synthesise desktop input")
    func actionClassGating() {
        let synthesising: [ComputerAction] = [
            .click(observationId: nil, frameId: nil, x: 1, y: 2, button: .left, modifiers: []),
            .doubleClick(observationId: nil, frameId: nil, x: 1, y: 2, button: .left, modifiers: []),
            .tripleClick(observationId: nil, frameId: nil, x: 1, y: 2, button: .left, modifiers: []),
            .hover(observationId: nil, frameId: nil, x: 1, y: 2),
            .mouseDown(observationId: nil, frameId: nil, x: 1, y: 2, button: .left, modifiers: []),
            .mouseUp(observationId: nil, frameId: nil, x: 1, y: 2, button: .left, modifiers: []),
            .drag(observationId: nil, frameId: nil, startX: 1, startY: 2, endX: 3, endY: 4, button: .left, durationMs: 100, modifiers: []),
            .scroll(observationId: nil, frameId: nil, x: 1, y: 2, deltaX: 0, deltaY: 5, modifiers: []),
            .type(observationId: nil, text: "hi"),
            .key(observationId: nil, keys: ["return"]),
            .pasteText(observationId: "o1", text: "hi", keys: [], clipboardPolicy: "restore"),
        ]
        for action in synthesising {
            #expect(DesktopInputPolicy.inputRequirement(for: action) == .desktopInput, "\(action.kind)")
        }
        #expect(DesktopInputPolicy.inputRequirement(for: .axAction(observationId: "o1", ref: "e1", axOp: .press, value: nil)) == .accessibilityOnly)
        #expect(DesktopInputPolicy.inputRequirement(for: .wait(observationId: "o1", durationMs: 10)) == .none)
        #expect(DesktopInputPolicy.inputRequirement(for: .waitUntil(observationId: "o1", until: .axChange, match: nil, timeoutMs: 100)) == .none)

        // Observation-only actions never gate (background leases admit only wait/wait_until/ax_action).
        #expect(DesktopInputPolicy.desktopInputBlock(trust: .denied, postEventAccess: false, version: version(27, 3), requirement: .none) == nil)
        #expect(DesktopInputPolicy.desktopInputBlock(trust: .denied, postEventAccess: false, version: version(26, 4), requirement: .none) == nil)
        // AX-only actions need any Accessibility trust, never the all-applications grant or post-event.
        #expect(DesktopInputPolicy.desktopInputBlock(trust: .denied, postEventAccess: false, version: version(27, 3), requirement: .accessibilityOnly) == .accessibilityRequired)
        #expect(DesktopInputPolicy.desktopInputBlock(trust: .trusted, postEventAccess: false, version: version(27, 3), requirement: .accessibilityOnly) == nil)
        #expect(DesktopInputPolicy.desktopInputBlock(trust: .allApplications, postEventAccess: false, version: version(27, 3), requirement: .accessibilityOnly) == nil)
        #expect(DesktopInputPolicy.desktopInputBlock(trust: .trusted, postEventAccess: false, version: version(26, 4), requirement: .accessibilityOnly) == nil)
    }

    @Test("System Settings deep link follows the macOS 27.3 pane anchor")
    func controlPaneDeepLink() {
        #expect(DesktopInputPolicy.controlPaneAnchor(version(26, 4)) == "privacy-accessibility")
        #expect(DesktopInputPolicy.controlPaneAnchor(version(27, 0)) == "privacy-accessibility")
        #expect(DesktopInputPolicy.controlPaneAnchor(version(27, 3)) == "privacy-autonomous-control")
        #expect(DesktopInputPolicy.controlPaneAnchor(version(28, 0)) == "privacy-autonomous-control")
        #expect(DesktopInputPolicy.controlPaneName(version(26, 4)) == "Accessibility")
        #expect(DesktopInputPolicy.controlPaneName(version(27, 0)) == "Device Control and Data Access")
        #expect(DesktopInputPolicy.controlPaneName(version(27, 3)) == "Device Control and Data Access")

        #expect(DesktopInputPolicy.controlPaneURL(version(27, 0)) == DesktopInputPolicy.legacyAccessibilityURL)
        #expect(DesktopInputPolicy.controlPaneURL(version(26, 4)) == DesktopInputPolicy.legacyAccessibilityURL)
        let modern = DesktopInputPolicy.controlPaneURL(version(27, 3)).absoluteString
        #expect(modern.contains("com.apple.settings.PrivacySecurity.extension"))
        #expect(modern.hasSuffix("privacy-autonomous-control"))
    }

    // MARK: - Actionable errors

    @Test("Blocked synthetic input maps to actionable, non-generic errors")
    func actionableInputErrors() throws {
        let accessibilityOld = InputEngine.desktopInputError(for: .accessibilityRequired, version: version(26, 4))
        #expect(accessibilityOld.httpStatus == 403)
        #expect(accessibilityOld.code == "permission_denied")
        #expect(accessibilityOld.details["permission"] == .string("accessibility"))
        #expect(accessibilityOld.message == "Accessibility permission is required to send desktop input.")
        let accessibilityNew = InputEngine.desktopInputError(for: .accessibilityRequired, version: version(27, 3))
        #expect(accessibilityNew.message.contains("Device Control and Data Access"))
        #expect(!accessibilityNew.message.contains("Accessibility"))

        let deviceControl = InputEngine.desktopInputError(for: .deviceControlRequired, version: version(27, 3))
        #expect(deviceControl.httpStatus == 403)
        #expect(deviceControl.code == "permission_denied")
        #expect(deviceControl.details["permission"] == .string("device_control"))
        #expect(deviceControl.message.contains("Device Control and Data Access"))
        #expect(deviceControl.message.contains("System Settings"))

        let postEventOld = InputEngine.desktopInputError(for: .postEventBlocked, version: version(26, 4))
        #expect(postEventOld.httpStatus == 403)
        #expect(postEventOld.code == "permission_denied")
        #expect(postEventOld.message.contains("macOS is blocking keyboard and mouse events"))
        #expect(postEventOld.message.contains("Privacy & Security → Accessibility, then try again."))
        #expect(postEventOld.details["reason"] == .string("post_event_blocked"))
        let postEventNew = InputEngine.desktopInputError(for: .postEventBlocked, version: version(27, 3))
        #expect(postEventNew.message.contains("Privacy & Security → Device Control and Data Access, then try again."))
        #expect(!postEventNew.message.contains("Accessibility"))
    }

    // MARK: - Runtime probes

    @Test("Runtime AX trust probe stays consistent with AXIsProcessTrusted and never prompts")
    func axTrustProbeIsConsistent() {
        let trust = SystemPermissionProbe.accessibilityTrust()
        if AXIsProcessTrusted() {
            #expect(trust == .trusted || trust == .allApplications)
        } else {
            #expect(trust == .denied)
        }
        // The macOS 27 SPI must be resolvable on this host; the value "*" is the
        // all-applications sentinel the reference desktop app passes.
        if ProcessInfo.processInfo.operatingSystemVersion.majorVersion >= 27 {
            let options = SystemPermissionProbe.allApplicationsTrustOptions() as? [String: String]
            #expect(options?["AXTrustedCheckOptionTargetBundleIdentifier"] == "*")
        }
    }

    @Test("Non-blocking probe cache returns seeded values and refreshes in the background")
    func cachedProbeBehavior() async throws {
        let lock = NSLock()
        nonisolated(unsafe) var calls = 0
        let probe = CachedPermissionProbe(label: "test", ttl: 60) {
            lock.withLock { calls += 1 }
            return true
        }
        #expect(probe.value() == nil, "An unseeded probe must not block the caller")
        // Wait for the scheduled background refresh.
        var settled: Bool?
        for _ in 0..<200 {
            settled = probe.value()
            if settled == true { break }
            try await Task.sleep(nanoseconds: 10_000_000)
        }
        #expect(settled == true)
        #expect(lock.withLock { calls } == 1)

        // A fresh cached value is served without another probe round-trip.
        #expect(probe.value() == true)
        #expect(lock.withLock { calls } == 1)

        // A stale value is served immediately, then refreshed in the background.
        let stale = CachedPermissionProbe(label: "test-stale", ttl: 1) {
            lock.withLock { calls += 1 }
            return false
        }
        stale.seed(true, at: ProcessInfo.processInfo.systemUptime - 10)
        #expect(stale.value() == true, "Stale reads must not block on the slow TCC probe")
        var refreshed: Bool?
        for _ in 0..<200 {
            refreshed = stale.value()
            if refreshed == false { break }
            try await Task.sleep(nanoseconds: 10_000_000)
        }
        #expect(refreshed == false)
    }

    // MARK: - Wire contract

    @Test("PermissionsStatus carries device_control and keeps older payloads decodable")
    func permissionsStatusContract() throws {
        #expect(PermissionKind.deviceControl.rawValue == "device_control")
        #expect(PermissionKind.input.rawValue == "input")
        #expect(Set(PermissionKind.allCases) == [.accessibility, .screenRecording, .microphone, .input, .deviceControl])

        let status = PermissionsStatus(
            accessibility: .granted,
            screenRecording: .denied,
            microphone: .notDetermined,
            input: .granted,
            deviceControl: .denied
        )
        #expect(status.state(for: .deviceControl) == .denied)
        #expect(status.state(for: .input) == .granted)

        let json = try JSONEncoder().encode(status)
        let object = try #require(JSONSerialization.jsonObject(with: json) as? [String: String])
        #expect(object["device_control"] == "denied")
        #expect(object["input"] == "granted")
        #expect(object["screen_recording"] == "denied")

        // The memberwise default keeps older call sites (and partial snapshots) compiling.
        let legacy = PermissionsStatus(
            accessibility: .granted,
            screenRecording: .granted,
            microphone: .notDetermined,
            input: .granted
        )
        #expect(legacy.deviceControl == .unknown)

        // A payload from an older companion without `device_control` still decodes as `.unknown`.
        let payload = #"{"accessibility":"granted","screen_recording":"granted","microphone":"granted","input":"granted"}"#
        let decoded = try JSONDecoder().decode(PermissionsStatus.self, from: Data(payload.utf8))
        #expect(decoded.accessibility == .granted)
        #expect(decoded.deviceControl == .unknown)
        #expect(decoded.state(for: .deviceControl) == .unknown)
    }

    // MARK: - Onboarding + Info.plist

    @Test("Onboarding exposes honest Device Control and Input Monitoring steps")
    func onboardingSteps() throws {
        #expect(OnboardingStep.deviceControl.rawValue == "device_control")
        #expect(OnboardingStep.input.rawValue == "input")
        #expect(PermissionCoordinator.permissionKind(for: .deviceControl) == .deviceControl)
        #expect(PermissionCoordinator.permissionKind(for: .input) == .input)
        #expect(PermissionCoordinator.permissionKind(for: .accessibility) == .accessibility)
        #expect(PermissionCoordinator.permissionKind(for: .screenRecording) == .screenRecording)
        #expect(PermissionCoordinator.permissionKind(for: .microphone) == .microphone)

        let deviceTitle = SystemSettingsAccessoryContentView.title(for: .deviceControl)
        let inputTitle = SystemSettingsAccessoryContentView.title(for: .input)
        #expect(deviceTitle == SystemSettingsAccessoryContentView.controlPaneTitle(), "pre-27 and 27+ follow the macOS pane name")
        #expect(!deviceTitle.isEmpty && inputTitle != deviceTitle)
        #expect(!SystemSettingsAccessoryContentView.explanation(for: .deviceControl).isEmpty)
        #expect(!SystemSettingsAccessoryContentView.explanation(for: .input).isEmpty)
        #expect(SystemSettingsAccessoryContentView.title(for: .accessibility) == SystemSettingsAccessoryContentView.controlPaneTitle())
    }

    @Test("Guide instructions and deep links cover Device Control and Input Monitoring")
    func guideInstructionsAndLinks() {
        let resources = URL(fileURLWithPath: #filePath)
            .deletingLastPathComponent().deletingLastPathComponent().deletingLastPathComponent()
        let table = NSDictionary(contentsOf: resources.appendingPathComponent("Resources/en.lproj/Localizable.strings")) as? [String: String]
        for key in ["perm.guide.input", "perm.body.device_control", "perm.body.input", "perm.title.input"] {
            let value = table?[key]
            #expect(value?.isEmpty == false, "Missing English copy for \(key)")
        }

        #expect(PermissionCoordinator.instructions(for: .input, state: .denied) == L10n.t("perm.guide.input"))
        // Accessibility and Device Control share one pane and one guide string (the pane name
        // comes from `controlPaneTitle()`, localized by the %@ format in `perm.guide.accessibility`).
        let dcGuide = PermissionCoordinator.instructions(for: .deviceControl, state: .denied)
        #expect(dcGuide == PermissionCoordinator.instructions(for: .accessibility, state: .denied))
        #expect(dcGuide != PermissionCoordinator.instructions(for: .deviceControl, state: .granted))
        #expect(dcGuide != PermissionCoordinator.instructions(for: .screenRecording, state: .denied))
        #expect(table?["perm.guide.accessibility"]?.contains("%@") == true)
        #expect(PermissionCoordinator.instructions(for: .deviceControl, state: .granted) == L10n.t("perm.guide.granted"))

        let inputURL = PermissionCoordinator.deepLinkURL(for: .input)?.absoluteString ?? ""
        #expect(inputURL.hasSuffix("Privacy_ListenEvent"))
        let dcURL = PermissionCoordinator.deepLinkURL(for: .deviceControl)?.absoluteString ?? ""
        let axURL = PermissionCoordinator.deepLinkURL(for: .accessibility)?.absoluteString ?? ""
        #expect(!dcURL.isEmpty && dcURL == axURL, "Accessibility and Device Control share one pane")
        #expect(dcURL == DesktopInputPolicy.controlPaneURL(ProcessInfo.processInfo.operatingSystemVersion).absoluteString)
    }

    @Test("Info.plist template declares the Screen Recording usage string")
    func screenCaptureUsageDescription() throws {
        let resources = URL(fileURLWithPath: #filePath)
            .deletingLastPathComponent().deletingLastPathComponent().deletingLastPathComponent()
        let data = try Data(contentsOf: resources.appendingPathComponent("Resources/Info.plist.template"))
        let plist = try #require(try PropertyListSerialization.propertyList(from: data, format: nil) as? [String: Any])
        let usage = try #require(plist["NSScreenCaptureUsageDescription"] as? String)
        #expect(!usage.isEmpty)
        #expect(plist["CFBundleIdentifier"] as? String == "com.local-operator.computer")
    }
}
