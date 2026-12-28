import ApplicationServices
import CoreGraphics
import Foundation

/// Pure, version-aware rules for the macOS desktop-input grants (Skydive parity).
///
/// Deconstructed from the reference desktop-control app on macOS 27.3:
/// - macOS 27 renames the Accessibility pane to "Device Control and Data Access".
/// - From macOS 27.3 synthetic desktop input additionally requires the *all-applications*
///   Accessibility grant (the private `kAXTrustedCheckTargetAllApplications` target that
///   `AXIsProcessTrustedWithOptions` accepts) plus post-event access, and the pane's
///   System Settings anchor is `privacy-autonomous-control` instead of `privacy-accessibility`.
///
/// Keeping the decisions here as values lets tests exercise every OS version without
/// needing TCC consent.
public enum DesktopInputPolicy {
    /// Result of the Accessibility trust probe.
    public enum AccessibilityTrust: Equatable, Sendable {
        /// No Accessibility grant at all (`AXIsProcessTrusted() == false`).
        case denied
        /// Some grant (legacy, or macOS 27 per-target), but not the all-applications master switch.
        case trusted
        /// The all-applications grant ("Allow … to control your Mac" / `*` target).
        case allApplications
    }

    /// Why synthetic desktop input is currently blocked.
    public enum DesktopInputBlock: Equatable, Sendable {
        case accessibilityRequired
        case deviceControlRequired
        case postEventBlocked
    }

    /// macOS 27.3 introduced the separate "Device Control and Data Access" all-applications grant.
    public static func requiresAllApplications(_ version: OperatingSystemVersion) -> Bool {
        version.majorVersion > 27 || (version.majorVersion == 27 && version.minorVersion >= 3)
    }

    /// Whether the "Device Control and Data Access" grant is satisfied.
    /// Before macOS 27.3 the pane is the ordinary Accessibility grant.
    public static func deviceControlGranted(
        _ trust: AccessibilityTrust,
        version: OperatingSystemVersion
    ) -> Bool {
        requiresAllApplications(version) ? trust == .allApplications : trust != .denied
    }

    /// Preflight shared by every synthetic-input path. `postEventAccess == nil` means the
    /// cached `CGPreflightPostEventAccess()` value is unknown yet, so it never gates.
    public static func desktopInputBlock(
        trust: AccessibilityTrust,
        postEventAccess: Bool?,
        version: OperatingSystemVersion
    ) -> DesktopInputBlock? {
        switch trust {
        case .denied:
            return .accessibilityRequired
        case .trusted where requiresAllApplications(version):
            return .deviceControlRequired
        case .trusted, .allApplications:
            break
        }
        if postEventAccess == false {
            return .postEventBlocked
        }
        return nil
    }

    /// System Settings anchor for the desktop-input pane on `version`.
    public static func controlPaneAnchor(_ version: OperatingSystemVersion) -> String {
        requiresAllApplications(version) ? "privacy-autonomous-control" : "privacy-accessibility"
    }

    /// Deep link for the desktop-input pane on `version`.
    public static func controlPaneURL(_ version: OperatingSystemVersion) -> URL {
        if requiresAllApplications(version) {
            // UTType identifier built by the reference app: PrivacySecurity extension + anchor.
            return URL(string: "x-apple.systempreferences:com.apple.settings.PrivacySecurity.extension?\(controlPaneAnchor(version))")!
        }
        return legacyAccessibilityURL
    }

    /// Pre-macOS 27.3 (and fallback) Accessibility pane URL.
    public static let legacyAccessibilityURL = URL(
        string: "x-apple.systempreferences:com.apple.preference.security?Privacy_Accessibility"
    )!
}

/// Latest known result of a slow TCC preflight.
///
/// `CGPreflightPostEventAccess()` / `CGPreflightListenEventAccess()` round-trip `tccd` and can
/// take seconds (measured ~2 s on macOS 27.3), so they must never run on an action's critical
/// path. Reading `value` returns immediately; a stale entry schedules a background refresh.
public final class CachedPermissionProbe: @unchecked Sendable {
    private let probe: @Sendable () -> Bool
    private let ttl: TimeInterval
    private let queue: DispatchQueue
    private let lock = NSLock()
    private var cached: Bool?
    private var refreshedAt: TimeInterval = 0
    private var refreshing = false

