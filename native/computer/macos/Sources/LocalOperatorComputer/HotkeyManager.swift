import AppKit
import Carbon
import Foundation
import ServiceManagement

/// Normalized two-key hotkey chord specification.
public struct HotkeyChord: Codable, Equatable, Sendable {
    public let keyCode: UInt32
    public let carbonModifiers: UInt32
    public let displayString: String
    public let canonicalString: String

    public init(
        keyCode: UInt32,
        carbonModifiers: UInt32,
        displayString: String,
        canonicalString: String = ""
    ) {
        self.keyCode = keyCode
        self.carbonModifiers = carbonModifiers
        self.displayString = displayString
        self.canonicalString = canonicalString.isEmpty ? displayString.lowercased() : canonicalString
    }

    /// Default macOS summon chord offered during setup: ⌥Space (2 keys, clear of Spotlight ⌘Space).
    public static let optionSpace = HotkeyChord(
        keyCode: UInt32(kVK_Space),
        carbonModifiers: UInt32(optionKey),
        displayString: "⌥Space",
        canonicalString: "alt+space"
    )

    /// Explicit alternative macOS summon chord: ⌃Space.
    public static let controlSpace = HotkeyChord(
        keyCode: UInt32(kVK_Space),
        carbonModifiers: UInt32(controlKey),
        displayString: "⌃Space",
        canonicalString: "ctrl+space"
    )

    /// Emergency stop chord registered ONLY while desktop control is active: ⌘.
    public static let commandPeriod = HotkeyChord(
        keyCode: UInt32(kVK_ANSI_Period),
        carbonModifiers: UInt32(cmdKey),
        displayString: "⌘.",
        canonicalString: "meta+."
    )

    /// Mini View's independent default shortcut (⌘⌥⇧Space) that must never collide.
    public static let miniViewDefault = HotkeyChord(
        keyCode: UInt32(kVK_Space),
        carbonModifiers: UInt32(cmdKey | optionKey | shiftKey),
        displayString: "⌘⌥⇧Space",
        canonicalString: "alt+shift+meta+space"
    )

