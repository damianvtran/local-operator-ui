// swift-tools-version: 6.0
import Foundation
import PackageDescription

// On macOS CommandLineTools-only hosts (without Xcode.app), Swift 6.4's default
// swift-build plugin scanner can intermittently drop TestingMacros from explicit
// module builds. Passing the verified CLT dylib on the testTarget alone keeps
// plain `swift test` 100% deterministic without affecting library/app targets.
let cltTestingMacroPath = "/Library/Developer/CommandLineTools/usr/lib/swift/host/plugins/testing/libTestingMacros.dylib"
let testSwiftSettings: [SwiftSetting] = FileManager.default.fileExists(atPath: cltTestingMacroPath)
    ? [.unsafeFlags(["-load-plugin-library", cltTestingMacroPath])]
    : []

let package = Package(
    name: "LocalOperatorComputer",
    platforms: [
        .macOS(.v14)
    ],
    products: [
        .library(
            name: "ComputerCore",
            targets: ["ComputerCore"]
        ),
        .executable(
            name: "LocalOperatorComputer",
            targets: ["LocalOperatorComputer"]
        ),
        .executable(
            name: "LocalOperatorHotkeyHelper",
            targets: ["LocalOperatorHotkeyHelper"]
        ),
    ],
    targets: [
        .target(
            name: "ComputerCore",
            dependencies: [],
            path: "Sources/ComputerCore",
            linkerSettings: [
                .linkedFramework("CoreGraphics"),
                .linkedFramework("Network"),
                .linkedFramework("Security"),
                .linkedFramework("CryptoKit"),
            ]
        ),
        .executableTarget(
            name: "LocalOperatorComputer",
            dependencies: ["ComputerCore"],
            path: "Sources/LocalOperatorComputer",
            linkerSettings: [
                .linkedFramework("AppKit"),
                .linkedFramework("ApplicationServices"),
                .linkedFramework("ScreenCaptureKit"),
                .linkedFramework("CoreGraphics"),
                .linkedFramework("Carbon"),
                .linkedFramework("AVFoundation"),
                .linkedFramework("AudioToolbox"),
                .linkedFramework("CoreAudio"),
                .linkedFramework("ServiceManagement"),
                .linkedFramework("CryptoKit"),
                .linkedFramework("UniformTypeIdentifiers"),
                .linkedFramework("Vision"),
            ]
        ),
        .executableTarget(
            name: "LocalOperatorHotkeyHelper",
            dependencies: [],
            path: "Sources/LocalOperatorHotkeyHelper",
            linkerSettings: [
                .linkedFramework("AppKit"),
                .linkedFramework("Carbon"),
            ]
        ),
        .testTarget(
            name: "ComputerCoreTests",
            dependencies: ["ComputerCore", "LocalOperatorComputer"],
            path: "Tests/ComputerCoreTests",
            swiftSettings: testSwiftSettings
        ),
    ]
)