    public init(label: String, ttl: TimeInterval = 15, probe: @escaping @Sendable () -> Bool) {
        self.probe = probe
        self.ttl = ttl
        self.queue = DispatchQueue(label: "com.local-operator.computer.probe.\(label)", qos: .utility)
    }

    /// Non-blocking read. Schedules a refresh when the cached value is missing or stale.
    public func value() -> Bool? {
        let now = ProcessInfo.processInfo.systemUptime
        let schedule: Bool = lock.withLock {
            if cached == nil || (now - refreshedAt) >= ttl {
                if refreshing { return false }
                refreshing = true
                return true
            }
            return false
        }
        if schedule {
            queue.async { [weak self] in
                guard let self else { return }
                let fresh = self.probe()
                self.lock.withLock {
                    self.cached = fresh
                    self.refreshedAt = ProcessInfo.processInfo.systemUptime
                    self.refreshing = false
                }
            }
        }
        return lock.withLock { cached }
    }

    /// Blocking read for background/status-refresh callers that can afford the round-trip.
    public func refreshNow() -> Bool {
        let fresh = probe()
        lock.withLock {
            cached = fresh
            refreshedAt = ProcessInfo.processInfo.systemUptime
        }
        return fresh
    }

    /// Test hook: seed the cached value without touching TCC.
    public func seed(_ value: Bool?, at uptime: TimeInterval = ProcessInfo.processInfo.systemUptime) {
        lock.withLock {
            cached = value
            refreshedAt = uptime
        }
    }
}

/// Thin wrappers over the system permission probes (no UI, never prompts).
public enum SystemPermissionProbe {
    private static let targetBundleIdentifierSymbol = "kAXTrustedCheckOptionTargetBundleIdentifier"
    private static let targetAllApplicationsSymbol = "kAXTrustedCheckTargetAllApplications"

    /// Resolves the macOS 27 per-target Accessibility trust SPI. Both names are C globals
    /// (`CFStringRef` variables) exported by HIServices only on macOS 27+, so they are
    /// `dlsym`'d and the probe degrades to plain `AXIsProcessTrusted()` on earlier systems.
    static func allApplicationsTrustOptions() -> CFDictionary? {
        let rtldDefault = UnsafeMutableRawPointer(bitPattern: -2)
        guard let keyPointer = dlsym(rtldDefault, targetBundleIdentifierSymbol),
              let valuePointer = dlsym(rtldDefault, targetAllApplicationsSymbol)
        else { return nil }
        let key = Unmanaged<CFString>.fromOpaque(keyPointer.load(as: UnsafeRawPointer.self)).takeUnretainedValue()
        let all = Unmanaged<CFString>.fromOpaque(valuePointer.load(as: UnsafeRawPointer.self)).takeUnretainedValue()
        return [key: all] as CFDictionary
    }

    /// Accessibility trust, including whether the macOS 27 all-applications grant is present.
    public static func accessibilityTrust() -> DesktopInputPolicy.AccessibilityTrust {
        if let options = allApplicationsTrustOptions(), AXIsProcessTrustedWithOptions(options) {
            return .allApplications
        }
        return AXIsProcessTrusted() ? .trusted : .denied
    }

    /// `CGPreflightPostEventAccess()` — synthetic keyboard/mouse event access (slow, cached).
    public static let postEventAccess = CachedPermissionProbe(label: "post-event") {
        CGPreflightPostEventAccess()
    }

    /// `CGPreflightListenEventAccess()` — Input Monitoring for listen-only event taps (slow).
    public static func listenEventAccess() -> Bool {
        CGPreflightListenEventAccess()
    }

    /// `CGRequestScreenCaptureAccess()` — explicit Screen Recording request; surfaces the macOS
    /// prompt backed by `NSScreenCaptureUsageDescription`. A previously denied process is not
    /// re-prompted (returns `false` and the caller falls back to the System Settings pane).
    @discardableResult
    public static func requestScreenCaptureAccess() -> Bool {
        CGRequestScreenCaptureAccess()
    }
}
