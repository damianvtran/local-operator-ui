import AppKit
import Carbon
import Foundation
import ServiceManagement

/// Normalized two-key hotkey chord specification.
public struct HotkeyChord: Codable, Equatable, Sendable {
    public let keyCode: UInt32
    public let carbonModifiers: UInt32
    public let displayString: String

    public init(keyCode: UInt32, carbonModifiers: UInt32, displayString: String) {
        self.keyCode = keyCode
        self.carbonModifiers = carbonModifiers
        self.displayString = displayString
    }

    /// Default macOS summon chord offered during setup: ⌥Space (2 keys, clear of Spotlight ⌘Space).
    public static let optionSpace = HotkeyChord(
        keyCode: UInt32(kVK_Space),
        carbonModifiers: UInt32(optionKey),
        displayString: "⌥Space"
    )

    /// Explicit alternative macOS summon chord: ⌃Space.
    public static let controlSpace = HotkeyChord(
        keyCode: UInt32(kVK_Space),
        carbonModifiers: UInt32(controlKey),
        displayString: "⌃Space"
    )

    /// Emergency stop chord registered ONLY while desktop control is active: ⌘.
    public static let commandPeriod = HotkeyChord(
        keyCode: UInt32(kVK_ANSI_Period),
        carbonModifiers: UInt32(cmdKey),
        displayString: "⌘."
    )

    /// Mini View's independent default shortcut (⌘⌥⇧Space) that must never collide.
    public static let miniViewDefault = HotkeyChord(
        keyCode: UInt32(kVK_Space),
        carbonModifiers: UInt32(cmdKey | optionKey | shiftKey),
        displayString: "⌘⌥⇧Space"
    )
}

/// Distinguishes shortcut validation/registration outcomes per Native UX Spec §1.
public enum HotkeyRegistrationStatus: String, Codable, Equatable, Sendable {
    case invalid
    case taken
    case unavailable
    case registered
}

public struct HotkeyValidationOutcome: Equatable, Sendable {
    public let status: HotkeyRegistrationStatus
    public let message: String

    public init(status: HotkeyRegistrationStatus, message: String) {
        self.status = status
        self.message = message
    }
}

/// Carbon `RegisterEventHotKey` manager for:
/// 1. Configurable summon shortcut (`⌥Space` default, `⌃Space` option, custom 2-key, or disabled).
/// 2. Live delivery confirmation (`Press ⌥Space to test`) proving real Carbon callback delivery.
/// 3. Dynamic `⌘.` emergency stop registered ONLY while desktop control is active (zero app-wide
///    interception when idle).
/// 4. Optional `SMAppService` helper registration for `LocalOperatorHotkeyHelper.plist`.
public final class HotkeyManager: @unchecked Sendable {
    public typealias Callback = @Sendable () -> Void

    private let lock = NSLock()
    private var handlerRef: EventHandlerRef?
    private var summonHotKeyRef: EventHotKeyRef?
    private var emergencyHotKeyRef: EventHotKeyRef?

    private var activeSummonChord: HotkeyChord?
    private var miniViewChord: HotkeyChord = .miniViewDefault
    private var isTestingChord = false

    private var onSummon: Callback?
    private var onTestConfirmed: Callback?
    private var onEmergencyStop: Callback?

    private let signature: OSType = 0x4C4F_434D // 'LOCM'
    private let summonID: UInt32 = 1
    private let emergencyID: UInt32 = 2

    public init() {}

    deinit {
        unregisterAll()
    }

    public func setHandlers(
        onSummon: @escaping Callback,
        onEmergencyStop: @escaping Callback
    ) {
        lock.lock()
        self.onSummon = onSummon
        self.onEmergencyStop = onEmergencyStop
        lock.unlock()
    }

    public func setMiniViewChord(_ chord: HotkeyChord) {
        lock.lock()
        self.miniViewChord = chord
        lock.unlock()
    }

    public func currentSummonChord() -> HotkeyChord? {
        lock.lock()
        defer { lock.unlock() }
        return activeSummonChord
    }

