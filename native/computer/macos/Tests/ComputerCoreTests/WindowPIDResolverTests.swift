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
}
