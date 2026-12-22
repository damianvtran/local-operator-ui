import Foundation
import Testing
@testable import ComputerCore

@Suite("Multi-instance window PID resolution and app listing")
struct WindowPIDResolverTests {
    @Test("Single-instance resolution handles nil, empty, and matching window_id")
    func singleInstanceResolution() {
        let candidates: [(pid: pid_t, bundleId: String, isActive: Bool)] = [
            (pid: 1001, bundleId: "com.local-operator", isActive: false),
            (pid: 2002, bundleId: "com.apple.TextEdit", isActive: true),
        ]
        let owners: [String: pid_t] = [
            "410": 1001,
            "520": 2002,
        ]

        #expect(
            WindowPIDResolver.resolveTargetPID(
                bundleId: "com.local-operator",
                windowId: nil,
                runningCandidates: candidates,
                windowOwners: owners
            ) == 1001
        )
        #expect(
            WindowPIDResolver.resolveTargetPID(
                bundleId: "com.local-operator",
                windowId: "",
                runningCandidates: candidates,
                windowOwners: owners
            ) == 1001
        )
        #expect(
            WindowPIDResolver.resolveTargetPID(
                bundleId: "com.local-operator",
                windowId: "410",
                runningCandidates: candidates,
                windowOwners: owners
            ) == 1001
        )
        #expect(
            WindowPIDResolver.resolveTargetPID(
                bundleId: "com.example.NotRunning",
                windowId: nil,
                runningCandidates: candidates,
                windowOwners: owners
            ) == nil
        )
        #expect(
            WindowPIDResolver.resolveTargetPID(
                bundleId: "",
                windowId: nil,
                runningCandidates: candidates,
                windowOwners: owners
            ) == nil
        )
    }

    @Test("Multi-instance resolution targets the exact PID owning window_id, never first PID")
    func multiInstanceResolution() {
        let candidates: [(pid: pid_t, bundleId: String, isActive: Bool)] = [
            (pid: 1001, bundleId: "com.local-operator", isActive: true),
            (pid: 2002, bundleId: "com.local-operator", isActive: false),
        ]
        let owners: [String: pid_t] = [
            "100": 1001,
            "200": 2002,
        ]

        // Explicitly targeting PID #2's window MUST resolve to PID #2 even when PID #1 is first and active.
        #expect(
            WindowPIDResolver.resolveTargetPID(
                bundleId: "com.local-operator",
                windowId: "200",
                runningCandidates: candidates,
                windowOwners: owners
            ) == 2002
        )
        #expect(
            WindowPIDResolver.resolveTargetPID(
                bundleId: "com.local-operator",
                windowId: "100",
                runningCandidates: candidates,
                windowOwners: owners
            ) == 1001
        )
    }

    @Test("Unpinned multi-instance resolution prefers active candidate, else first matching candidate")
    func unpinnedMultiInstancePrefersActive() {
        let activeSecond: [(pid: pid_t, bundleId: String, isActive: Bool)] = [
            (pid: 1001, bundleId: "com.local-operator", isActive: false),
            (pid: 2002, bundleId: "com.local-operator", isActive: true),
            (pid: 3003, bundleId: "com.local-operator", isActive: false),
        ]
        #expect(
            WindowPIDResolver.resolveTargetPID(
                bundleId: "com.local-operator",
                windowId: nil,
                runningCandidates: activeSecond,
                windowOwners: [:]
            ) == 2002
        )
        #expect(
            WindowPIDResolver.resolveTargetPID(
                bundleId: "com.local-operator",
                windowId: "",
                runningCandidates: activeSecond,
                windowOwners: [:]
            ) == 2002
        )

        let noneActive: [(pid: pid_t, bundleId: String, isActive: Bool)] = [
            (pid: 1001, bundleId: "com.local-operator", isActive: false),
            (pid: 2002, bundleId: "com.local-operator", isActive: false),
        ]
        #expect(
            WindowPIDResolver.resolveTargetPID(
                bundleId: "com.local-operator",
                windowId: nil,
                runningCandidates: noneActive,
                windowOwners: [:]
            ) == 1001
        )
    }

    @Test("Cross-bundle window_id anti-spoofing fails closed instead of falling back to PID #1")
    func crossBundleAntiSpoofing() {
        let singleInstance: [(pid: pid_t, bundleId: String, isActive: Bool)] = [
            (pid: 1001, bundleId: "com.local-operator", isActive: true),
            (pid: 3003, bundleId: "com.apple.TextEdit", isActive: false),
        ]
        let multiInstance: [(pid: pid_t, bundleId: String, isActive: Bool)] = [
            (pid: 1001, bundleId: "com.local-operator", isActive: true),
            (pid: 2002, bundleId: "com.local-operator", isActive: false),
            (pid: 3003, bundleId: "com.apple.TextEdit", isActive: false),
        ]
        let owners: [String: pid_t] = [
            "100": 1001,
            "200": 2002,
            "555": 3003, // Owned by com.apple.TextEdit
            "777": 9999, // Owned by an unlisted/exited PID
        ]

        #expect(
            WindowPIDResolver.resolveTargetPID(
                bundleId: "com.local-operator",
                windowId: "555",
                runningCandidates: singleInstance,
                windowOwners: owners
            ) == nil
        )
        #expect(
            WindowPIDResolver.resolveTargetPID(
                bundleId: "com.local-operator",
                windowId: "555",
                runningCandidates: multiInstance,
                windowOwners: owners
            ) == nil
        )
        #expect(
            WindowPIDResolver.resolveTargetPID(
                bundleId: "com.local-operator",
                windowId: "777",
                runningCandidates: multiInstance,
                windowOwners: owners
            ) == nil
        )
    }

    @Test("Unknown window_id fails closed across multiple (and single) matching PIDs")
    func unknownWindowIDFailsClosed() {
        let multiCandidates: [(pid: pid_t, bundleId: String, isActive: Bool)] = [
            (pid: 1001, bundleId: "com.local-operator", isActive: true),
            (pid: 2002, bundleId: "com.local-operator", isActive: false),
        ]
        let singleCandidate: [(pid: pid_t, bundleId: String, isActive: Bool)] = [
            (pid: 1001, bundleId: "com.local-operator", isActive: true),
        ]
        let owners: [String: pid_t] = [
            "100": 1001,
            "200": 2002,
        ]

        #expect(
            WindowPIDResolver.resolveTargetPID(
                bundleId: "com.local-operator",
                windowId: "99999",
                runningCandidates: multiCandidates,
                windowOwners: owners
            ) == nil
        )
        #expect(
            WindowPIDResolver.resolveTargetPID(
                bundleId: "com.local-operator",
                windowId: "   ",
                runningCandidates: multiCandidates,
                windowOwners: owners
            ) == nil
        )
        #expect(
            WindowPIDResolver.resolveTargetPID(
                bundleId: "com.local-operator",
                windowId: "99999",
                runningCandidates: singleCandidate,
                windowOwners: owners
            ) == nil
        )
    }

    @Test("Accessory apps with visible Layer-0 windows are listed while windowless accessory apps stay excluded")
    func accessoryAppListingPolicy() {
        let candidates: [WindowPIDResolver.ListedAppCandidate] = [
            // Live regular app with a visible window.
            .init(pid: 1001, bundleId: "com.local-operator", isRegularActivationPolicy: true),
            // Isolated `--window-mode=inactive` accessory app with a visible Layer-0 window.
            .init(pid: 2002, bundleId: "com.local-operator", isRegularActivationPolicy: false),
            // Windowless accessory daemon/menubar helper (must remain excluded).
            .init(pid: 3003, bundleId: "com.example.WindowlessAccessory", isRegularActivationPolicy: false),
            // Regular app with 0 currently visible windows (must remain included).
            .init(pid: 4004, bundleId: "com.apple.TextEdit", isRegularActivationPolicy: true),
            // Companion's own bundle and hotkey helper must stay excluded even with visible windows.
            .init(pid: 5005, bundleId: ComputerProtocol.bundleID, isRegularActivationPolicy: false),
            .init(pid: 6006, bundleId: "com.local-operator.computer.hotkey-helper", isRegularActivationPolicy: false),
            // Nil / empty bundle IDs must stay excluded even with visible windows.
            .init(pid: 7007, bundleId: nil, isRegularActivationPolicy: false),
            .init(pid: 8008, bundleId: "", isRegularActivationPolicy: false),
            // Terminated regular app must stay excluded.
            .init(pid: 9009, bundleId: "com.example.Exiting", isRegularActivationPolicy: true, isTerminated: true),
        ]

        let visibleWindowPIDs: Set<pid_t> = [1001, 2002, 5005, 6006, 7007, 8008, 9009]
        let listed = WindowPIDResolver.filterListedApps(candidates, visibleWindowPIDs: visibleWindowPIDs)

        #expect(listed.map(\.pid) == [1001, 2002, 4004])
        #expect(
            WindowPIDResolver.shouldListApp(
                bundleId: "com.local-operator",
                isRegularActivationPolicy: false,
                hasVisibleWindows: true
            ) == true
        )
        #expect(
            WindowPIDResolver.shouldListApp(
                bundleId: "com.example.WindowlessAccessory",
                isRegularActivationPolicy: false,
                hasVisibleWindows: false
            ) == false
        )
    }

    @Test("effectiveBundleId maps unbundled GUI binaries deterministically and fails closed on security binaries")
    func effectiveBundleIdMappingAndSecurityDenylist() {
        // Bundled apps pass through unchanged.
        #expect(
            WindowPIDResolver.effectiveBundleId(
                bundleId: "com.valvesoftware.steam",
                executableName: "steam_osx"
            ) == "com.valvesoftware.steam"
        )
        #expect(
            WindowPIDResolver.effectiveBundleId(
                bundleId: "com.apple.Safari",
                executableName: nil
            ) == "com.apple.Safari"
        )

        // Wine / CrossOver / raw GUI binaries resolve to deterministic `unbundled.<sanitized>`.
        #expect(
            WindowPIDResolver.effectiveBundleId(bundleId: nil, executableName: "wineloader")
                == "unbundled.wineloader"
        )
        #expect(
            WindowPIDResolver.effectiveBundleId(bundleId: "", executableName: "wine64-preloader")
                == "unbundled.wine64-preloader"
        )
        #expect(
            WindowPIDResolver.effectiveBundleId(bundleId: nil, executableName: "/opt/wine/bin/wine-preloader")
                == "unbundled.wine-preloader"
        )
        #expect(
            WindowPIDResolver.effectiveBundleId(bundleId: nil, executableName: "My Game (x64)! v1..2")
                == "unbundled.my-game-x64-v1.2"
        )

        // Length cap at 64 sanitized characters.
        let longName = String(repeating: "a", count: 100)
        let capped = WindowPIDResolver.effectiveBundleId(bundleId: nil, executableName: longName)
        #expect(capped == "unbundled." + String(repeating: "a", count: 64))

        // Empty / punctuation-only executable names fail closed.
        #expect(WindowPIDResolver.effectiveBundleId(bundleId: nil, executableName: nil) == nil)
        #expect(WindowPIDResolver.effectiveBundleId(bundleId: nil, executableName: "   ") == nil)
        #expect(WindowPIDResolver.effectiveBundleId(bundleId: nil, executableName: "!!!---...") == nil)

        // Security, credential, and companion binaries MUST fail closed.
        for denied in [
            "SecurityAgent",
            "securityagent",
            "coreautha",
            "UserNotificationCenter",
            "loginwindow",
            "LocalOperatorComputer",
            "LocalOperatorHotkeyHelper",
            "Keychain Access",
            "keychain",
            "1Password",
            "1Password 7",
            "Bitwarden",
            "KeePassXC",
            "LastPass",
            "Dashlane",
            "authd",
            "/System/Library/Frameworks/Security.framework/Versions/A/MachServices/SecurityAgent.bundle/Contents/MacOS/SecurityAgent",
        ] {
            #expect(
                WindowPIDResolver.effectiveBundleId(bundleId: nil, executableName: denied) == nil,
                "Expected fail-closed nil for denied executable '\(denied)'"
            )
            #expect(WindowPIDResolver.isDeniedUnbundledExecutable(denied) == true)
        }
    }

    @Test("Visible-window unbundled Wine processes are listed while windowless daemons and security binaries stay excluded")
    func unbundledProcessListingPolicy() {
        let candidates: [WindowPIDResolver.ListedAppCandidate] = [
            // Visible-window unbundled Wine game process -> MUST be listed.
            .init(pid: 1101, bundleId: nil, executableName: "wineloader", isRegularActivationPolicy: false),
            .init(pid: 1102, bundleId: "", executableName: "wine64-preloader", isRegularActivationPolicy: false),
            // Windowless unbundled background daemon -> MUST stay excluded.
            .init(pid: 1103, bundleId: nil, executableName: "wineloader", isRegularActivationPolicy: false),
            .init(pid: 1104, bundleId: nil, executableName: "background_daemon", isRegularActivationPolicy: false),
            // Protected security/companion unbundled binaries -> MUST stay excluded even with visible windows.
            .init(pid: 1105, bundleId: nil, executableName: "SecurityAgent", isRegularActivationPolicy: true),
            .init(pid: 1106, bundleId: nil, executableName: "coreautha", isRegularActivationPolicy: true),
            .init(pid: 1107, bundleId: nil, executableName: "LocalOperatorComputer", isRegularActivationPolicy: false),
            // Unbundled regular GUI app -> listed.
            .init(pid: 1108, bundleId: nil, executableName: "sdl_game", isRegularActivationPolicy: true),
        ]

        let visibleWindowPIDs: Set<pid_t> = [1101, 1102, 1105, 1106, 1107]
        let listed = WindowPIDResolver.filterListedApps(candidates, visibleWindowPIDs: visibleWindowPIDs)

        #expect(listed.map(\.pid) == [1101, 1102, 1108])
    }
}