    /// Validates a candidate chord against Mini View, reserved OS/VoiceOver chords,
    /// and attempts native Carbon registration. Preserves the last working chord on failure.
    public func registerSummonChord(_ chord: HotkeyChord?) -> HotkeyValidationOutcome {
        guard let chord else {
            unregisterSummon()
            return HotkeyValidationOutcome(status: .registered, message: "Shortcut disabled; menu access remains available.")
        }

        if let validationFailure = validateChord(chord) {
            return validationFailure
        }

        ensureEventHandlerInstalled()

        let previousChord = currentSummonChord()
        unregisterSummon()

        let hkID = EventHotKeyID(signature: signature, id: summonID)
        var ref: EventHotKeyRef?
        let status = RegisterEventHotKey(
            chord.keyCode,
            chord.carbonModifiers,
            hkID,
            GetApplicationEventTarget(),
            0,
            &ref
        )

        if status == noErr, let ref {
            lock.lock()
            summonHotKeyRef = ref
            activeSummonChord = chord
            lock.unlock()
            return HotkeyValidationOutcome(
                status: .registered,
                message: "Press \(chord.displayString) to test"
            )
        }

        // Restore previous working chord on failure.
        if let previousChord {
            var restoredRef: EventHotKeyRef?
            let restoreStatus = RegisterEventHotKey(
                previousChord.keyCode,
                previousChord.carbonModifiers,
                hkID,
                GetApplicationEventTarget(),
                0,
                &restoredRef
            )
            if restoreStatus == noErr, let restoredRef {
                lock.lock()
                summonHotKeyRef = restoredRef
                activeSummonChord = previousChord
                lock.unlock()
            }
        }

        if status == OSStatus(eventHotKeyExistsErr) {
            // Never name an unknown owner per Native UX Spec §1.
            return HotkeyValidationOutcome(
                status: .taken,
                message: "This shortcut is already in use. Record another shortcut."
            )
        }
        return HotkeyValidationOutcome(
            status: .unavailable,
            message: "Unable to register \(chord.displayString) on this system (OSStatus \(status))."
        )
    }

    /// Arms live test verification: the next actual Carbon callback for the registered chord
    /// invokes `onConfirmed` instead of summoning the pill, proving true delivery.
    public func beginLiveTest(onConfirmed: @escaping Callback) {
        lock.lock()
        isTestingChord = true
        onTestConfirmed = onConfirmed
        lock.unlock()
    }

    public func cancelLiveTest() {
        lock.lock()
        isTestingChord = false
        onTestConfirmed = nil
        lock.unlock()
    }

    /// Registers `⌘.` ONLY while desktop control is active; unregisters immediately when idle
    /// so there is zero app-wide interception at rest.
    public func setEmergencyStopActive(_ active: Bool) {
        lock.lock()
        let currentlyRegistered = (emergencyHotKeyRef != nil)
        lock.unlock()

        if active == currentlyRegistered {
            return
        }

        if active {
            ensureEventHandlerInstalled()
            let hkID = EventHotKeyID(signature: signature, id: emergencyID)
            var ref: EventHotKeyRef?
            let status = RegisterEventHotKey(
                HotkeyChord.commandPeriod.keyCode,
                HotkeyChord.commandPeriod.carbonModifiers,
                hkID,
                GetApplicationEventTarget(),
                0,
                &ref
            )
            if status == noErr, let ref {
                lock.lock()
                emergencyHotKeyRef = ref
                lock.unlock()
            }
        } else {
            lock.lock()
            let ref = emergencyHotKeyRef
            emergencyHotKeyRef = nil
            lock.unlock()
            if let ref {
                UnregisterEventHotKey(ref)
            }
        }
    }

    /// Subscribes to DistributedNotificationCenter callbacks from bundled `LocalOperatorHotkeyHelper.app`.
    public func connectHelperNotifications() {
        DistributedNotificationCenter.default().addObserver(
            forName: Notification.Name("com.local-operator.computer.hotkey.summon"),
            object: nil,
            queue: .main
        ) { [weak self] _ in
            self?.dispatchSummonTriggered()
        }
    }

    /// Attempts to register the bundled LaunchAgent helper via `SMAppService` when running from a signed `.app` bundle.
    @discardableResult
    public func registerLaunchAgentHelperIfBundled() -> Bool {
        let plistName = "LocalOperatorHotkeyHelper.plist"
        let plistURL = Bundle.main.bundleURL
            .appendingPathComponent("Contents/Library/LaunchAgents/\(plistName)")
        guard FileManager.default.fileExists(atPath: plistURL.path) else {
            return false
        }
        let service = SMAppService.agent(plistName: plistName)
        if service.status == .enabled {
            return true
        }
        do {
            try service.register()
            return true
        } catch {
            return false
        }
    }

    public func unregisterAll() {
        unregisterSummon()
        setEmergencyStopActive(false)
        lock.lock()
        let handler = handlerRef
        handlerRef = nil
        lock.unlock()
        if let handler {
            RemoveEventHandler(handler)
        }
    }

