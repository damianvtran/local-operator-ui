import CoreGraphics
import Foundation
import Testing
@testable import ComputerCore
@testable import LocalOperatorComputer

// MARK: - Minimal Mock Handlers for Recording HTTPServer Tests

/// Handler that intentionally does NOT override recording methods, verifying the default
/// extension throws HTTP 501 `capability_unsupported` so existing mocks stay source-compatible.
private final class DefaultRecordingFallbackHandler: ComputerHostHandler, @unchecked Sendable {
    func isReady() async -> Bool { true }
    func handleStatus(context: AuthenticatedRequestContext, params: StatusParams) async throws -> StatusResult {
        StatusResult(
            platform: "darwin", arch: "arm64", appVersion: "0.1.0",
            capabilities: ComputerProtocol.defaultCapabilities,
            permissions: PermissionsSnapshot(accessibility: .granted, screenRecording: .granted, microphone: .notDetermined, input: .granted),
            frontmostAppId: nil, displays: [], activeLease: nil, listening: false, captureTier: 0
        )
    }
    func handleApps(context: AuthenticatedRequestContext, params: AppsParams) async throws -> AppsResult {
        AppsResult(apps: [], focusedWindowId: nil)
    }
    func handleObserve(context: AuthenticatedRequestContext, params: ObserveParams) async throws -> ObservationResult {
        ObservationResult(observationId: "o1", target: params.target, capturedAt: 0, mode: params.mode, tree: nil, frame: nil, windowTitle: nil, secureInput: false)
    }
    func handleAct(context: AuthenticatedRequestContext, params: ActParams) async throws -> ActionReceipt {
        ActionReceipt(actionKind: params.action.kind, observationId: params.action.observationId)
    }
    func handleBatch(context: AuthenticatedRequestContext, params: BatchParams) async throws -> BatchResult {
        BatchResult(receipts: [], completed: 0, failedIndex: nil, remaining: 0)
    }
    func handleLease(context: AuthenticatedRequestContext, params: LeaseParams) async throws -> LeaseResult {
        LeaseResult(leaseId: "l1", lease: nil)
    }
    func handlePermissionsGuide(context: AuthenticatedRequestContext, params: PermissionsGuideParams) async throws -> PermissionsGuideResult {
        PermissionsGuideResult(permission: params.permission, state: .granted, opened: false, restartRequired: false, instructions: "")
    }
    func handleHUDShow(context: AuthenticatedRequestContext, params: HUDShowParams) async throws -> HUDVisibilityResult {
        HUDVisibilityResult(visible: true)
    }
    func handleHUDHide(context: AuthenticatedRequestContext, params: HUDHideParams) async throws -> HUDVisibilityResult {
        HUDVisibilityResult(visible: false)
    }
    func handleHUDDisplay(context: AuthenticatedRequestContext, params: HUDDisplayParams) async throws -> HUDDisplayResult {
        HUDDisplayResult(displayed: true)
    }
    func handleVoiceToggle(context: AuthenticatedRequestContext, params: VoiceToggleParams) async throws -> VoiceToggleResult {
        VoiceToggleResult(enabled: params.enabled, sessionId: context.sessionId)
    }
    func handleShortcutConfigure(context: AuthenticatedRequestContext, params: ShortcutConfigureParams) async throws -> ShortcutConfigureResult {
        ShortcutConfigureResult(ok: true, registered: false, shortcut: params.shortcut, enabled: params.enabled, error: nil)
    }
    func handleShortcutTest(context: AuthenticatedRequestContext, params: ShortcutTestParams) async throws -> ShortcutTestResult {
        ShortcutTestResult(ok: true, armed: false, registered: false, shortcut: "", deliveryCount: 0, lastDeliveredAt: nil)
    }
    func handleDirectEvents(context: AuthenticatedRequestContext, params: DirectEventsParams) async throws -> DirectEventsResult {
        DirectEventsResult(events: [], latestSeq: 0)
    }
    func handleDirectAck(context: AuthenticatedRequestContext, params: DirectAckParams) async throws -> DirectAckResult {
        DirectAckResult(ok: true, requestId: params.requestId)
    }
    func handleRestart(context: AuthenticatedRequestContext, params: RestartParams) async throws -> RestartResult {
        RestartResult(accepted: true, oldInstanceId: "old")
    }
}

private final class MockRecordingHostHandler: ComputerHostHandler, @unchecked Sendable {
    private let lock = NSLock()
    private var activeId: String?
    private var activePath: String?
    private var activeEventsPath: String?
    private var activeWidth: Int = 1920
    private var activeHeight: Int = 1080
    private var activeFPS: Int = 30
    private var unconsumedAutoStop: RecordStopResult?

    func isReady() async -> Bool { true }
    func handleStatus(context: AuthenticatedRequestContext, params: StatusParams) async throws -> StatusResult {
        StatusResult(
            platform: "darwin", arch: "arm64", appVersion: "0.1.0",
            capabilities: ComputerProtocol.defaultCapabilities,
            permissions: PermissionsSnapshot(accessibility: .granted, screenRecording: .granted, microphone: .notDetermined, input: .granted),
            frontmostAppId: nil, displays: [], activeLease: nil, listening: false, captureTier: 0
        )
    }
    func handleApps(context: AuthenticatedRequestContext, params: AppsParams) async throws -> AppsResult {
        AppsResult(apps: [], focusedWindowId: nil)
    }
    func handleObserve(context: AuthenticatedRequestContext, params: ObserveParams) async throws -> ObservationResult {
        ObservationResult(observationId: "o1", target: params.target, capturedAt: 0, mode: params.mode, tree: nil, frame: nil, windowTitle: nil, secureInput: false)
    }
    func handleAct(context: AuthenticatedRequestContext, params: ActParams) async throws -> ActionReceipt {
        ActionReceipt(actionKind: params.action.kind, observationId: params.action.observationId)
    }
    func handleBatch(context: AuthenticatedRequestContext, params: BatchParams) async throws -> BatchResult {
        BatchResult(receipts: [], completed: 0, failedIndex: nil, remaining: 0)
    }
    func handleLease(context: AuthenticatedRequestContext, params: LeaseParams) async throws -> LeaseResult {
        LeaseResult(leaseId: "l1", lease: nil)
    }
    func handlePermissionsGuide(context: AuthenticatedRequestContext, params: PermissionsGuideParams) async throws -> PermissionsGuideResult {
        PermissionsGuideResult(permission: params.permission, state: .granted, opened: false, restartRequired: false, instructions: "")
    }
    func handleHUDShow(context: AuthenticatedRequestContext, params: HUDShowParams) async throws -> HUDVisibilityResult {
        HUDVisibilityResult(visible: true)
    }
    func handleHUDHide(context: AuthenticatedRequestContext, params: HUDHideParams) async throws -> HUDVisibilityResult {
        HUDVisibilityResult(visible: false)
    }
    func handleHUDDisplay(context: AuthenticatedRequestContext, params: HUDDisplayParams) async throws -> HUDDisplayResult {
        HUDDisplayResult(displayed: true)
    }
    func handleVoiceToggle(context: AuthenticatedRequestContext, params: VoiceToggleParams) async throws -> VoiceToggleResult {
        VoiceToggleResult(enabled: params.enabled, sessionId: context.sessionId)
    }
    func handleShortcutConfigure(context: AuthenticatedRequestContext, params: ShortcutConfigureParams) async throws -> ShortcutConfigureResult {
        ShortcutConfigureResult(ok: true, registered: false, shortcut: params.shortcut, enabled: params.enabled, error: nil)
    }
    func handleShortcutTest(context: AuthenticatedRequestContext, params: ShortcutTestParams) async throws -> ShortcutTestResult {
        ShortcutTestResult(ok: true, armed: false, registered: false, shortcut: "", deliveryCount: 0, lastDeliveredAt: nil)
    }
    func handleDirectEvents(context: AuthenticatedRequestContext, params: DirectEventsParams) async throws -> DirectEventsResult {
        DirectEventsResult(events: [], latestSeq: 0)
    }
    func handleDirectAck(context: AuthenticatedRequestContext, params: DirectAckParams) async throws -> DirectAckResult {
        DirectAckResult(ok: true, requestId: params.requestId)
    }
    func handleRestart(context: AuthenticatedRequestContext, params: RestartParams) async throws -> RestartResult {
        RestartResult(accepted: true, oldInstanceId: "old")
    }

