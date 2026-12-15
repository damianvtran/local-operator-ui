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

// 2. `--render-qa-snapshots <dir>`: deterministic offscreen PNG generation for Wave 1 visual QA.
//    Never orders any window on screen or steals focus!
if let outDirPath = flagValue("--render-qa-snapshots") {
    let app = NSApplication.shared
    app.setActivationPolicy(.prohibited)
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

// 3. Standard LSUIElement background companion daemon mode.
let options = CompanionLaunchOptions(
    configDirOverride: flagValue("--config-dir"),
    controlKeyOverride: flagValue("--control-key"),
    afterTCCRestart: args.contains("--after-tcc-restart"),
    openPermissionsWizard: args.contains("--permissions-wizard")
)

let app = NSApplication.shared
app.setActivationPolicy(.accessory)
let delegate = CompanionAppDelegate(options: options)
app.delegate = delegate
app.run()
