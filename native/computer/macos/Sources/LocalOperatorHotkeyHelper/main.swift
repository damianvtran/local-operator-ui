import AppKit
import Carbon
import Foundation

/// Minimal LaunchAgent helper (`com.local-operator.computer.hotkey-helper`) bundled inside
/// `Local Operator Computer.app/Contents/SharedSupport/` and registered via `SMAppService`.
/// It is NOT sandboxed (`build-app.sh` signs it ad-hoc with no entitlements beyond the app's
/// inherited audio-input one), which is fine: Carbon global hotkeys need no TCC grant of
/// their own. It listens for global Carbon hotkeys without requiring Input Monitoring
/// TCC permission and notifies the main companion over DistributedNotificationCenter.
final class HotkeyHelperDelegate: NSObject, NSApplicationDelegate {
    static let summonNotification = Notification.Name("com.local-operator.computer.hotkey.summon")
    static let configureNotification = Notification.Name("com.local-operator.computer.hotkey.configure")

    private var hotKeyRef: EventHotKeyRef?
    private var handlerRef: EventHandlerRef?
    private let signature: OSType = 0x4C4F484B // 'LOHK'
    private let hotKeyID: UInt32 = 1

    func applicationDidFinishLaunching(_ notification: Notification) {
        installEventHandler()
        // Do NOT unconditionally register ⌥Space at startup: `LocalOperatorComputer` owns global
        // Carbon hotkey registration directly and does not observe `summonNotification`. Only
        // register a chord if explicitly activated via `configureNotification` (`enabled: true`).
        DistributedNotificationCenter.default().addObserver(
            self,
            selector: #selector(handleConfigure(_:)),
            name: Self.configureNotification,
            object: nil
        )
    }

    func applicationWillTerminate(_ notification: Notification) {
        unregister()
        if let handlerRef {
            RemoveEventHandler(handlerRef)
            self.handlerRef = nil
        }
    }

    @objc private func handleConfigure(_ note: Notification) {
        guard let info = note.userInfo else { return }
        if let enabled = info["enabled"] as? Bool, !enabled {
            unregister()
            return
        }
        if let keyCode = info["keyCode"] as? UInt32,
           let modifiers = info["modifiers"] as? UInt32
        {
            _ = register(keyCode: keyCode, modifiers: modifiers)
        }
    }

    private func installEventHandler() {
        var eventType = EventTypeSpec(
            eventClass: OSType(kEventClassKeyboard),
            eventKind: UInt32(kEventHotKeyPressed)
        )
        let selfPtr = Unmanaged.passUnretained(self).toOpaque()
        InstallEventHandler(
            GetApplicationEventTarget(),
            { _, event, userData -> OSStatus in
                guard let userData, let event else { return OSStatus(eventNotHandledErr) }
                var hkID = EventHotKeyID()
                let status = GetEventParameter(
                    event,
                    EventParamName(kEventParamDirectObject),
                    EventParamType(typeEventHotKeyID),
                    nil,
                    MemoryLayout<EventHotKeyID>.size,
                    nil,
                    &hkID
                )
                guard status == noErr else { return status }
                let helper = Unmanaged<HotkeyHelperDelegate>.fromOpaque(userData).takeUnretainedValue()
                if hkID.signature == helper.signature && hkID.id == helper.hotKeyID {
                    DistributedNotificationCenter.default().postNotificationName(
                        HotkeyHelperDelegate.summonNotification,
                        object: nil,
                        userInfo: ["timestamp": Date().timeIntervalSince1970],
                        deliverImmediately: true
                    )
                    return noErr
                }
                return OSStatus(eventNotHandledErr)
            },
            1,
            &eventType,
            selfPtr,
            &handlerRef
        )
    }

    private func register(keyCode: UInt32, modifiers: UInt32) -> OSStatus {
        unregister()
        let hkID = EventHotKeyID(signature: signature, id: hotKeyID)
        var ref: EventHotKeyRef?
        let status = RegisterEventHotKey(
            keyCode,
            modifiers,
            hkID,
            GetApplicationEventTarget(),
            0,
            &ref
        )
        if status == noErr {
            hotKeyRef = ref
        }
        return status
    }

    private func unregister() {
        if let hotKeyRef {
            UnregisterEventHotKey(hotKeyRef)
            self.hotKeyRef = nil
        }
    }
}

// Handle CLI probe cleanly without starting AppKit or registering hotkeys.
if CommandLine.arguments.contains("--lo-computer-probe") {
    #if arch(arm64)
    let arch = "arm64"
    #else
    let arch = "x64"
    #endif
    print("LOCAL_OPERATOR_COMPUTER_PROBE {\"ok\":true,\"proto\":1,\"platform\":\"darwin\",\"arch\":\"\(arch)\",\"bundle_id\":\"com.local-operator.computer.hotkey-helper\",\"version\":\"0.1.0\"}")
    exit(0)
}

let app = NSApplication.shared
app.setActivationPolicy(.prohibited)
let delegate = HotkeyHelperDelegate()
app.delegate = delegate
app.run()