    func handleRecordStart(context: AuthenticatedRequestContext, params: RecordStartParams) async throws -> RecordStartResult {
        let id = "rec_mock_001"
        let eventsPath: String? = params.recordEvents
            ? String(params.path.dropLast(4)) + ".events.jsonl"
            : nil
        let alreadyActive = lock.withLock { () -> Bool in
            if activeId != nil { return true }
            activeId = id
            activePath = params.path
            activeEventsPath = eventsPath
            activeWidth = min(params.maxWidth, 1920)
            activeHeight = 1080
            activeFPS = params.fps
            unconsumedAutoStop = nil
            return false
        }
        if alreadyActive {
            throw ComputerAPIError(httpStatus: 409, code: RecordingErrorCode.recordingActive, message: "Already recording.")
        }
        return RecordStartResult(
            recordingId: id,
            path: params.path,
            eventsPath: eventsPath,
            scope: params.scope,
            appId: params.appId,
            windowId: params.windowId,
            width: min(params.maxWidth, 1920),
            height: 1080,
            fps: params.fps,
            showCursor: params.showCursor,
            timeoutS: params.timeoutS,
            maxBytes: params.maxBytes,
            startedAt: 1_797_350_000.0,
            captureBounds: Rect(x: 0, y: 0, width: 1440, height: 900),
            backingScale: 2.0
        )
    }

    func simulateAutoStop(status: RecordStopStatus = .timedOut) {
        lock.withLock {
            guard let id = activeId, let path = activePath else { return }
            unconsumedAutoStop = RecordStopResult(
                recordingId: id,
                path: path,
                eventsPath: activeEventsPath,
                status: status,
                durationS: 1.0,
                frameCount: 30,
                measuredFps: 30.0,
                bytes: 512_000,
                width: activeWidth,
                height: activeHeight,
                codec: "h264",
                droppedSecureFrames: 0,
                eventCount: 0,
                captureBounds: Rect(x: 0, y: 0, width: 1440, height: 900),
                backingScale: 2.0
            )
            activeId = nil
            activePath = nil
            activeEventsPath = nil
        }
    }

    func handleRecordStop(context: AuthenticatedRequestContext, params: RecordStopParams) async throws -> RecordStopResult {
        let stopped: RecordStopResult? = lock.withLock {
            if let id = activeId, let path = activePath {
                if let reqId = params.recordingId, reqId != id { return nil }
                let result = RecordStopResult(
                    recordingId: id,
                    path: path,
                    eventsPath: activeEventsPath,
                    status: .stopped,
                    durationS: 2.5,
                    frameCount: 75,
                    measuredFps: 30.0,
                    bytes: 2_100_000,
                    width: activeWidth,
                    height: activeHeight,
                    codec: "h264",
                    droppedSecureFrames: 0,
                    eventCount: 4,
                    captureBounds: Rect(x: 0, y: 0, width: 1440, height: 900),
                    backingScale: 2.0
                )
                activeId = nil
                activePath = nil
                activeEventsPath = nil
                unconsumedAutoStop = nil
                return result
            }
            if let receipt = unconsumedAutoStop {
                if let reqId = params.recordingId, reqId != receipt.recordingId { return nil }
                unconsumedAutoStop = nil
                return receipt
            }
            return nil
        }
        guard let stopped else {
            throw ComputerAPIError(httpStatus: 404, code: RecordingErrorCode.recordingNotFound, message: "No active recording.")
        }
        return stopped
    }

    func handleRecordStatus(context: AuthenticatedRequestContext, params: RecordStatusParams) async throws -> RecordStatusResult {
        lock.withLock {
            if let id = activeId {
                return RecordStatusResult(
                    active: true,
                    recordingId: id,
                    path: activePath,
                    eventsPath: activeEventsPath,
                    elapsedS: 1.25,
                    frameCount: 38,
                    bytes: 1_024_000,
                    width: activeWidth,
                    height: activeHeight,
                    fps: activeFPS,
                    lastStopped: unconsumedAutoStop
                )
            }
            return RecordStatusResult(
                active: false,
                recordingId: nil,
                path: nil,
                eventsPath: nil,
                elapsedS: 0.0,
                frameCount: 0,
                bytes: 0,
                width: nil,
                height: nil,
                fps: nil,
                lastStopped: unconsumedAutoStop
            )
        }
    }
}

// MARK: - Screen Recording Unit & HTTP Contract Tests

@Suite("ScreenRecordingTests")
struct ScreenRecordingTests {

    // MARK: 1. Capability & Protocol Constants

    @Test("ComputerProtocol advertises screen_recording_video without bumping protocol_version")
    func capabilityAdvertisedAndProtocolVersionStable() {
        #expect(ComputerProtocol.version == 1)
        #expect(ComputerProtocol.defaultCapabilities.contains("screen_recording_video"))
        #expect(ComputerProtocol.defaultCapabilities.contains("background_ax"))
    }

    // MARK: 2. Output Path Validator