    private static let keyNameToCode: [String: (code: UInt32, label: String)] = [
        "space": (UInt32(kVK_Space), "Space"),
        "enter": (UInt32(kVK_Return), "Return"),
        "return": (UInt32(kVK_Return), "Return"),
        "tab": (UInt32(kVK_Tab), "Tab"),
        "backspace": (UInt32(kVK_Delete), "⌫"),
        "delete": (UInt32(kVK_ForwardDelete), "⌦"),
        "up": (UInt32(kVK_UpArrow), "↑"),
        "down": (UInt32(kVK_DownArrow), "↓"),
        "left": (UInt32(kVK_LeftArrow), "←"),
        "right": (UInt32(kVK_RightArrow), "→"),
        "home": (UInt32(kVK_Home), "Home"),
        "end": (UInt32(kVK_End), "End"),
        "pageup": (UInt32(kVK_PageUp), "PgUp"),
        "pagedown": (UInt32(kVK_PageDown), "PgDn"),
        "a": (UInt32(kVK_ANSI_A), "A"), "b": (UInt32(kVK_ANSI_B), "B"),
        "c": (UInt32(kVK_ANSI_C), "C"), "d": (UInt32(kVK_ANSI_D), "D"),
        "e": (UInt32(kVK_ANSI_E), "E"), "f": (UInt32(kVK_ANSI_F), "F"),
        "g": (UInt32(kVK_ANSI_G), "G"), "h": (UInt32(kVK_ANSI_H), "H"),
        "i": (UInt32(kVK_ANSI_I), "I"), "j": (UInt32(kVK_ANSI_J), "J"),
        "k": (UInt32(kVK_ANSI_K), "K"), "l": (UInt32(kVK_ANSI_L), "L"),
        "m": (UInt32(kVK_ANSI_M), "M"), "n": (UInt32(kVK_ANSI_N), "N"),
        "o": (UInt32(kVK_ANSI_O), "O"), "p": (UInt32(kVK_ANSI_P), "P"),
        "q": (UInt32(kVK_ANSI_Q), "Q"), "r": (UInt32(kVK_ANSI_R), "R"),
        "s": (UInt32(kVK_ANSI_S), "S"), "t": (UInt32(kVK_ANSI_T), "T"),
        "u": (UInt32(kVK_ANSI_U), "U"), "v": (UInt32(kVK_ANSI_V), "V"),
        "w": (UInt32(kVK_ANSI_W), "W"), "x": (UInt32(kVK_ANSI_X), "X"),
        "y": (UInt32(kVK_ANSI_Y), "Y"), "z": (UInt32(kVK_ANSI_Z), "Z"),
        "0": (UInt32(kVK_ANSI_0), "0"), "1": (UInt32(kVK_ANSI_1), "1"),
        "2": (UInt32(kVK_ANSI_2), "2"), "3": (UInt32(kVK_ANSI_3), "3"),
        "4": (UInt32(kVK_ANSI_4), "4"), "5": (UInt32(kVK_ANSI_5), "5"),
        "6": (UInt32(kVK_ANSI_6), "6"), "7": (UInt32(kVK_ANSI_7), "7"),
        "8": (UInt32(kVK_ANSI_8), "8"), "9": (UInt32(kVK_ANSI_9), "9"),
        "-": (UInt32(kVK_ANSI_Minus), "-"), "=": (UInt32(kVK_ANSI_Equal), "="),
        "[": (UInt32(kVK_ANSI_LeftBracket), "["), "]": (UInt32(kVK_ANSI_RightBracket), "]"),
        "\\": (UInt32(kVK_ANSI_Backslash), "\\"), ";": (UInt32(kVK_ANSI_Semicolon), ";"),
        "'": (UInt32(kVK_ANSI_Quote), "'"), ",": (UInt32(kVK_ANSI_Comma), ","),
        ".": (UInt32(kVK_ANSI_Period), "."), "/": (UInt32(kVK_ANSI_Slash), "/"),
        "`": (UInt32(kVK_ANSI_Grave), "`"),
        "f1": (UInt32(kVK_F1), "F1"), "f2": (UInt32(kVK_F2), "F2"),
        "f3": (UInt32(kVK_F3), "F3"), "f4": (UInt32(kVK_F4), "F4"),
        "f5": (UInt32(kVK_F5), "F5"), "f6": (UInt32(kVK_F6), "F6"),
        "f7": (UInt32(kVK_F7), "F7"), "f8": (UInt32(kVK_F8), "F8"),
        "f9": (UInt32(kVK_F9), "F9"), "f10": (UInt32(kVK_F10), "F10"),
        "f11": (UInt32(kVK_F11), "F11"), "f12": (UInt32(kVK_F12), "F12"),
        "f13": (UInt32(kVK_F13), "F13"), "f14": (UInt32(kVK_F14), "F14"),
        "f15": (UInt32(kVK_F15), "F15"), "f16": (UInt32(kVK_F16), "F16"),
        "f17": (UInt32(kVK_F17), "F17"), "f18": (UInt32(kVK_F18), "F18"),
        "f19": (UInt32(kVK_F19), "F19"), "f20": (UInt32(kVK_F20), "F20"),
    ]