    // MARK: - Validation

    public func validateChord(_ chord: HotkeyChord) -> HotkeyValidationOutcome? {
        // Must have at least one modifier key (never a bare key).
        let allowedModMask = UInt32(cmdKey | optionKey | controlKey | shiftKey)
        let mods = chord.carbonModifiers & allowedModMask
        if mods == 0 {
            return HotkeyValidationOutcome(
                status: .invalid,
                message: "Shortcut must include a modifier key."
            )
        }

        // Check collision with Mini View's active binding.
        lock.lock()
        let miniView = miniViewChord
        lock.unlock()
        if chord.keyCode == miniView.keyCode && mods == (miniView.carbonModifiers & allowedModMask) {
            return HotkeyValidationOutcome(
                status: .taken,
                message: "Already used by Mini View. Record another shortcut."
            )
        }

        // Reject Spotlight default (⌘Space), Switch Input / VoiceOver ⌃⌥Space, and ⌘. emergency stop.
        if chord.keyCode == UInt32(kVK_Space) && mods == UInt32(cmdKey) {
            return HotkeyValidationOutcome(
                status: .invalid,
                message: "⌘Space is reserved by macOS Spotlight. Record another shortcut."
            )
        }
        if chord.keyCode == UInt32(kVK_Space) && mods == UInt32(controlKey | optionKey) {
            return HotkeyValidationOutcome(
                status: .invalid,
                message: "⌃⌥Space uses the VoiceOver modifier. Record another two-key shortcut."
            )
        }
        if chord.keyCode == HotkeyChord.commandPeriod.keyCode && mods == HotkeyChord.commandPeriod.carbonModifiers {
            return HotkeyValidationOutcome(
                status: .invalid,
                message: "⌘. is reserved for emergency stop. Record another shortcut."
            )
        }

        // Reject bare Shift + printable key.
        if mods == UInt32(shiftKey) {
            return HotkeyValidationOutcome(
                status: .invalid,
                message: "Shortcut cannot use Shift alone as its modifier."
            )
        }
        return nil
    }

    // MARK: - Private

    private func unregisterSummon() {
        lock.lock()
        let ref = summonHotKeyRef
        summonHotKeyRef = nil
        activeSummonChord = nil
        lock.unlock()
        if let ref {
            UnregisterEventHotKey(ref)
        }
    }

    private func ensureEventHandlerInstalled() {
        lock.lock()
        if handlerRef != nil {
            lock.unlock()
            return
        }
        lock.unlock()

        var eventType = EventTypeSpec(
            eventClass: OSType(kEventClassKeyboard),
            eventKind: UInt32(kEventHotKeyPressed)
        )
        let selfPtr = Unmanaged.passUnretained(self).toOpaque()
        var ref: EventHandlerRef?
        let status = InstallEventHandler(
            GetApplicationEventTarget(),
            { _, event, userData -> OSStatus in
                guard let userData, let event else { return OSStatus(eventNotHandledErr) }
                var hkID = EventHotKeyID()
                let err = GetEventParameter(
                    event,
                    EventParamName(kEventParamDirectObject),
                    EventParamType(typeEventHotKeyID),
                    nil,
                    MemoryLayout<EventHotKeyID>.size,
                    nil,
                    &hkID
                )
                guard err == noErr else { return err }
                let mgr = Unmanaged<HotkeyManager>.fromOpaque(userData).takeUnretainedValue()
                return mgr.handleHotKeyEvent(hkID)
            },
            1,
            &eventType,
            selfPtr,
            &ref
        )
        if status == noErr {
            lock.lock()
            handlerRef = ref
            lock.unlock()
        }
    }

    private func handleHotKeyEvent(_ hkID: EventHotKeyID) -> OSStatus {
        guard hkID.signature == signature else {
            return OSStatus(eventNotHandledErr)
        }
        if hkID.id == summonID {
            dispatchSummonTriggered()
            return noErr
        }
        if hkID.id == emergencyID {
            lock.lock()
            let cb = onEmergencyStop
            lock.unlock()
            cb?()
            return noErr
        }
        return OSStatus(eventNotHandledErr)
    }

    private func dispatchSummonTriggered() {
        lock.lock()
        if isTestingChord {
            isTestingChord = false
            let cb = onTestConfirmed
            onTestConfirmed = nil
            lock.unlock()
            cb?()
            return
        }
        let cb = onSummon
        lock.unlock()
        cb?()
    }
}