    @Test("RecordingPathValidator rejects invalid, relative, traversal, symlink, and existing paths")
    func pathValidatorRejectsUnsafePaths() throws {
        let fm = FileManager.default
        let baseDir = fm.temporaryDirectory
            .appendingPathComponent("lop-rec-path-test-\(UUID().uuidString)", isDirectory: true)
        try fm.createDirectory(at: baseDir, withIntermediateDirectories: true)
        defer { try? fm.removeItem(at: baseDir) }

        // Empty / control chars / relative / non-mp4 / empty stem / traversal
        #expect(throws: RecordingPathValidationError.emptyPath) {
            try RecordingPathValidator.validateOutputPath("")
        }
        #expect(throws: RecordingPathValidationError.forbiddenCharacters) {
            try RecordingPathValidator.validateOutputPath("\(baseDir.path)/bad\0name.mp4")
        }
        #expect(throws: RecordingPathValidationError.forbiddenCharacters) {
            try RecordingPathValidator.validateOutputPath("\(baseDir.path)/bad\nname.mp4")
        }
        #expect(throws: RecordingPathValidationError.notAbsolute) {
            try RecordingPathValidator.validateOutputPath("demo.mp4")
        }
        #expect(throws: RecordingPathValidationError.notAbsolute) {
            try RecordingPathValidator.validateOutputPath("./demo.mp4")
        }
        #expect(throws: RecordingPathValidationError.invalidExtension) {
            try RecordingPathValidator.validateOutputPath("\(baseDir.path)/demo.mov")
        }
        #expect(throws: RecordingPathValidationError.invalidExtension) {
            try RecordingPathValidator.validateOutputPath("\(baseDir.path)/demo")
        }
        #expect(throws: RecordingPathValidationError.invalidExtension) {
            try RecordingPathValidator.validateOutputPath("\(baseDir.path)/demo.mp4/")
        }
        #expect(throws: RecordingPathValidationError.emptyFilenameStem) {
            try RecordingPathValidator.validateOutputPath("\(baseDir.path)/.mp4")
        }
        #expect(throws: RecordingPathValidationError.containsParentTraversal) {
            try RecordingPathValidator.validateOutputPath("\(baseDir.path)/../escape.mp4")
        }
        #expect(throws: RecordingPathValidationError.containsParentTraversal) {
            try RecordingPathValidator.validateOutputPath("\(baseDir.path)/sub/../../escape.mp4")
        }

        // Missing parent directory
        #expect(throws: RecordingPathValidationError.parentMissingOrNotDirectory) {
            try RecordingPathValidator.validateOutputPath("\(baseDir.path)/does-not-exist/out.mp4")
        }

        // Parent path is a regular file, not a directory
        let regFile = baseDir.appendingPathComponent("not-a-dir")
        try Data("x".utf8).write(to: regFile)
        #expect(throws: RecordingPathValidationError.parentMissingOrNotDirectory) {
            try RecordingPathValidator.validateOutputPath("\(regFile.path)/out.mp4")
        }

        // Direct symlink parent directory
        let realSub = baseDir.appendingPathComponent("real-sub", isDirectory: true)
        try fm.createDirectory(at: realSub, withIntermediateDirectories: true)
        let symParent = baseDir.appendingPathComponent("sym-parent")
        try fm.createSymbolicLink(atPath: symParent.path, withDestinationPath: realSub.path)
        #expect(throws: RecordingPathValidationError.parentIsSymlink) {
            try RecordingPathValidator.validateOutputPath("\(symParent.path)/out.mp4")
        }

        // Ancestor symlink directory (symlink/nested/out.mp4)
        let nestedDir = realSub.appendingPathComponent("nested", isDirectory: true)
        try fm.createDirectory(at: nestedDir, withIntermediateDirectories: true)
        #expect(throws: RecordingPathValidationError.parentIsSymlink) {
            try RecordingPathValidator.validateOutputPath("\(symParent.path)/nested/out.mp4")
        }

        // Consecutive slashes ('//', '///') and '.' segments must NEVER bypass symlink checks.
        #expect(throws: RecordingPathValidationError.invalidPath) {
            try RecordingPathValidator.validateOutputPath("\(symParent.path)//out.mp4")
        }
        #expect(throws: RecordingPathValidationError.invalidPath) {
            try RecordingPathValidator.validateOutputPath("\(symParent.path)///out.mp4")
        }
        #expect(throws: RecordingPathValidationError.invalidPath) {
            try RecordingPathValidator.validateOutputPath("\(symParent.path)//nested/out.mp4")
        }
        #expect(throws: RecordingPathValidationError.invalidPath) {
            try RecordingPathValidator.validateOutputPath("\(symParent.path)/./out.mp4")
        }
        #expect(throws: RecordingPathValidationError.invalidPath) {
            try RecordingPathValidator.validateOutputPath("/tmp//out.mp4")
        }
        #expect(throws: RecordingPathValidationError.invalidPath) {
            try RecordingPathValidator.validateOutputPath("/tmp/./out.mp4")
        }
        #expect(throws: RecordingPathValidationError.invalidPath) {
            try RecordingPathValidator.validateOutputPath("//\(baseDir.path)/out.mp4")
        }
        #expect(throws: RecordingPathValidationError.invalidPath) {
            try RecordingPathValidator.validateOutputPath("\(baseDir.path)//out.mp4")
        }
        #expect(throws: RecordingPathValidationError.invalidPath) {
            try RecordingPathValidator.validateOutputPath("\(baseDir.path)/./out.mp4")
        }

        // Defense-in-depth: validateParentAndAncestors trims trailing slashes before lstat so
        // POSIX cannot follow a trailing-slash symlink to S_IFDIR, and rejects direct /tmp.
        #expect(throws: RecordingPathValidationError.parentIsSymlink) {
            _ = try RecordingPathValidator.validateParentAndAncestors("\(symParent.path)/")
        }
        #expect(throws: RecordingPathValidationError.parentIsSymlink) {
            _ = try RecordingPathValidator.validateParentAndAncestors("\(symParent.path)///")
        }
        #expect(throws: RecordingPathValidationError.parentIsSymlink) {
            _ = try RecordingPathValidator.validateParentAndAncestors("\(symParent.path)/nested/")
        }
        #expect(throws: RecordingPathValidationError.parentIsSymlink) {
            _ = try RecordingPathValidator.validateParentAndAncestors("/tmp")
        }
        #expect(throws: RecordingPathValidationError.parentIsSymlink) {
            _ = try RecordingPathValidator.validateParentAndAncestors("/tmp/")
        }
        #expect(throws: RecordingPathValidationError.parentMissingOrNotDirectory) {
            _ = try RecordingPathValidator.validateParentAndAncestors("\(baseDir.path)/does-not-exist/")
        }
        let trimmedParent = try RecordingPathValidator.validateParentAndAncestors("\(baseDir.path)/")
        #expect(trimmedParent == baseDir.path)

        // Read-only parent directory (only test when not running as root)
        if geteuid() != 0 {
            let roDir = baseDir.appendingPathComponent("readonly", isDirectory: true)
            try fm.createDirectory(at: roDir, withIntermediateDirectories: true)
            try fm.setAttributes([.posixPermissions: 0o500], ofItemAtPath: roDir.path)
            defer { try? fm.setAttributes([.posixPermissions: 0o700], ofItemAtPath: roDir.path) }
            #expect(throws: RecordingPathValidationError.parentNotWritable) {
                try RecordingPathValidator.validateOutputPath("\(roDir.path)/out.mp4")
            }
        }

        // Existing target video file
        let existingVideo = baseDir.appendingPathComponent("existing.mp4")
        try Data("mp4".utf8).write(to: existingVideo)
        #expect(throws: RecordingPathValidationError.targetAlreadyExists) {
            try RecordingPathValidator.validateOutputPath(existingVideo.path)
        }

        // Target symlink (live and dangling)
        let liveSymTarget = baseDir.appendingPathComponent("live-link.mp4")
        try fm.createSymbolicLink(atPath: liveSymTarget.path, withDestinationPath: existingVideo.path)
        #expect(throws: RecordingPathValidationError.targetIsSymlink) {
            try RecordingPathValidator.validateOutputPath(liveSymTarget.path)
        }

        let danglingSymTarget = baseDir.appendingPathComponent("dangling-link.mp4")
        try fm.createSymbolicLink(atPath: danglingSymTarget.path, withDestinationPath: "\(baseDir.path)/nonexistent.mp4")
        #expect(throws: RecordingPathValidationError.targetIsSymlink) {
            try RecordingPathValidator.validateOutputPath(danglingSymTarget.path)
        }

        // Existing sidecar file & symlink sidecar when recordEvents == true
        let existingSidecar = baseDir.appendingPathComponent("clip1.events.jsonl")
        try Data("{}\n".utf8).write(to: existingSidecar)
        #expect(throws: RecordingPathValidationError.sidecarAlreadyExists) {
            try RecordingPathValidator.validateOutputPath("\(baseDir.path)/clip1.mp4", recordEvents: true)
        }
        // Allowed when recordEvents == false
        let noEvents = try RecordingPathValidator.validateOutputPath("\(baseDir.path)/clip1.mp4", recordEvents: false)
        #expect(noEvents.videoPath == "\(baseDir.path)/clip1.mp4")
        #expect(noEvents.eventsPath == nil)

        let symSidecar = baseDir.appendingPathComponent("clip2.events.jsonl")
        try fm.createSymbolicLink(atPath: symSidecar.path, withDestinationPath: "\(baseDir.path)/missing.jsonl")
        #expect(throws: RecordingPathValidationError.sidecarIsSymlink) {
            try RecordingPathValidator.validateOutputPath("\(baseDir.path)/clip2.mp4", recordEvents: true)
        }
    }

    @Test("RecordingPathValidator accepts valid .mp4/.MP4 paths and computes sidecar path")
    func pathValidatorAcceptsValidPaths() throws {
        let fm = FileManager.default
        let baseDir = fm.temporaryDirectory
            .appendingPathComponent("lop-rec-valid-\(UUID().uuidString)", isDirectory: true)
        try fm.createDirectory(at: baseDir, withIntermediateDirectories: true)
        defer { try? fm.removeItem(at: baseDir) }

        let p1 = "\(baseDir.path)/demo.run.mp4"
        let res1 = try RecordingPathValidator.validateOutputPath(p1, recordEvents: true)
        #expect(res1.videoPath == p1)
        #expect(res1.eventsPath == "\(baseDir.path)/demo.run.events.jsonl")
        #expect(res1.stem == "demo.run")

        // Case-insensitive .MP4 extension
        let p2 = "\(baseDir.path)/UPPER_CASE.MP4"
        let res2 = try RecordingPathValidator.validateOutputPath(p2, recordEvents: true)
        #expect(res2.videoPath == p2)
        #expect(res2.eventsPath == "\(baseDir.path)/UPPER_CASE.events.jsonl")
    }

    // MARK: 3. H.264 Geometry & Bitrate Computation

    @Test("RecordingGeometry computes H.264-safe even dimensions preserving aspect ratio")
    func encodedSizeGeometry() {
        // Retina 14" MacBook Pro (3024x1964) capped at 1920 -> 1964*(1920/3024) = 1246.984 -> nearest even 1246
        let retina = RecordingGeometry.computeEncodedSize(nativeWidth: 3024, nativeHeight: 1964, maxWidth: 1920)
        #expect(retina.width == 1920)
        #expect(retina.height == 1246)
        #expect(retina.width % 2 == 0 && retina.height % 2 == 0)

        // 4K 16:9 capped at 1920 -> exact 1080p
        let uhd1080 = RecordingGeometry.computeEncodedSize(nativeWidth: 3840, nativeHeight: 2160, maxWidth: 1920)
        #expect(uhd1080.width == 1920 && uhd1080.height == 1080)

        // 4K 16:9 capped at 3840 -> native 4K
        let uhdNative = RecordingGeometry.computeEncodedSize(nativeWidth: 3840, nativeHeight: 2160, maxWidth: 3840)
        #expect(uhdNative.width == 3840 && uhdNative.height == 2160)

        // Portrait odd dimensions below maxWidth -> rounded down to even, no upscale
        let portraitSmall = RecordingGeometry.computeEncodedSize(nativeWidth: 901, nativeHeight: 1603, maxWidth: 1920)
        #expect(portraitSmall.width == 900 && portraitSmall.height == 1602)

        // Portrait wider than maxWidth
        let portraitLarge = RecordingGeometry.computeEncodedSize(nativeWidth: 2001, nativeHeight: 4002, maxWidth: 1000)
        #expect(portraitLarge.width == 1000 && portraitLarge.height == 2000)

        // Ultrawide 5120x1440 capped at 1920 -> 1920x540
        let ultrawide = RecordingGeometry.computeEncodedSize(nativeWidth: 5120, nativeHeight: 1440, maxWidth: 1920)
        #expect(ultrawide.width == 1920 && ultrawide.height == 540)

        // Small odd window
        let small = RecordingGeometry.computeEncodedSize(nativeWidth: 301, nativeHeight: 199, maxWidth: 1920)
        #expect(small.width == 300 && small.height == 198)

        // Degenerate / extreme aspect ratios stay >= 2 and even
        let tiny = RecordingGeometry.computeEncodedSize(nativeWidth: 1, nativeHeight: 1, maxWidth: 480)
        #expect(tiny.width == 2 && tiny.height == 2)

        let thin = RecordingGeometry.computeEncodedSize(nativeWidth: 4000, nativeHeight: 4, maxWidth: 480)
        #expect(thin.width == 480 && thin.height == 2)
    }

    @Test("RecordingBitrate scales crisply for 1080p30/60 and stays bounded")
    func targetBitrateBounds() {
        let b1080p30 = RecordingBitrate.targetBitrate(width: 1920, height: 1080, fps: 30)
        let b1080p60 = RecordingBitrate.targetBitrate(width: 1920, height: 1080, fps: 60)
        let b4k60 = RecordingBitrate.targetBitrate(width: 3840, height: 2160, fps: 60)
        let bTiny = RecordingBitrate.targetBitrate(width: 320, height: 240, fps: 5)

        #expect((6_000_000...8_000_000).contains(b1080p30))
        #expect((9_000_000...11_000_000).contains(b1080p60))
        #expect(b1080p60 > b1080p30)
        #expect(b4k60 == RecordingBitrate.maxBitrate)
        #expect(bTiny == RecordingBitrate.minBitrate)
    }

    // MARK: 4. Codable Wire Contract Round-Trips & Validation

    @Test("Recording wire models round-trip with exact snake_case keys and parameter bounds")
    func wireModelsCodableRoundTripAndValidation() throws {
        // Default display scope when neither app_id nor window_id provided
        let minJSON = Data(#"{"path":"/private/tmp/out.mp4"}"#.utf8)
        let minParams = try JSONDecoder().decode(RecordStartParams.self, from: minJSON)
        #expect(minParams.path == "/private/tmp/out.mp4")
        #expect(minParams.scope == .display)
        #expect(minParams.appId == nil)
        #expect(minParams.windowId == nil)
        #expect(minParams.fps == 30)
        #expect(minParams.maxWidth == 1920)
        #expect(minParams.showCursor == true)
        #expect(minParams.timeoutS == 120)
        #expect(minParams.maxBytes == 67_108_864)
        #expect(minParams.recordEvents == true)

        // Default window scope when app_id or window_id is provided
        let appJSON = Data(#"{"path":"/private/tmp/out.mp4","app_id":"com.apple.Safari"}"#.utf8)
        let appParams = try JSONDecoder().decode(RecordStartParams.self, from: appJSON)
        #expect(appParams.scope == .window)
        #expect(appParams.appId == "com.apple.Safari")

        let winJSON = Data(#"{"path":"/private/tmp/out.mp4","window_id":"42"}"#.utf8)
        let winParams = try JSONDecoder().decode(RecordStartParams.self, from: winJSON)
        #expect(winParams.scope == .window)
        #expect(winParams.windowId == "42")

        // Explicit display scope with no app_id/window_id succeeds
        let explicitDisplay = Data(#"{"path":"/private/tmp/out.mp4","scope":"display"}"#.utf8)
        let displayParams = try JSONDecoder().decode(RecordStartParams.self, from: explicitDisplay)
        #expect(displayParams.scope == .display)

        // Reject invalid parameters
        let badPayloads: [String] = [
            #"{}"#, // missing path
            #"{"path":"/a.mp4","unknown_key":1}"#, // unknown field
            #"{"path":"/a.mp4","scope":"window"}"#, // window scope with neither app_id nor window_id
            #"{"path":"/a.mp4","scope":"display","app_id":"com.apple.Safari"}"#, // display scope combined with app_id
            #"{"path":"/a.mp4","scope":"display","window_id":"42"}"#, // display scope combined with window_id
            #"{"path":"/a.mp4","fps":4}"#, // fps below 5
            #"{"path":"/a.mp4","fps":61}"#, // fps above 60
            #"{"path":"/a.mp4","max_width":1919}"#, // odd max_width
            #"{"path":"/a.mp4","max_width":478}"#, // below 480
            #"{"path":"/a.mp4","max_width":3842}"#, // above 3840
            #"{"path":"/a.mp4","timeout_s":0}"#, // below 1
            #"{"path":"/a.mp4","timeout_s":601}"#, // above 600
            #"{"path":"/a.mp4","max_bytes":1048575}"#, // below 1 MiB
            #"{"path":"/a.mp4","max_bytes":268435457}"#, // above 256 MiB
            #"{"path":"/a.mp4","show_cursor":"yes"}"#, // wrong type
            #"{"path":"/a.mp4","record_events":1}"#, // wrong type
        ]
        for raw in badPayloads {
            #expect(throws: Error.self) {
                _ = try JSONDecoder().decode(RecordStartParams.self, from: Data(raw.utf8))
            }
        }

        // Round-trip RecordStartResult and verify snake_case keys
        let bounds = Rect(x: 10, y: 20, width: 1280, height: 720)
        let startRes = RecordStartResult(
            recordingId: "rec_abc",
            path: "/private/tmp/demo.mp4",
            eventsPath: "/private/tmp/demo.events.jsonl",
            scope: .window,
            appId: "com.apple.TextEdit",
            windowId: "101",
            width: 1280,
            height: 720,
            fps: 30,
            showCursor: true,
            timeoutS: 120,
            maxBytes: 67_108_864,
            startedAt: 1_797_350_000.5,
            captureBounds: bounds,
            backingScale: 2.0
        )
        let startData = try JSONEncoder().encode(startRes)
        let startDict = try #require(try JSONSerialization.jsonObject(with: startData) as? [String: Any])
        #expect(startDict["recording_id"] as? String == "rec_abc")
        #expect(startDict["events_path"] as? String == "/private/tmp/demo.events.jsonl")
        #expect(startDict["app_id"] as? String == "com.apple.TextEdit")
        #expect(startDict["window_id"] as? String == "101")
        #expect(startDict["show_cursor"] as? Bool == true)
        #expect(startDict["timeout_s"] as? Int == 120)
        #expect(startDict["max_bytes"] as? Int == 67_108_864)
        #expect(startDict["backing_scale"] as? Double == 2.0)
        #expect(startDict["capture_bounds"] != nil)
        #expect(try JSONDecoder().decode(RecordStartResult.self, from: startData) == startRes)

        // Round-trip RecordStopResult and all stop status raw values
        let allStatuses: [(RecordStopStatus, String)] = [
            (.stopped, "stopped"),
            (.timedOut, "timed_out"),
            (.maxBytes, "max_bytes"),
            (.secureInputStopped, "secure_input_stopped"),
            (.streamError, "stream_error"),
        ]
        for (status, raw) in allStatuses {
            #expect(status.rawValue == raw)
            let stopRes = RecordStopResult(
                recordingId: "rec_abc",
                path: "/private/tmp/demo.mp4",
                eventsPath: nil,
                status: status,
                durationS: 5.0,
                frameCount: 150,
                measuredFps: 30.0,
                bytes: 4_000_000,
                width: 1280,
                height: 720,
                codec: "h264",
                droppedSecureFrames: 2,
                eventCount: 10,
                captureBounds: bounds,
                backingScale: 2.0
            )
            let stopData = try JSONEncoder().encode(stopRes)
            let stopDict = try #require(try JSONSerialization.jsonObject(with: stopData) as? [String: Any])
            #expect(stopDict["status"] as? String == raw)
            #expect(stopDict["duration_s"] as? Double == 5.0)
            #expect(stopDict["frame_count"] as? Int == 150)
            #expect(stopDict["measured_fps"] as? Double == 30.0)
            #expect(stopDict["dropped_secure_frames"] as? Int == 2)
            #expect(stopDict["event_count"] as? Int == 10)
            #expect(stopDict["backing_scale"] as? Double == 2.0)
            #expect(try JSONDecoder().decode(RecordStopResult.self, from: stopData) == stopRes)
        }

        // Round-trip RecordStatusResult & strict RecordStatusParams / RecordStopParams
        let statusRes = RecordStatusResult(
            active: false,
            recordingId: nil,
            path: nil,
            eventsPath: nil,
            elapsedS: 0.0,
            frameCount: 0,
            bytes: 0,
            width: nil,
            height: nil,
            fps: nil,
            lastStopped: nil
        )
        let statusData = try JSONEncoder().encode(statusRes)
        let statusStr = try #require(String(data: statusData, encoding: .utf8))
        #expect(statusStr.contains("\"last_stopped\":null"))
        #expect(statusStr.contains("\"elapsed_s\":0"))
        #expect(try JSONDecoder().decode(RecordStatusResult.self, from: statusData) == statusRes)

        _ = try JSONDecoder().decode(RecordStatusParams.self, from: Data("{}".utf8))
        #expect(throws: Error.self) {
            _ = try JSONDecoder().decode(RecordStatusParams.self, from: Data(#"{"extra":1}"#.utf8))
        }
        let stopNull = try JSONDecoder().decode(RecordStopParams.self, from: Data("{}".utf8))
        #expect(stopNull.recordingId == nil)
        let stopWithId = try JSONDecoder().decode(RecordStopParams.self, from: Data(#"{"recording_id":"rec_1"}"#.utf8))
        #expect(stopWithId.recordingId == "rec_1")
        #expect(throws: Error.self) {
            _ = try JSONDecoder().decode(RecordStopParams.self, from: Data(#"{"recording_id":""}"#.utf8))
        }
    }

    // MARK: 5. Event Sidecar Writer Security & Thread Safety

    @Test("RecordingEventWriter produces valid JSONL and never leaks typed or pasted text")
    func eventSidecarWriterRedactsRawTextAndIsThreadSafe() async throws {
        let fm = FileManager.default
        let baseDir = fm.temporaryDirectory
            .appendingPathComponent("lop-rec-events-\(UUID().uuidString)", isDirectory: true)
        try fm.createDirectory(at: baseDir, withIntermediateDirectories: true)
        defer { try? fm.removeItem(at: baseDir) }

        let sidecarPath = "\(baseDir.path)/demo.events.jsonl"
        let writer = try RecordingEventWriter(path: sidecarPath)

        // O_EXCL refuses opening a second writer at the same path
        #expect(throws: RecordingPathValidationError.self) {
            _ = try RecordingEventWriter(path: sidecarPath)
        }

        let secretTyped = "SUPER_SECRET_PASSWORD_98765"
        let secretPasted = "BEARER_TOKEN_DO_NOT_LEAK_XYZ"
        let secretAX = "CONFIDENTIAL_AX_FIELD_VALUE"
        let bounds = Rect(x: 0, y: 0, width: 1440, height: 900)

        let events: [RecordingActionEvent] = [
            .fromAction(
                .click(observationId: "o1", frameId: "f1", x: 100, y: 200, button: .left, modifiers: []),
                tMs: 10, appId: "com.apple.Safari", windowId: "12",
                desktopPoint: CGPoint(x: 150, y: 260), captureBounds: bounds
            ),
            .fromAction(
                .type(observationId: "o1", text: secretTyped),
                tMs: 25, appId: "com.apple.Safari", windowId: "12",
                desktopPoint: nil, captureBounds: bounds
            ),
            .fromAction(
                .pasteText(observationId: "o1", text: secretPasted, keys: ["meta", "v"], clipboardPolicy: "overwrite"),
                tMs: 40, appId: "com.apple.Safari", windowId: "12",
                desktopPoint: nil, captureBounds: bounds
            ),
            .fromAction(
                .axAction(observationId: "o1", ref: "e1", axOp: .setValue, value: secretAX),
                tMs: 55, appId: "com.apple.Safari", windowId: "12",
                desktopPoint: nil, captureBounds: bounds
            ),
            .fromAction(
                .key(observationId: "o1", keys: ["meta", "enter"], phase: .press),
                tMs: 70, appId: "com.apple.Safari", windowId: "12",
                desktopPoint: nil, captureBounds: bounds
            ),
            .secureInputSkipped(tMs: 85, appId: "com.apple.Safari", windowId: "12", captureBounds: bounds),
        ]

        // Write concurrently from multiple tasks to verify lock serialization produces valid JSONL.
        await withTaskGroup(of: Void.self) { group in
            for ev in events {
                group.addTask {
                    writer.append(ev)
                }
            }
        }
        writer.close()

        #expect(writer.count == events.count)

        let rawContent = try String(contentsOfFile: sidecarPath, encoding: .utf8)
        // Hard security invariant: zero secret strings anywhere in the sidecar!
        #expect(!rawContent.contains(secretTyped))
        #expect(!rawContent.contains(secretPasted))
        #expect(!rawContent.contains(secretAX))

        let lines = rawContent.split(separator: "\n", omittingEmptySubsequences: true)
        #expect(lines.count == events.count)

        var decodedKinds = Set<String>()
        for line in lines {
            let ev = try JSONDecoder().decode(RecordingActionEvent.self, from: Data(line.utf8))
            decodedKinds.insert(ev.kind)
            if ev.kind == "type" {
                #expect(ev.textLen == secretTyped.count)
                #expect(ev.key == nil)
            } else if ev.kind == "paste_text" {
                #expect(ev.textLen == secretPasted.count)
                #expect(ev.key == "meta+v")
            } else if ev.kind == "ax_action" {
                #expect(ev.textLen == secretAX.count)
                #expect(ev.key == "set_value")
            } else if ev.kind == "click" {
                #expect(ev.x == 150.0 && ev.y == 260.0)
                #expect(ev.button == "left")
            }
        }
        #expect(decodedKinds == Set(["click", "type", "paste_text", "ax_action", "key", "secure_input_skipped"]))
    }

    // MARK: 6. HTTPServer Routing, Auth & Default Delegate Fallback

    @Test("ComputerHTTPServer enforces auth and default capability_unsupported on /record/*")
    func httpServerRecordingAuthAndDefaultFallback() async throws {
        let instanceId = "inst-\(UUID().uuidString.lowercased())"
        let sessionKey = DiscoveryStore.generateHexKey()
        let controlKey = DiscoveryStore.generateHexKey()
        let server = ComputerHTTPServer(
            instanceId: instanceId,
            sessionKey: sessionKey,
            controlKey: controlKey,
            handler: DefaultRecordingFallbackHandler()
        )
        let port = try await server.start()
        let session = URLSession(configuration: .ephemeral)
        defer { session.invalidateAndCancel(); server.stop() }

        let baseURL = URL(string: "http://127.0.0.1:\(port)")!

        func post(path: String, params: String, key: String? = sessionKey, inst: String? = instanceId) async throws -> (Int, Data) {
            var req = URLRequest(url: baseURL.appendingPathComponent(path))
            req.httpMethod = "POST"
            req.setValue("application/json", forHTTPHeaderField: "Content-Type")
            if let key { req.setValue(key, forHTTPHeaderField: ComputerProtocol.keyHeader) }
            if let inst { req.setValue(inst, forHTTPHeaderField: ComputerProtocol.instanceHeader) }
            req.httpBody = Data("""
            {"proto":1,"request_id":"req_rec","invocation_source":"agent_tool","session_id":"s1","params":\(params)}
            """.utf8)
            let (data, resp) = try await session.data(for: req)
            return ((resp as? HTTPURLResponse)?.statusCode ?? 0, data)
        }

        // Unauthenticated -> 401 unauthorized
        let (noAuthCode, noAuthData) = try await post(path: "record/status", params: "{}", key: nil)
        #expect(noAuthCode == 401)
        #expect(try JSONDecoder().decode(ErrorEnvelope.self, from: noAuthData).error.code == "unauthorized")

        // Wrong instance -> 409 instance_mismatch
        let (badInstCode, badInstData) = try await post(path: "record/status", params: "{}", inst: "wrong-inst")
        #expect(badInstCode == 409)
        #expect(try JSONDecoder().decode(ErrorEnvelope.self, from: badInstData).error.code == "instance_mismatch")

        // Default ComputerHostHandler throws 501 capability_unsupported on all three endpoints
        let (startCode, startData) = try await post(path: "record/start", params: #"{"path":"/private/tmp/a.mp4"}"#)
        #expect(startCode == 501)
        #expect(try JSONDecoder().decode(ErrorEnvelope.self, from: startData).error.code == "capability_unsupported")

        let (statusCode, statusData) = try await post(path: "record/status", params: "{}")
        #expect(statusCode == 501)
        #expect(try JSONDecoder().decode(ErrorEnvelope.self, from: statusData).error.code == "capability_unsupported")

        let (stopCode, stopData) = try await post(path: "record/stop", params: "{}")
        #expect(stopCode == 501)
        #expect(try JSONDecoder().decode(ErrorEnvelope.self, from: stopData).error.code == "capability_unsupported")
    }

    @Test("ComputerHTTPServer round-trips /record/start, /record/status, and /record/stop with mock delegate")
    func httpServerRecordingMockRoundTrip() async throws {
        let instanceId = "inst-\(UUID().uuidString.lowercased())"
        let sessionKey = DiscoveryStore.generateHexKey()
        let controlKey = DiscoveryStore.generateHexKey()
        let mockHandler = MockRecordingHostHandler()
        let server = ComputerHTTPServer(
            instanceId: instanceId,
            sessionKey: sessionKey,
            controlKey: controlKey,
            handler: mockHandler
        )
        let port = try await server.start()
        let session = URLSession(configuration: .ephemeral)
        defer { session.invalidateAndCancel(); server.stop() }

        let baseURL = URL(string: "http://127.0.0.1:\(port)")!

        func post(path: String, params: String) async throws -> (Int, Data) {
            var req = URLRequest(url: baseURL.appendingPathComponent(path))
            req.httpMethod = "POST"
            req.setValue("application/json", forHTTPHeaderField: "Content-Type")
            req.setValue(sessionKey, forHTTPHeaderField: ComputerProtocol.keyHeader)
            req.setValue(instanceId, forHTTPHeaderField: ComputerProtocol.instanceHeader)
            req.httpBody = Data("""
            {"proto":1,"request_id":"req_mock","invocation_source":"agent_tool","session_id":"s1","params":\(params)}
            """.utf8)
            let (data, resp) = try await session.data(for: req)
            return ((resp as? HTTPURLResponse)?.statusCode ?? 0, data)
        }

        // Invalid params (odd max_width) -> 400 invalid_params
        let (badCode, badData) = try await post(path: "record/start", params: #"{"path":"/private/tmp/a.mp4","max_width":1919}"#)
        #expect(badCode == 400)
        #expect(try JSONDecoder().decode(ErrorEnvelope.self, from: badData).error.code == "invalid_params")

        // Stop before start -> 404 recording_not_found
        let (earlyStopCode, earlyStopData) = try await post(path: "record/stop", params: "{}")
        #expect(earlyStopCode == 404)
        #expect(try JSONDecoder().decode(ErrorEnvelope.self, from: earlyStopData).error.code == "recording_not_found")

        // Start recording -> 200
        let (startCode, startData) = try await post(
            path: "record/start",
            params: #"{"path":"/private/tmp/demo.mp4","fps":30,"max_width":1920,"show_cursor":true,"record_events":true}"#
        )
        #expect(startCode == 200)
        let startEnv = try JSONDecoder().decode(SuccessEnvelope<RecordStartResult>.self, from: startData)
        #expect(startEnv.ok == true)
        #expect(startEnv.result.recordingId == "rec_mock_001")
        #expect(startEnv.result.scope == .display)
        #expect(startEnv.result.eventsPath == "/private/tmp/demo.events.jsonl")

        // Duplicate start -> 409 recording_active
        let (dupCode, dupData) = try await post(path: "record/start", params: #"{"path":"/private/tmp/demo2.mp4"}"#)
        #expect(dupCode == 409)
        #expect(try JSONDecoder().decode(ErrorEnvelope.self, from: dupData).error.code == "recording_active")

        // Status while active -> 200 active == true
        let (statusCode, statusData) = try await post(path: "record/status", params: "{}")
        #expect(statusCode == 200)
        let statusEnv = try JSONDecoder().decode(SuccessEnvelope<RecordStatusResult>.self, from: statusData)
        #expect(statusEnv.result.active == true)
        #expect(statusEnv.result.recordingId == "rec_mock_001")
        #expect(statusEnv.result.frameCount == 38)

        // Stop recording -> 200
        let (stopCode, stopData) = try await post(path: "record/stop", params: #"{"recording_id":"rec_mock_001"}"#)
        #expect(stopCode == 200)
        let stopEnv = try JSONDecoder().decode(SuccessEnvelope<RecordStopResult>.self, from: stopData)
        #expect(stopEnv.result.status == .stopped)
        #expect(stopEnv.result.codec == "h264")
        #expect(stopEnv.result.frameCount == 75)

        // Status after explicit stop -> active == false, last_stopped == nil (no stale receipt)
        let (afterCode, afterData) = try await post(path: "record/status", params: "{}")
        #expect(afterCode == 200)
        let afterEnv = try JSONDecoder().decode(SuccessEnvelope<RecordStatusResult>.self, from: afterData)
        #expect(afterEnv.result.active == false)
        #expect(afterEnv.result.lastStopped == nil)

        // Start a second session and simulate an auto-stop (timed_out):
        // status().last_stopped MUST surface the unconsumed auto-stop receipt until collected via /record/stop.
        let (start2Code, _) = try await post(path: "record/start", params: #"{"path":"/private/tmp/demo_auto.mp4"}"#)
        #expect(start2Code == 200)
        mockHandler.simulateAutoStop(status: .timedOut)

        let (autoStatusCode, autoStatusData) = try await post(path: "record/status", params: "{}")
        #expect(autoStatusCode == 200)
        let autoStatusEnv = try JSONDecoder().decode(SuccessEnvelope<RecordStatusResult>.self, from: autoStatusData)
        #expect(autoStatusEnv.result.active == false)
        #expect(autoStatusEnv.result.lastStopped?.recordingId == "rec_mock_001")
        #expect(autoStatusEnv.result.lastStopped?.status == .timedOut)

        // Collecting the auto-stop receipt via /record/stop clears status().last_stopped
        let (collectCode, collectData) = try await post(path: "record/stop", params: "{}")
        #expect(collectCode == 200)
        let collectEnv = try JSONDecoder().decode(SuccessEnvelope<RecordStopResult>.self, from: collectData)
        #expect(collectEnv.result.status == .timedOut)

        let (clearedCode, clearedData) = try await post(path: "record/status", params: "{}")
        #expect(clearedCode == 200)
        let clearedEnv = try JSONDecoder().decode(SuccessEnvelope<RecordStatusResult>.self, from: clearedData)
        #expect(clearedEnv.result.active == false)
        #expect(clearedEnv.result.lastStopped == nil)

        // Repeat /record/stop after collection -> 404 recording_not_found
        let (repeatStopCode, repeatStopData) = try await post(path: "record/stop", params: "{}")
        #expect(repeatStopCode == 404)
        #expect(try JSONDecoder().decode(ErrorEnvelope.self, from: repeatStopData).error.code == "recording_not_found")
    }

    // MARK: 7. ScreenRecordingEngine Lifecycle, Secure Input & Stride Regression Tests

    @Test("ScreenRecordingEngine status exposes only unconsumed auto-stop receipts and clears on collection")
    func engineLastStoppedUnconsumedReceiptSemantics() async throws {
        let engine = ScreenRecordingEngine(policy: PolicyEngine())
        #expect(engine.status().active == false)
        #expect(engine.status().lastStopped == nil)

        let autoReceipt = RecordStopResult(
            recordingId: "rec_auto_123",
            path: "/private/tmp/auto.mp4",
            eventsPath: nil,
            status: .timedOut,
            durationS: 1.0,
            frameCount: 30,
            measuredFps: 30.0,
            bytes: 120_000,
            width: 1280,
            height: 720,
            codec: RecordingConstants.codecName,
            droppedSecureFrames: 0,
            eventCount: 0,
            captureBounds: Rect(x: 0, y: 0, width: 1280, height: 720),
            backingScale: 2.0
        )
        engine.storeUnconsumedAutoStopReceipt(autoReceipt)

        // Unconsumed auto-stop receipt is surfaced by status()
        let beforeCollect = engine.status()
        #expect(beforeCollect.active == false)
        #expect(beforeCollect.lastStopped == autoReceipt)

        // Wrong recording_id does NOT consume or clear the receipt
        do {
            _ = try await engine.stopRecording(params: RecordStopParams(recordingId: "rec_other"))
            Issue.record("Expected recording_not_found for mismatched recording_id")
        } catch let apiErr as ComputerAPIError {
            #expect(apiErr.httpStatus == 404)
            #expect(apiErr.code == RecordingErrorCode.recordingNotFound)
        }
        #expect(engine.status().lastStopped == autoReceipt)

        // Collecting via stopRecording returns receipt and clears status().lastStopped
        let collected = try await engine.stopRecording(params: RecordStopParams())
        #expect(collected == autoReceipt)
        #expect(engine.status().lastStopped == nil)

        // Second stopRecording returns 404 recording_not_found
        do {
            _ = try await engine.stopRecording(params: RecordStopParams())
            Issue.record("Expected recording_not_found after auto-stop receipt was consumed")
        } catch let apiErr as ComputerAPIError {
            #expect(apiErr.httpStatus == 404)
            #expect(apiErr.code == RecordingErrorCode.recordingNotFound)
        }
    }

    @Test("ScreenRecordingEngine serializes concurrent stopRecording against in-flight startup")
    func engineSerializesStopWhileStartupInProgress() async throws {
        let engine = ScreenRecordingEngine(policy: PolicyEngine())

        // Reserve startup slot (simulating SCStream.startCapture() in flight)
        try engine.beginStartupReservation()
        #expect(engine.isRecording == false)
        #expect(engine.status().active == false)

        // Duplicate startup attempt fails fast with 409 recording_active
        do {
            try engine.beginStartupReservation()
            Issue.record("Expected 409 recording_active during in-flight startup")
        } catch let apiErr as ComputerAPIError {
            #expect(apiErr.httpStatus == 409)
            #expect(apiErr.code == RecordingErrorCode.recordingActive)
        }

        // Launch concurrent stopRecording while startup is in flight: must wait for settlement
        let stopTask = Task<Int, Never> {
            do {
                _ = try await engine.stopRecording(params: RecordStopParams())
                return 200
            } catch let apiErr as ComputerAPIError {
                return apiErr.httpStatus
            } catch {
                return 500
            }
        }

        // Give stopTask a moment to park on startupWaiters, then settle startup cleanly as failure
        try await Task.sleep(nanoseconds: 30_000_000)
        engine.finishStartupFailure()

        let stopStatus = await stopTask.value
        #expect(stopStatus == 404)

        // Verify a second startup reservation succeeds once the previous startup settled
        try engine.beginStartupReservation()
        let autoReceipt = RecordStopResult(
            recordingId: "rec_early_max",
            path: "/private/tmp/early.mp4",
            eventsPath: nil,
            status: .maxBytes,
            durationS: 0.2,
            frameCount: 6,
            measuredFps: 30.0,
            bytes: 1_048_576,
            width: 1280,
            height: 720,
            codec: RecordingConstants.codecName,
            droppedSecureFrames: 0,
            eventCount: 0,
            captureBounds: Rect(x: 0, y: 0, width: 1280, height: 720),
            backingScale: 2.0
        )
        let stopCollectTask = Task<RecordStopResult?, Never> {
            try? await engine.stopRecording(params: RecordStopParams())
        }
        try await Task.sleep(nanoseconds: 30_000_000)
        engine.storeUnconsumedAutoStopReceipt(autoReceipt)
        engine.finishStartupFailure()

        let collected = await stopCollectTask.value
        #expect(collected == autoReceipt)
        #expect(engine.status().lastStopped == nil)
    }

    @Test("Secure Input suppression during finalization records dropped frame, emits marker, and resolves to secure_input_stopped")
    func secureInputSuppressionDuringFinalizationAndZeroFrameStatus() throws {
        let fm = FileManager.default
        let baseDir = fm.temporaryDirectory
            .appendingPathComponent("lop-rec-secure-test-\(UUID().uuidString)", isDirectory: true)
        try fm.createDirectory(at: baseDir, withIntermediateDirectories: true)
        defer { try? fm.removeItem(at: baseDir) }

        let sidecarPath = "\(baseDir.path)/secure.events.jsonl"
        let eventWriter = try RecordingEventWriter(path: sidecarPath)
        let startedUptime: TimeInterval = 1000.0
        let bounds = Rect(x: 0, y: 0, width: 1280, height: 720)
        let tracker = RecordingSecureInputTracker(
            startedUptime: startedUptime,
            appId: "com.apple.Safari",
            windowId: "42",
            captureBounds: bounds,
            eventWriter: eventWriter
        )

        // Transition to stopping (as performFinalize does BEFORE static fallback capture)
        tracker.markStopping()
        #expect(tracker.isStopping == true)

        // Late live sample-queue drop while stopping is ignored
        tracker.recordDroppedSecureFrame(duringFinalization: false, atUptime: 1000.25)
        #expect(tracker.droppedSecureFrames == 0)
        #expect(eventWriter.count == 0)

        // Finalization fallback Secure Input suppression MUST increment counter and emit monotonic marker
        tracker.recordDroppedSecureFrame(duringFinalization: true, atUptime: 1000.50)
        #expect(tracker.droppedSecureFrames == 1)
        #expect(eventWriter.count == 1)

        // Once finalized (eventWriter closed), further drops are ignored
        tracker.markFinalized()
        eventWriter.close()
        tracker.recordDroppedSecureFrame(duringFinalization: true, atUptime: 1000.75)
        #expect(tracker.droppedSecureFrames == 1)

        // Inspect written sidecar JSONL line for monotonic t_ms (500 ms) and kind
        let raw = try String(contentsOfFile: sidecarPath, encoding: .utf8)
        let lines = raw.split(separator: "\n", omittingEmptySubsequences: true)
        #expect(lines.count == 1)
        let ev = try JSONDecoder().decode(RecordingActionEvent.self, from: Data(lines[0].utf8))
        #expect(ev.kind == "secure_input_skipped")
        #expect(ev.tMs == 500)
        #expect(ev.appId == "com.apple.Safari")
        #expect(ev.windowId == "42")

        // Verify 0-frame terminal status mapping (MAJOR-4 & Minor-2)
        #expect(
            ScreenRecordingEngine.resolveZeroFrameStopStatus(
                reason: .stopped,
                droppedSecureFrames: tracker.droppedSecureFrames,
                secureInputEnabled: false
            ) == .secureInputStopped
        )
        #expect(
            ScreenRecordingEngine.resolveZeroFrameStopStatus(
                reason: .stopped,
                droppedSecureFrames: 0,
                secureInputEnabled: true
            ) == .secureInputStopped
        )
        #expect(
            ScreenRecordingEngine.resolveZeroFrameStopStatus(
                reason: .stopped,
                droppedSecureFrames: 0,
                secureInputEnabled: false
            ) == .streamError
        )
        #expect(
            ScreenRecordingEngine.resolveZeroFrameStopStatus(
                reason: .timedOut,
                droppedSecureFrames: 0,
                secureInputEnabled: false
            ) == .streamError
        )

        // Verify FPS-scaled max_bytes check stride (Minor-3)
        #expect(RecordingConstants.maxBytesCheckStride(fps: 5) == 1)
        #expect(RecordingConstants.maxBytesCheckStride(fps: 10) == 2)
        #expect(RecordingConstants.maxBytesCheckStride(fps: 30) == 7)
        #expect(RecordingConstants.maxBytesCheckStride(fps: 60) == 15)
    }
}