    /// Parses a normalized chord string (e.g. `"alt+space"`, `"ctrl+space"`, `"meta+shift+k"`, `"⌥Space"`)
    /// into a `HotkeyChord`.
    public static func parse(_ raw: String) -> Result<HotkeyChord, HotkeyValidationOutcome> {
        let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        if trimmed.isEmpty {
            return .failure(HotkeyValidationOutcome(status: .invalid, message: "Shortcut cannot be empty."))
        }
        // Expand macOS glyph forms like "⌥Space" or "⌃Space" into "+"-delimited tokens.
        var expanded = trimmed
            .replacingOccurrences(of: "⌃", with: "ctrl+")
            .replacingOccurrences(of: "⌥", with: "alt+")
            .replacingOccurrences(of: "⇧", with: "shift+")
            .replacingOccurrences(of: "⌘", with: "meta+")
        while expanded.contains("++") {
            expanded = expanded.replacingOccurrences(of: "++", with: "+")
        }

        let tokens = expanded
            .split(separator: "+")
            .map { $0.trimmingCharacters(in: .whitespaces).lowercased() }
            .filter { !$0.isEmpty }

        var mods: UInt32 = 0
        var modList: [String] = []
        var keyToken: String?

        for tok in tokens {
            switch tok {
            case "ctrl", "control":
                if (mods & UInt32(controlKey)) != 0 {
                    return .failure(HotkeyValidationOutcome(status: .invalid, message: "Duplicate modifier 'ctrl'."))
                }
                mods |= UInt32(controlKey)
                modList.append("ctrl")
            case "alt", "option", "opt":
                if (mods & UInt32(optionKey)) != 0 {
                    return .failure(HotkeyValidationOutcome(status: .invalid, message: "Duplicate modifier 'alt'."))
                }
                mods |= UInt32(optionKey)
                modList.append("alt")
            case "shift":
                if (mods & UInt32(shiftKey)) != 0 {
                    return .failure(HotkeyValidationOutcome(status: .invalid, message: "Duplicate modifier 'shift'."))
                }
                mods |= UInt32(shiftKey)
                modList.append("shift")
            case "meta", "cmd", "command", "super", "primary":
                if (mods & UInt32(cmdKey)) != 0 {
                    return .failure(HotkeyValidationOutcome(status: .invalid, message: "Duplicate modifier 'meta'."))
                }
                mods |= UInt32(cmdKey)
                modList.append("meta")
            default:
                if keyToken != nil {
                    return .failure(HotkeyValidationOutcome(status: .invalid, message: "Shortcut must contain exactly one non-modifier key."))
                }
                keyToken = tok
            }
        }

        guard let key = keyToken, let mapped = Self.keyNameToCode[key] else {
            return .failure(HotkeyValidationOutcome(status: .invalid, message: "Unsupported shortcut key in '\(raw)'."))
        }

        // Canonical modifier order matching shared contract: ctrl, alt, shift, meta
        let order = ["ctrl": 0, "alt": 1, "shift": 2, "meta": 3]
        let sortedMods = modList.sorted { (order[$0] ?? 9) < (order[$1] ?? 9) }
        let canonical = (sortedMods + [key]).joined(separator: "+")

        var display = ""
        if (mods & UInt32(controlKey)) != 0 { display += "⌃" }
        if (mods & UInt32(optionKey)) != 0 { display += "⌥" }
        if (mods & UInt32(shiftKey)) != 0 { display += "⇧" }
        if (mods & UInt32(cmdKey)) != 0 { display += "⌘" }
        display += mapped.label

        return .success(HotkeyChord(
            keyCode: mapped.code,
            carbonModifiers: mods,
            displayString: display,
            canonicalString: canonical
        ))
    }
}

/// Distinguishes shortcut validation/registration outcomes per Native UX Spec §1.
public enum HotkeyRegistrationStatus: String, Codable, Equatable, Sendable {
    case invalid
    case taken
    case unavailable
    case registered
}

public struct HotkeyValidationOutcome: Error, Equatable, Sendable {
    public let status: HotkeyRegistrationStatus
    public let message: String

    public init(status: HotkeyRegistrationStatus, message: String) {
        self.status = status
        self.message = message
    }
}

public struct HotkeyTestSnapshot: Equatable, Sendable {
    public let armed: Bool
    public let registered: Bool
    public let shortcut: String
    public let deliveryCount: Int
    public let lastDeliveredAt: Double?
}

