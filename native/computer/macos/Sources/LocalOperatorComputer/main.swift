import AppKit
import Foundation
import ComputerCore

// MARK: - CLI Argument Parsing (runs BEFORE NSApplication initialization)

let args = CommandLine.arguments

func flagValue(_ name: String) -> String? {
    guard let idx = args.firstIndex(of: name), idx + 1 < args.count else {
        return nil
    }
    return args[idx + 1]
}

// 1. `--lo-computer-probe`: MUST print exact JSON probe marker and exit 0 WITHOUT
//    opening windows, registering hotkeys, starting NSApplication, or requesting permissions!
if args.contains("--lo-computer-probe") {
    #if arch(arm64)
    let arch = "arm64"
    #else
    let arch = "x64"
    #endif
    let version = (Bundle.main.infoDictionary?["CFBundleShortVersionString"] as? String)
        ?? ComputerProtocol.defaultAppVersion
    let line = "LOCAL_OPERATOR_COMPUTER_PROBE {\"ok\":true,\"proto\":1,\"platform\":\"darwin\",\"arch\":\"\(arch)\",\"bundle_id\":\"\(ComputerProtocol.bundleID)\",\"version\":\"\(version)\"}"
    print(line)
    fflush(stdout)
    exit(0)
}

// QA never consults the user's profile implicitly; only an explicit fixture root
// opts these offscreen renders into the same initial read as the companion.
@MainActor func loadQAAccent() {
    guard let path = flagValue("--config-dir"), !path.isEmpty else { return }
    let store = DiscoveryStore(configDir: DiscoveryStore.defaultConfigDir(overridePath: path))
    ComputerAccent.apply(AccentMonitor.read(in: store.runDir))
}

// 2. `--render-qa-snapshots <dir>`: deterministic offscreen PNG generation for visual QA.
//    Runs strictly with `.prohibited` activation policy — NEVER orders any window on screen or steals focus!
if let outDirPath = flagValue("--render-qa-snapshots") {
    let app = NSApplication.shared
    app.setActivationPolicy(.prohibited)
    loadQAAccent()
    let outURL = URL(fileURLWithPath: (outDirPath as NSString).expandingTildeInPath, isDirectory: true)
    do {
        let artifacts = try MainActor.assumeIsolated {
            try QASnapshotRenderer.renderAll(to: outURL)
        }
        print("Rendered \(artifacts.count) QA snapshots into \(outURL.path)")
        for item in artifacts {
            print("  - \(item.filename) (\(item.pixelWidth)x\(item.pixelHeight) px @ \(item.scale)x)")
        }
        exit(0)
    } catch {
        fputs("Failed to render QA snapshots: \(error)\n", stderr)
        exit(1)
    }
}

// 2b. `--qa-render-cursor <dir>`: deterministic offscreen 2x Retina PNG snapshots of all
//     Skydive-style agent cursor modes on both dark and light backdrops + composite sheet.
//     Strictly headless (`.prohibited` activation policy) — ZERO visible windows or focus steals!
if let cursorOutPath = flagValue("--qa-render-cursor") {
    let app = NSApplication.shared
    app.setActivationPolicy(.prohibited)
    loadQAAccent()
    let outURL = URL(fileURLWithPath: (cursorOutPath as NSString).expandingTildeInPath, isDirectory: true)
    do {
        let artifacts = try MainActor.assumeIsolated {
            try QASnapshotRenderer.renderCursorSnapshots(to: outURL)
        }
        print("Rendered \(artifacts.count) cursor QA snapshots into \(outURL.path)")
        for item in artifacts {
            print("  - \(item.filename) (\(item.pixelWidth)x\(item.pixelHeight) px @ \(item.scale)x)")
        }
        exit(0)
    } catch {
        fputs("Failed to render cursor QA snapshots: \(error)\n", stderr)
        exit(1)
    }
}

// 3. `--verify-pill-editing`: 100% HEADLESS offscreen AppKit verification of D1 (PillTextField
//    typing, field editor attachment, IME marked text, Enter submit, draft preservation/restore),
//    D2 (1280x900 non-overlapping detached placement), D4 (ResponseCard NSAccessibility semantics),
//    and D5 (RTL layout mirroring). NEVER orders any window on screen or steals focus!
if args.contains("--verify-pill-editing") {
    let app = NSApplication.shared
    app.setActivationPolicy(.prohibited)
    let passed = MainActor.assumeIsolated {
        QASnapshotRenderer.runHeadlessAppKitVerification()
    }
    exit(passed ? 0 : 1)
}

// 3b. `--benchmark-actions [--output-json <path>]`: reproducible, memory-efficient native SLO 1
//     and hardware action benchmark suite running strictly headless (`.prohibited`) with zero focus theft.
if args.contains("--benchmark-actions") {
    let app = NSApplication.shared
    app.setActivationPolicy(.prohibited)
    do {
        let report = try MainActor.assumeIsolated {
            try ActionBenchmarkRunner.runAll()
        }
        let encoder = JSONEncoder()
        encoder.outputFormatting = [.prettyPrinted, .sortedKeys]
        let jsonData = try encoder.encode(report)
        if let outPath = flagValue("--output-json"), !outPath.isEmpty {
            let outURL = URL(fileURLWithPath: (outPath as NSString).expandingTildeInPath)
            try FileManager.default.createDirectory(at: outURL.deletingLastPathComponent(), withIntermediateDirectories: true)
            try jsonData.write(to: outURL, options: .atomic)
            print("BENCHMARK_ACTIONS_WRITTEN \(outURL.path)")
        } else if let text = String(data: jsonData, encoding: .utf8) {
            print(text)
        }
        fflush(stdout)
        exit(0)
    } catch {
        fputs("Failed to run native benchmarks: \(error)\n", stderr)
        exit(1)
    }
}

// 4. Standard LSUIElement background companion daemon mode.
//    Starts on pure CoreFoundation `CFRunLoopRun()` WITHOUT initializing `NSApplication.shared`
//    so idle/agent_tool daemons stay < 20 MB RSS; transparently transitions into `NSApplication.shared.run()`
//    on the first authorized `direct_ui` HUD, global hotkey, or onboarding request.
let isHeadless = args.contains("--headless")
let options = CompanionLaunchOptions(
    configDirOverride: flagValue("--config-dir"),
    controlKeyOverride: flagValue("--control-key"),
    controlKeyFileOverride: flagValue("--control-key-file"),
    shortcutOverride: flagValue("--shortcut"),
    disableHotkey: args.contains("--no-hotkey") || isHeadless,
    afterTCCRestart: args.contains("--after-tcc-restart"),
    openPermissionsWizard: args.contains("--permissions-wizard"),
    managedByHost: args.contains("--managed"),
    isHeadless: isHeadless
)

let delegate = CompanionAppDelegate(options: options)
if delegate.needsImmediateAppKit {
    delegate.bootAppKitAndRun(headless: isHeadless)
} else {
    delegate.startDaemonServicesIfNeeded()
    CFRunLoopRun()
    if delegate.shouldTransitionToAppKit {
        delegate.bootAppKitAndRun(headless: isHeadless)
    }
}