/// Carbon `RegisterEventHotKey` manager for:
/// 1. Configurable summon shortcut (`alt+space` / `⌥Space` default, `ctrl+space` option, custom, or disabled).
/// 2. Live delivery confirmation (`POST /shortcut/test`) proving real Carbon callback delivery.
/// 3. Dynamic `⌘.` emergency stop registered ONLY while desktop control is active (zero app-wide
///    interception when idle).
public final class HotkeyManager: @unchecked Sendable {
    public typealias Callback = @Sendable () -> Void
    public typealias DeliveryCallback = @Sendable (_ shortcut: String, _ deliveryCount: Int) -> Void
    public typealias HotKeyRegistrar = @Sendable (
        _ keyCode: UInt32,
        _ modifiers: UInt32,
        _ hotKeyID: EventHotKeyID
    ) -> (OSStatus, EventHotKeyRef?)
    public typealias HotKeyUnregistrar = @Sendable (_ ref: EventHotKeyRef) -> Void

    private let lock = NSLock()
    private var handlerRef: EventHandlerRef?
    private var summonHotKeyRef: EventHotKeyRef?
    private var emergencyHotKeyRef: EventHotKeyRef?
    private var emergencyStopAvailable = true
    private var emergencyStopError: String?

    private var activeSummonChord: HotkeyChord?
    private var miniViewChord: HotkeyChord = .miniViewDefault
    private var isTestingChord = false
    private var deliveryCount: Int = 0
    private var lastDeliveredAt: Double?
    private var disabledByLaunchFlag: Bool
    private let registrar: HotKeyRegistrar
    private let unregistrar: HotKeyUnregistrar

    private var onSummon: Callback?
    private var onTestConfirmed: Callback?
    private var onEmergencyStop: Callback?
    private var onDelivered: DeliveryCallback?

    private let signature: OSType = 0x4C4F_434D // 'LOCM'
    private let summonID: UInt32 = 1
    private let emergencyID: UInt32 = 2

    public init(
        disabledByLaunchFlag: Bool = false,
        registrar: HotKeyRegistrar? = nil,
        unregistrar: HotKeyUnregistrar? = nil
    ) {
        self.disabledByLaunchFlag = disabledByLaunchFlag
        self.registrar = registrar ?? { keyCode, modifiers, hkID in
            var ref: EventHotKeyRef?
            let status = RegisterEventHotKey(
                keyCode,
                modifiers,
                hkID,
                GetApplicationEventTarget(),
                0,
                &ref
            )
            return (status, ref)
        }
        self.unregistrar = unregistrar ?? { ref in
            UnregisterEventHotKey(ref)
        }
    }

    deinit {
        unregisterAll()
    }

    public func setHandlers(
        onSummon: @escaping Callback,
        onEmergencyStop: @escaping Callback,
        onDelivered: DeliveryCallback? = nil
    ) {
        lock.lock()
        self.onSummon = onSummon
        self.onEmergencyStop = onEmergencyStop
        self.onDelivered = onDelivered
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

    public func emergencyStopAvailability() -> (available: Bool, error: String?) {
        lock.lock()
        defer { lock.unlock() }
        return (emergencyStopAvailable, emergencyStopError)
    }

    /// Probes whether emergency-stop (`⌘.`) can be registered without leaving it intercepted
    /// at rest: immediately unregisters on success, or marks emergency stop unavailable and
    /// logs clearly on failure (fail-closed, U2).
    public func probeEmergencyStopAvailability() -> HotkeyValidationOutcome {
        if disabledByLaunchFlag {
            let msg = "Emergency stop (⌘.) is unavailable in headless/no-hotkey mode."
            lock.lock()
            emergencyStopAvailable = false
            emergencyStopError = msg
            lock.unlock()
            return HotkeyValidationOutcome(status: .unavailable, message: msg)
        }

        lock.lock()
        let alreadyActive = (emergencyHotKeyRef != nil)
        lock.unlock()
        if alreadyActive {
            lock.lock()
            emergencyStopAvailable = true
            emergencyStopError = nil
            lock.unlock()
            return HotkeyValidationOutcome(status: .registered, message: "Emergency stop (⌘.) available.")
        }

        ensureEventHandlerInstalled()
        let hkID = EventHotKeyID(signature: signature, id: emergencyID)
        let (status, ref) = registrar(
            HotkeyChord.commandPeriod.keyCode,
            HotkeyChord.commandPeriod.carbonModifiers,
            hkID
        )
        if status == noErr, let ref {
            unregistrar(ref)
            lock.lock()
            emergencyStopAvailable = true
            emergencyStopError = nil
            lock.unlock()
            return HotkeyValidationOutcome(status: .registered, message: "Emergency stop (⌘.) available.")
        }

        let errStatus: HotkeyRegistrationStatus = (status == OSStatus(eventHotKeyExistsErr)) ? .taken : .unavailable
        let msg = "Emergency stop (⌘.) could not be registered (OSStatus \(status)); desktop control requires an available emergency stop."
        fputs("LocalOperatorComputer error: \(msg)\n", stderr)
        lock.lock()
        emergencyStopAvailable = false
        emergencyStopError = msg
        lock.unlock()
        return HotkeyValidationOutcome(status: errStatus, message: msg)
    }

    public func testSnapshot() -> HotkeyTestSnapshot {
        lock.lock()
        defer { lock.unlock() }
        return HotkeyTestSnapshot(
            armed: isTestingChord,
            registered: summonHotKeyRef != nil,
            shortcut: activeSummonChord?.canonicalString ?? "",
            deliveryCount: deliveryCount,
            lastDeliveredAt: lastDeliveredAt
        )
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

        if disabledByLaunchFlag {
            return HotkeyValidationOutcome(
                status: .unavailable,
                message: "Global hotkey registration is disabled in headless/no-hotkey mode."
            )
        }

        ensureEventHandlerInstalled()

        let previousChord = currentSummonChord()
        unregisterSummon()

        let hkID = EventHotKeyID(signature: signature, id: summonID)
        let (status, ref) = registrar(
            chord.keyCode,
            chord.carbonModifiers,
            hkID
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
            let (restoreStatus, restoredRef) = registrar(
                previousChord.keyCode,
                previousChord.carbonModifiers,
                hkID
            )
            if restoreStatus == noErr, let restoredRef {
                lock.lock()
                summonHotKeyRef = restoredRef
                activeSummonChord = previousChord
                lock.unlock()
            }
        }

        if status == OSStatus(eventHotKeyExistsErr) {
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
    /// increments `deliveryCount`, emits `shortcut_delivered`, and invokes `onConfirmed`
    /// without toggling the pill.
    public func beginLiveTest(onConfirmed: Callback? = nil) -> HotkeyTestSnapshot {
        lock.lock()
        isTestingChord = true
        onTestConfirmed = onConfirmed
        let snap = HotkeyTestSnapshot(
            armed: isTestingChord,
            registered: summonHotKeyRef != nil,
            shortcut: activeSummonChord?.canonicalString ?? "",
            deliveryCount: deliveryCount,
            lastDeliveredAt: lastDeliveredAt
        )
        lock.unlock()
        return snap
    }

    public func cancelLiveTest() -> HotkeyTestSnapshot {
        lock.lock()
        isTestingChord = false
        onTestConfirmed = nil
        let snap = HotkeyTestSnapshot(
            armed: isTestingChord,
            registered: summonHotKeyRef != nil,
            shortcut: activeSummonChord?.canonicalString ?? "",
            deliveryCount: deliveryCount,
            lastDeliveredAt: lastDeliveredAt
        )
        lock.unlock()
        return snap
    }

    /// Best-effort arming for the lease acquire path: attempts command-period registration
    /// and reports the outcome, but never throws when Carbon refuses the chord
    /// (`eventHotKeyExistsErr`). Other stop paths (HUD stop, Esc, lease-scoped interrupt)
    /// remain available, so emergency-stop registration is never an acquire gate.
    @discardableResult
    public func armEmergencyStopBestEffort() -> HotkeyValidationOutcome {
        let outcome = setEmergencyStopActive(true)
        if outcome.status != .registered {
            fputs("LocalOperatorComputer warning: emergency stop unavailable: \(outcome.message)\n", stderr)
        }
        return outcome
    }

    /// Registers `⌘.` ONLY while desktop control is active; unregisters immediately when idle
    /// so there is zero app-wide interception at rest. Registration failure (for example
    /// Carbon `eventHotKeyExistsErr` when another app owns the chord) is reported and recorded
    /// as unavailable, but is best-effort: callers never fail lease acquisition on it because
    /// the HUD stop, Esc and lease-scoped interrupt paths remain available.
    @discardableResult
    public func setEmergencyStopActive(_ active: Bool) -> HotkeyValidationOutcome {
        if disabledByLaunchFlag {
            if active {
                let msg = "Emergency stop (⌘.) is disabled in headless/no-hotkey mode."
                lock.lock()
                emergencyStopAvailable = false
                emergencyStopError = msg
                lock.unlock()
                return HotkeyValidationOutcome(status: .unavailable, message: msg)
            }
            return HotkeyValidationOutcome(status: .registered, message: "Emergency stop disarmed.")
        }
        lock.lock()
        let currentlyRegistered = (emergencyHotKeyRef != nil)
        lock.unlock()

        if active == currentlyRegistered {
            return HotkeyValidationOutcome(
                status: .registered,
                message: active ? "Emergency stop (⌘.) active." : "Emergency stop disarmed."
            )
        }

        if active {
            ensureEventHandlerInstalled()
            let hkID = EventHotKeyID(signature: signature, id: emergencyID)
            let (status, ref) = registrar(
                HotkeyChord.commandPeriod.keyCode,
                HotkeyChord.commandPeriod.carbonModifiers,
                hkID
            )
            if status == noErr, let ref {
                lock.lock()
                emergencyHotKeyRef = ref
                emergencyStopAvailable = true
                emergencyStopError = nil
                lock.unlock()
                return HotkeyValidationOutcome(status: .registered, message: "Emergency stop (⌘.) active.")
            }
            let errStatus: HotkeyRegistrationStatus = (status == OSStatus(eventHotKeyExistsErr)) ? .taken : .unavailable
            let msg = "Emergency stop (⌘.) registration failed (OSStatus \(status))."
            fputs("LocalOperatorComputer error: \(msg)\n", stderr)
            lock.lock()
            emergencyHotKeyRef = nil
            emergencyStopAvailable = false
            emergencyStopError = msg
            lock.unlock()
            return HotkeyValidationOutcome(status: errStatus, message: msg)
        } else {
            lock.lock()
            let ref = emergencyHotKeyRef
            emergencyHotKeyRef = nil
            lock.unlock()
            if let ref {
                unregistrar(ref)
            }
            return HotkeyValidationOutcome(status: .registered, message: "Emergency stop disarmed.")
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
        let allowedModMask = UInt32(cmdKey | optionKey | controlKey | shiftKey)
        let mods = chord.carbonModifiers & allowedModMask
        if mods == 0 {
            return HotkeyValidationOutcome(
                status: .invalid,
                message: "Shortcut must include a modifier key."
            )
        }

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
        var handlerOut: EventHandlerRef?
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
            &handlerOut
        )
        if status == noErr {
            lock.lock()
            handlerRef = handlerOut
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
        let now = Date().timeIntervalSince1970
        lock.lock()
        deliveryCount += 1
        lastDeliveredAt = now
        let count = deliveryCount
        let chordStr = activeSummonChord?.canonicalString ?? ""
        let deliveredCb = onDelivered
        if isTestingChord {
            isTestingChord = false
            let testCb = onTestConfirmed
            onTestConfirmed = nil
            lock.unlock()
            deliveredCb?(chordStr, count)
            testCb?()
            return
        }
        let summonCb = onSummon
        lock.unlock()
        deliveredCb?(chordStr, count)
        summonCb?()
    }
}
