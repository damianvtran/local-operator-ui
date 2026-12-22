import AppKit
@preconcurrency import AVFoundation
import Carbon
import CoreGraphics
import CoreMedia
import CoreVideo
import Darwin
import Foundation
@preconcurrency import ScreenCaptureKit
import ComputerCore

/// Native ScreenCaptureKit (`SCStream`) + VideoToolbox H.264 (`AVAssetWriter`) screen recording engine.
///
/// Hard invariants:
/// - **Zero idle recording**: allocates ZERO `SCStream`, `AVAssetWriter`, timers, or file handles
///   until `startRecording(params:)` is explicitly invoked.
/// - **Read-only TCC preflight**: checks `CGPreflightScreenCaptureAccess()` and returns HTTP 403
///   `permission_denied` if absent — never triggers a system TCC prompt.
/// - **Fail-closed policy enforcement**:
///   - Window scope verifies `PolicyEngine.evaluateObservation(bundleId:windowTitle:)` against the
///     matched window before creating the stream.
///   - Display scope excludes `com.local-operator.computer`, all hard-denied / credential / System
///     Settings apps, and all user-blocked apps via `SCContentFilter(display:excludingApplications:exceptingWindows:)`.
/// - **Fail-closed Secure Input**: checks `IsSecureEventInputEnabled()` on EVERY incoming complete
///   sample buffer — never appends frames while Secure Input is active, counts `dropped_secure_frames`,
///   and logs a `secure_input_skipped` sidecar marker without sensitive payloads.
/// - **Atomic `+faststart` MP4 output**: writes to a hidden sibling temp file in the destination
///   directory, optimizes `moov` atom placement (`shouldOptimizeForNetworkUse = true`), and promotes
///   atomically via `renamex_np(..., RENAME_EXCL)` so existing files can never be clobbered.
/// - **Independent of `mode="stream"` leases**: runs cleanly alongside `mode="input"` automation
///   without altering Tier 0/1/2 `ScreenCaptureEngine` state or lease semantics.
public final class ScreenRecordingEngine: NSObject, @unchecked Sendable, SCStreamOutput, SCStreamDelegate {
    private let policy: PolicyEngine
    private let lock = NSLock()
    private let sampleQueue = DispatchQueue(
        label: "com.local-operator.computer.screen-recording.samples",
        qos: .userInitiated
    )
    private let controlQueue = DispatchQueue(
        label: "com.local-operator.computer.screen-recording.control",
        qos: .userInitiated
    )

    private var startingInProgress = false
    /// Session under construction while `SCStream.startCapture()` is in flight.
    /// Kept separate from `activeSession` so `/record/stop` and `/record/status` never race
    /// `startCapture()` or `timeoutTimer` setup, while early `SCStream` sample callbacks can
    /// still match and append frames cleanly.
    private var startingSession: RecordingSession?
    /// Early stop reason recorded if `didStopWithError`, `max_bytes`, `writerFailed`, or
    /// `stopRecordingSync()` occurs while `startCapture()` is still awaiting completion.
    private var pendingStartupStopReason: RecordStopStatus?
    /// Continuations for concurrent `/record/stop` (or shutdown) callers awaiting startup settlement.
    private var startupWaiters: [CheckedContinuation<Void, Never>] = []
    private var activeSession: RecordingSession?
    private var pendingFinalization: (recordingId: String, session: RecordingSession, task: Task<RecordStopResult, Never>)?
    /// Only populated for auto-stopped sessions whose receipt has NOT yet been consumed by `/record/stop`.
    private var unconsumedAutoStopReceipt: RecordStopResult?

    public init(policy: PolicyEngine) {
        self.policy = policy
        super.init()
    }

    deinit {
        stopRecordingSync()
    }

    /// Lightweight O(1) check used by `AppDelegate` to skip action telemetry work when idle.
    public var isRecording: Bool {
        lock.withLock { activeSession != nil }
    }

    // MARK: - Public RPC Operations

    public func startRecording(params: RecordStartParams) async throws -> RecordStartResult {
        // 1. Validate read-only Screen Recording TCC permission BEFORE allocating anything.
        guard CGPreflightScreenCaptureAccess() else {
            throw ComputerAPIError(
                httpStatus: 403,
                code: "permission_denied",
                message: "Screen Recording permission is required to record video. Grant Screen Recording in System Settings.",
                details: ["permission": .string("screen_recording")]
            )
        }

        // 2. Validate output video & optional sidecar paths (no relative, no '..', no symlinks, no clobber).
        let validatedPaths: ValidatedRecordingPaths
        do {
            validatedPaths = try RecordingPathValidator.validateOutputPath(
                params.path,
                recordEvents: params.recordEvents
            )
        } catch let pathErr as RecordingPathValidationError {
            throw ComputerAPIError(
                httpStatus: 400,
                code: "invalid_params",
                message: pathErr.localizedDescription
            )
        }

        // 3. Enforce policy pre-checks before enumerating shareable content.
        if policy.isFailClosed {
            throw ComputerAPIError(
                httpStatus: 403,
                code: "policy_denied",
                message: "Computer-use policy failed closed; screen recording is refused."
            )
        }
        if let appId = params.appId {
            let preDecision = policy.evaluateAppAccess(bundleId: appId)
            if case let .deny(code, message) = preDecision {
                throw ComputerAPIError(httpStatus: 403, code: code, message: message)
            }
        }

        // 4. Reserve single active recording slot atomically so concurrent /record/start calls cannot race.
        try beginStartupReservation()

        var startupSettled = false
        defer {
            if !startupSettled {
                finishStartupFailure()
            }
        }

        // 5. Resolve ScreenCaptureKit shareable target & content filter.
        let shareable: SCShareableContent
        do {
            shareable = try await SCShareableContent.excludingDesktopWindows(false, onScreenWindowsOnly: true)
        } catch {
            throw ComputerAPIError(
                httpStatus: 500,
                code: "capture_failed",
                message: "Failed to enumerate shareable content for recording: \(error.localizedDescription)",
                retryable: true
            )
        }

        let targetSpec = try resolveCaptureTarget(params: params, shareable: shareable)

        let nativeWidth = max(2, Int((targetSpec.captureBounds.width * targetSpec.backingScale).rounded()))
        let nativeHeight = max(2, Int((targetSpec.captureBounds.height * targetSpec.backingScale).rounded()))
        let encodedSize = RecordingGeometry.computeEncodedSize(
            nativeWidth: nativeWidth,
            nativeHeight: nativeHeight,
            maxWidth: params.maxWidth
        )

        // 6. Initialize atomic staging temp video file + optional NDJSON event sidecar.
        let recordingId = "rec_\(UUID().uuidString.replacingOccurrences(of: "-", with: "").prefix(16).lowercased())"
        let tempFileName = ".\(validatedPaths.stem).\(recordingId).tmp.mp4"
        let tempVideoPath: String
        if validatedPaths.parentPath == "/" {
            tempVideoPath = "/\(tempFileName)"
        } else {
            tempVideoPath = "\(validatedPaths.parentPath)/\(tempFileName)"
        }
        let tempVideoURL = URL(fileURLWithPath: tempVideoPath)

        var eventWriter: RecordingEventWriter?
        if let eventsPath = validatedPaths.eventsPath {
            do {
                eventWriter = try RecordingEventWriter(path: eventsPath)
            } catch {
                throw ComputerAPIError(
                    httpStatus: 400,
                    code: "invalid_params",
                    message: "Unable to create events sidecar '\(eventsPath)': \(error.localizedDescription)"
                )
            }
        }

        func cleanupStartupArtifacts() {
            eventWriter?.close()
            if let eventsPath = validatedPaths.eventsPath {
                _ = unlink(eventsPath)
            }
            _ = unlink(tempVideoPath)
        }

        // 7. Configure VideoToolbox H.264 AVAssetWriter with +faststart.
        let writer: AVAssetWriter
        let videoInput: AVAssetWriterInput
        do {
            writer = try AVAssetWriter(outputURL: tempVideoURL, fileType: .mp4)
            writer.shouldOptimizeForNetworkUse = true

            let bitrate = RecordingBitrate.targetBitrate(
                width: encodedSize.width,
                height: encodedSize.height,
                fps: params.fps
            )
            let compressionProperties: [String: Any] = [
                AVVideoAverageBitRateKey: bitrate,
                AVVideoExpectedSourceFrameRateKey: params.fps,
                AVVideoMaxKeyFrameIntervalKey: params.fps * 2,
                AVVideoProfileLevelKey: AVVideoProfileLevelH264HighAutoLevel,
                AVVideoAllowFrameReorderingKey: false,
            ]
            let videoSettings: [String: Any] = [
                AVVideoCodecKey: AVVideoCodecType.h264,
                AVVideoWidthKey: encodedSize.width,
                AVVideoHeightKey: encodedSize.height,
                AVVideoCompressionPropertiesKey: compressionProperties,
            ]
            let input = AVAssetWriterInput(mediaType: .video, outputSettings: videoSettings)
            input.expectsMediaDataInRealTime = true
            guard writer.canAdd(input) else {
                throw ComputerAPIError(
                    httpStatus: 500,
                    code: "encode_failed",
                    message: "AVAssetWriter refused H.264 video input configuration (\(encodedSize.width)x\(encodedSize.height))."
                )
            }
            writer.add(input)
            guard writer.startWriting() else {
                let errMsg = writer.error?.localizedDescription ?? "unknown AVAssetWriter error"
                throw ComputerAPIError(
                    httpStatus: 500,
                    code: "encode_failed",
                    message: "AVAssetWriter failed to start writing: \(errMsg)"
                )
            }
            videoInput = input
        } catch let apiErr as ComputerAPIError {
            cleanupStartupArtifacts()
            throw apiErr
        } catch {
            cleanupStartupArtifacts()
            throw ComputerAPIError(
                httpStatus: 500,
                code: "encode_failed",
                message: "Failed to initialize AVAssetWriter: \(error.localizedDescription)"
            )
        }

        // 8. Configure SCStream.
        let streamConfig = SCStreamConfiguration()
        streamConfig.width = encodedSize.width
        streamConfig.height = encodedSize.height
        streamConfig.minimumFrameInterval = CMTime(value: 1, timescale: CMTimeScale(params.fps))
        streamConfig.showsCursor = params.showCursor
        streamConfig.scalesToFit = true
        streamConfig.queueDepth = 5
        streamConfig.pixelFormat = kCVPixelFormatType_32BGRA
        streamConfig.capturesAudio = false

        let stream = SCStream(filter: targetSpec.filter, configuration: streamConfig, delegate: self)
        let startedAt = Date().timeIntervalSince1970
        let startedUptime = ProcessInfo.processInfo.systemUptime

        let session = RecordingSession(
            recordingId: recordingId,
            params: params,
            videoPath: validatedPaths.videoPath,
            tempVideoPath: tempVideoPath,
            eventsPath: validatedPaths.eventsPath,
            eventWriter: eventWriter,
            scope: params.scope,
            appId: targetSpec.appId,
            windowId: targetSpec.windowId,
            width: encodedSize.width,
            height: encodedSize.height,
            fps: params.fps,
            captureBounds: targetSpec.captureBounds,
            backingScale: targetSpec.backingScale,
            startedAt: startedAt,
            startedUptime: startedUptime,
            contentFilter: targetSpec.filter,
            streamConfig: streamConfig,
            stream: stream,
            writer: writer,
            videoInput: videoInput
        )

        // Hold the session in `startingSession` (NOT `activeSession`) while `startCapture()` runs:
        // early frames on `sampleQueue` immediately see `startingSession`, while concurrent
        // `/record/stop` and `/record/status` never observe a half-initialized session or race
        // `stopCapture()` / `timeoutTimer` setup against `startCapture()`.
        lock.withLock {
            startingSession = session
        }

        do {
            try stream.addStreamOutput(self, type: .screen, sampleHandlerQueue: sampleQueue)
            try await stream.startCapture()
        } catch {
            // Stop routing samples first while keeping `startingInProgress == true` until cleanup finishes
            // so no concurrent `/record/start` or `/record/stop` can race writer teardown or file unlinks.
            lock.withLock {
                if startingSession === session {
                    startingSession = nil
                }
            }
            session.markStopping()
            await drainSampleQueue()
            writer.cancelWriting()
            cleanupStartupArtifacts()
            if let scCode = ScreenCaptureErrorClassifier.offSpaceSCErrorCode(from: error) {
                throw ScreenCaptureErrorClassifier.makeWindowOffSpaceError(
                    appId: targetSpec.appId,
                    windowId: targetSpec.windowId,
                    scErrorCode: scCode,
                    reason: "sc_stream_error_off_space"
                )
            }
            throw ComputerAPIError(
                httpStatus: 500,
                code: "capture_failed",
                message: "ScreenCaptureKit failed to start recording stream: \(error.localizedDescription)",
                retryable: true
            )
        }

        // 9. Atomically check for early startup errors, arm `timeoutTimer`, publish `activeSession`,
        //    and wake any `/record/stop` callers waiting for startup settlement.
        let startupOutcome: (earlyStreamError: Bool, waiters: [CheckedContinuation<Void, Never>]) = lock.withLock {
            let earlyReason = pendingStartupStopReason
            if earlyReason == .streamError {
                // Keep `startingInProgress == true` until stream stop & artifact cleanup finish below.
                startingSession = nil
                pendingStartupStopReason = nil
                return (true, [])
            }

            startingSession = nil
            pendingStartupStopReason = nil
            startingInProgress = false
            startupSettled = true
            let waiters = startupWaiters
            startupWaiters.removeAll()
            unconsumedAutoStopReceipt = nil

            if let earlyReason {
                // Startup completed, but `max_bytes` or shutdown (`stopRecordingSync`) triggered
                // during `startCapture()`. Transition straight into finalization without leaking
                // an armed timer or leaving `SCStream` running.
                if earlyReason == .stopped {
                    _ = session.claimExplicitStopConsumption()
                }
                _ = ensureFinalizationTaskLocked(for: session, reason: earlyReason)
                return (false, waiters)
            }

            // Create, attach, and resume timeoutTimer BEFORE publishing `activeSession` so
            // `cancelTimer()` on any subsequent stop always sees a live, resumed DispatchSource.
            let timer = DispatchSource.makeTimerSource(queue: controlQueue)
            timer.schedule(deadline: .now() + .seconds(params.timeoutS))
            timer.setEventHandler { [weak self, weak session] in
                guard let self, let session else { return }
                self.triggerAutoStop(session: session, reason: .timedOut)
            }
            session.setTimer(timer)
            timer.resume()
            activeSession = session
            return (false, waiters)
        }

        if startupOutcome.earlyStreamError {
            session.markStopping()
            try? await stream.stopCapture()
            await drainSampleQueue()
            writer.cancelWriting()
            cleanupStartupArtifacts()
            throw ComputerAPIError(
                httpStatus: 500,
                code: "capture_failed",
                message: "ScreenCaptureKit recording stream failed during startup.",
                retryable: true
            )
        }

        for waiter in startupOutcome.waiters {
            waiter.resume()
        }

        return RecordStartResult(
            recordingId: recordingId,
            path: validatedPaths.videoPath,
            eventsPath: validatedPaths.eventsPath,
            scope: params.scope,
            appId: targetSpec.appId,
            windowId: targetSpec.windowId,
            width: encodedSize.width,
            height: encodedSize.height,
            fps: params.fps,
            showCursor: params.showCursor,
            timeoutS: params.timeoutS,
            maxBytes: params.maxBytes,
            startedAt: startedAt,
            captureBounds: targetSpec.captureBounds,
            backingScale: targetSpec.backingScale
        )
    }

    public func stopRecording(params: RecordStopParams) async throws -> RecordStopResult {
        // Serialize against any in-flight `startRecording()` so `stopCapture()`, `timeoutTimer`,
        // and `AVAssetWriter` teardown never race `stream.startCapture()`.
        await waitForStartupSettlementIfNeeded()

        enum StopAction {
            case finalizeSession(RecordingSession)
            case awaitPending(Task<RecordStopResult, Never>)
            case returnConsumed(RecordStopResult)
            case notFound
        }

        let action: StopAction = lock.withLock {
            if let session = activeSession {
                if let reqId = params.recordingId, reqId != session.recordingId {
                    return .notFound
                }
                guard session.claimExplicitStopConsumption() else {
                    return .notFound
                }
                return .finalizeSession(session)
            }
            if let pending = pendingFinalization {
                if let reqId = params.recordingId, reqId != pending.recordingId {
                    return .notFound
                }
                guard pending.session.claimExplicitStopConsumption() else {
                    return .notFound
                }
                return .awaitPending(pending.task)
            }
            if let receipt = unconsumedAutoStopReceipt {
                if let reqId = params.recordingId, reqId != receipt.recordingId {
                    return .notFound
                }
                unconsumedAutoStopReceipt = nil
                return .returnConsumed(receipt)
            }
            return .notFound
        }

        switch action {
        case let .finalizeSession(session):
            let task = ensureFinalizationTask(for: session, reason: .stopped)
            let result = await task.value
            // Explicit stop consumes any auto-stop receipt for this recording.
            lock.withLock {
                if unconsumedAutoStopReceipt?.recordingId == result.recordingId {
                    unconsumedAutoStopReceipt = nil
                }
            }
            return result

        case let .awaitPending(task):
            let result = await task.value
            lock.withLock {
                if unconsumedAutoStopReceipt?.recordingId == result.recordingId {
                    unconsumedAutoStopReceipt = nil
                }
            }
            return result

        case let .returnConsumed(receipt):
            return receipt

        case .notFound:
            let detail = params.recordingId.map { " '\($0)'" } ?? ""
            throw ComputerAPIError(
                httpStatus: 404,
                code: RecordingErrorCode.recordingNotFound,
                message: "No active or unconsumed stopped screen recording\(detail) was found."
            )
        }
    }

    public func status() -> RecordStatusResult {
        // Expose ONLY an unconsumed auto-stop receipt via `last_stopped` so callers never observe
        // a stale consumed receipt or receive HTTP 404 when following up with `/record/stop`.
        let (session, lastStopped) = lock.withLock { (activeSession, unconsumedAutoStopReceipt) }
        guard let session else {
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
                lastStopped: lastStopped
            )
        }

        let snap = session.snapshotStatus()
        let liveBytes = max(snap.cachedBytes, session.measureLiveBytes())
        let elapsed = max(0.0, ProcessInfo.processInfo.systemUptime - session.startedUptime)
        return RecordStatusResult(
            active: true,
            recordingId: session.recordingId,
            path: session.videoPath,
            eventsPath: session.eventsPath,
            elapsedS: elapsed,
            frameCount: snap.frameCount,
            bytes: liveBytes,
            width: session.width,
            height: session.height,
            fps: session.fps,
            lastStopped: lastStopped
        )
    }

    /// Appends one sanitized action telemetry event to the active recording's `.events.jsonl` sidecar.
    /// Computes `t_ms` from monotonic `ProcessInfo.processInfo.systemUptime` relative to session start
    /// so sidecar timestamps align monotonically with `duration_s` and are immune to wall-clock jumps.
    /// No-ops immediately when no recording is active or when `record_events == false`.
    public func recordActionEvent(
        action: ComputerAction,
        appId: String?,
        windowId: String?,
        desktopPoint: CGPoint?,
        atUptime: TimeInterval? = nil
    ) {
        let session = lock.withLock { activeSession }
        guard let session, let writer = session.eventWriter else { return }
        let nowUptime = atUptime ?? ProcessInfo.processInfo.systemUptime
        let tMs = session.elapsedMs(atUptime: nowUptime)
        let event = RecordingActionEvent.fromAction(
            action,
            tMs: tMs,
            appId: appId ?? session.appId,
            windowId: windowId ?? session.windowId,
            desktopPoint: desktopPoint,
            captureBounds: session.captureBounds
        )
        writer.append(event)
    }

    /// Synchronous bounded teardown invoked from `deinit` and `CompanionAppDelegate.shutdownCleanly()`
    /// so active streams and `AVAssetWriter` finalize cleanly before process exit.
    public func stopRecordingSync() {
        let (taskToAwait, shouldWaitForStartup): (Task<RecordStopResult, Never>?, Bool) = lock.withLock {
            if let session = activeSession {
                _ = session.claimExplicitStopConsumption()
                return (ensureFinalizationTaskLocked(for: session, reason: .stopped), false)
            }
            if let pending = pendingFinalization {
                return (pending.task, false)
            }
            if startingInProgress {
                pendingStartupStopReason = .stopped
                startingSession?.markStopping()
                return (nil, true)
            }
            return (nil, false)
        }
        guard taskToAwait != nil || shouldWaitForStartup else { return }

        let sem = DispatchSemaphore(value: 0)
        Task.detached(priority: .userInitiated) { [weak self] in
            if let taskToAwait {
                _ = await taskToAwait.value
            } else if shouldWaitForStartup, let self {
                await self.waitForStartupSettlementIfNeeded()
                let postStartupTask: Task<RecordStopResult, Never>? = self.lock.withLock {
                    if let session = self.activeSession {
                        _ = session.claimExplicitStopConsumption()
                        return self.ensureFinalizationTaskLocked(for: session, reason: .stopped)
                    }
                    return self.pendingFinalization?.task
                }
                if let postStartupTask {
                    _ = await postStartupTask.value
                }
            }
            sem.signal()
        }
        _ = sem.wait(timeout: .now() + 5.0)
    }

    // MARK: - Internal Lifecycle Helpers (Shared by Production & Unit Tests)

    internal func beginStartupReservation() throws {
        try lock.withLock {
            if let existing = activeSession {
                throw ComputerAPIError(
                    httpStatus: 409,
                    code: RecordingErrorCode.recordingActive,
                    message: "A screen recording ('\(existing.recordingId)') is already active.",
                    details: ["recording_id": .string(existing.recordingId)]
                )
            }
            if let pending = pendingFinalization {
                throw ComputerAPIError(
                    httpStatus: 409,
                    code: RecordingErrorCode.recordingActive,
                    message: "Previous screen recording ('\(pending.recordingId)') is still finalizing.",
                    details: ["recording_id": .string(pending.recordingId)]
                )
            }
            if startingInProgress {
                throw ComputerAPIError(
                    httpStatus: 409,
                    code: RecordingErrorCode.recordingActive,
                    message: "A screen recording startup is already in progress."
                )
            }
            startingInProgress = true
            startingSession = nil
            pendingStartupStopReason = nil
        }
    }

    internal func finishStartupFailure() {
        let waiters: [CheckedContinuation<Void, Never>] = lock.withLock {
            startingSession = nil
            pendingStartupStopReason = nil
            startingInProgress = false
            let w = startupWaiters
            startupWaiters.removeAll()
            return w
        }
        for waiter in waiters {
            waiter.resume()
        }
    }

    internal func waitForStartupSettlementIfNeeded() async {
        while true {
            let isStarting = lock.withLock { startingInProgress }
            if !isStarting { return }
            await withCheckedContinuation { (cont: CheckedContinuation<Void, Never>) in
                let resumeNow: Bool = lock.withLock {
                    if startingInProgress {
                        startupWaiters.append(cont)
                        return false
                    }
                    return true
                }
                if resumeNow {
                    cont.resume()
                }
            }
        }
    }

    internal func storeUnconsumedAutoStopReceipt(_ receipt: RecordStopResult) {
        lock.withLock {
            unconsumedAutoStopReceipt = receipt
        }
    }

    /// Resolves the terminal `RecordStopStatus` whenever 0 video frames were encoded (and therefore
    /// no playable MP4 exists on disk). Reports `.secureInputStopped` if Secure Input suppressed
    /// capture; otherwise `.streamError` (never falsely claiming `.stopped` or `.timedOut` with 0 B).
    internal static func resolveZeroFrameStopStatus(
        reason: RecordStopStatus,
        droppedSecureFrames: Int,
        secureInputEnabled: Bool
    ) -> RecordStopStatus {
        if droppedSecureFrames > 0 || secureInputEnabled {
            return .secureInputStopped
        }
        return .streamError
    }

    // MARK: - SCStreamOutput & SCStreamDelegate

    public func stream(
        _ stream: SCStream,
        didOutputSampleBuffer sampleBuffer: CMSampleBuffer,
        of type: SCStreamOutputType
    ) {
        guard type == .screen,
              CMSampleBufferIsValid(sampleBuffer),
              CMSampleBufferDataIsReady(sampleBuffer)
        else { return }

        // ScreenCaptureKit delivers non-video status buffers (.idle, .blank, .suspended, .started, .stopped).
        // ONLY append .complete frames with an attached CVImageBuffer.
        guard let attachmentsArray = CMSampleBufferGetSampleAttachmentsArray(
            sampleBuffer,
            createIfNecessary: false
        ) as? [[SCStreamFrameInfo: Any]],
              let attachments = attachmentsArray.first,
              let statusRawValue = attachments[SCStreamFrameInfo.status] as? Int,
              let frameStatus = SCFrameStatus(rawValue: statusRawValue),
              frameStatus == .complete,
              CMSampleBufferGetImageBuffer(sampleBuffer) != nil
        else {
            return
        }

        let session = lock.withLock { activeSession ?? startingSession }
        guard let session, session.stream === stream else { return }

        // Fail-closed Secure Input check on EVERY incoming complete frame.
        if IsSecureEventInputEnabled() {
            session.recordDroppedSecureFrame()
            return
        }

        let outcome = session.appendSampleBufferOnSampleQueue(sampleBuffer)
        switch outcome {
        case .appended, .skipped:
            break
        case .hitMaxBytes:
            triggerAutoStop(session: session, reason: .maxBytes)
        case .writerFailed:
            triggerAutoStop(session: session, reason: .streamError)
        }
    }

    public func stream(_ stream: SCStream, didStopWithError error: Error) {
        let session = lock.withLock { activeSession ?? startingSession }
        guard let session, session.stream === stream else { return }
        triggerAutoStop(session: session, reason: .streamError)
    }

    // MARK: - Finalization State Machine

    private func triggerAutoStop(session: RecordingSession, reason: RecordStopStatus) {
        let deferredToStartup: Bool = lock.withLock {
            if startingSession === session && activeSession == nil {
                // Do NOT call `stream.stopCapture()` concurrently with in-flight `startCapture()`;
                // record the reason so `startRecording()` handles teardown once `startCapture()` settles.
                session.markStopping()
                if pendingStartupStopReason == nil {
                    pendingStartupStopReason = reason
                }
                return true
            }
            return false
        }
        if deferredToStartup { return }
        _ = ensureFinalizationTask(for: session, reason: reason)
    }

    private func ensureFinalizationTask(
        for session: RecordingSession,
        reason: RecordStopStatus
    ) -> Task<RecordStopResult, Never> {
        lock.withLock {
            ensureFinalizationTaskLocked(for: session, reason: reason)
        }
    }

    private func ensureFinalizationTaskLocked(
        for session: RecordingSession,
        reason: RecordStopStatus
    ) -> Task<RecordStopResult, Never> {
        if let existing = session.existingFinalizationTask() {
            return existing
        }
        session.markStopping()
        let task = Task.detached(priority: .userInitiated) { [weak self] () -> RecordStopResult in
            guard let self else {
                return session.makeAbortedResult(status: reason)
            }
            return await self.performFinalize(session: session, reason: reason)
        }
        session.storeFinalizationTask(task)
        if activeSession === session {
            activeSession = nil
        }
        pendingFinalization = (recordingId: session.recordingId, session: session, task: task)
        return task
    }

    private func performFinalize(
        session: RecordingSession,
        reason: RecordStopStatus
    ) async -> RecordStopResult {
        session.cancelTimer()
        session.markStopping()

        // 1. Stop ScreenCaptureKit stream before touching AVAssetWriter finalization.
        do {
            try await session.stream.stopCapture()
        } catch {
            // Stream may already have ended due to error or closed target window.
        }

        // 2. Drain serial sampleQueue so zero sample-buffer callbacks remain in flight.
        await drainSampleQueue()

        let elapsed = max(0.0, ProcessInfo.processInfo.systemUptime - session.startedUptime)

        // 3. Static-screen instant-stop fallback: if 0 frames arrived AND no frames were suppressed
        //    for Secure Input AND Secure Input is not currently enabled, capture one single frame so
        //    the caller still receives a valid playable MP4 rather than a 0-frame failure.
        //    If Secure Input is already active (or turns on during fallback capture), explicitly record
        //    the suppression during finalization so `dropped_secure_frames` and `secure_input_skipped`
        //    are accurate and status becomes `.secureInputStopped`.
        let initialCounts = session.snapshotStatus()
        var secureInputBlockedFallback = false
        if initialCounts.frameCount == 0
            && initialCounts.droppedSecureFrames == 0
            && reason != .streamError
        {
            if IsSecureEventInputEnabled() {
                session.recordDroppedSecureFrame(duringFinalization: true)
                secureInputBlockedFallback = true
            } else {
                let blockedBySecureInput = await appendStaticFallbackFrameIfPossible(session: session, elapsed: elapsed)
                secureInputBlockedFallback = blockedBySecureInput
            }
        }

        // 4. Finalize AVAssetWriter cleanly (+faststart moov relocation) and atomically move into place.
        let counts = session.snapshotStatus()
        var finalStatus = reason
        var finalBytes = 0

        if counts.frameCount == 0 {
            session.writer.cancelWriting()
            _ = unlink(session.tempVideoPath)
            finalStatus = Self.resolveZeroFrameStopStatus(
                reason: reason,
                droppedSecureFrames: counts.droppedSecureFrames,
                secureInputEnabled: secureInputBlockedFallback || IsSecureEventInputEnabled()
            )
        } else if session.writer.status == .writing {
            await withCheckedContinuation { (cont: CheckedContinuation<Void, Never>) in
                sampleQueue.async {
                    session.videoInput.markAsFinished()
                    cont.resume()
                }
            }
            await session.writer.finishWriting()
            if session.writer.status == .completed {
                // Atomic exclusive rename so an existing destination file or symlink can never be overwritten.
                if renamex_np(session.tempVideoPath, session.videoPath, UInt32(RENAME_EXCL)) == 0 {
                    finalBytes = Self.fileSize(atPath: session.videoPath)
                } else {
                    _ = unlink(session.tempVideoPath)
                    finalStatus = .streamError
                }
            } else {
                _ = unlink(session.tempVideoPath)
                finalStatus = .streamError
            }
        } else {
            session.writer.cancelWriting()
            _ = unlink(session.tempVideoPath)
            finalStatus = .streamError
        }

        // 5. Mark session finalized, close optional NDJSON event sidecar, and collect event count.
        session.markFinalized()
        session.eventWriter?.close()
        let eventCount = session.eventWriter?.count ?? 0

        let finalCounts = session.snapshotStatus()
        let durationS = max(0.0, ProcessInfo.processInfo.systemUptime - session.startedUptime)
        let measuredFps = durationS > 0.001 ? (Double(finalCounts.frameCount) / durationS) : 0.0

        let result = RecordStopResult(
            recordingId: session.recordingId,
            path: session.videoPath,
            eventsPath: session.eventsPath,
            status: finalStatus,
            durationS: durationS,
            frameCount: finalCounts.frameCount,
            measuredFps: measuredFps,
            bytes: finalBytes,
            width: session.width,
            height: session.height,
            codec: RecordingConstants.codecName,
            droppedSecureFrames: finalCounts.droppedSecureFrames,
            eventCount: eventCount,
            captureBounds: session.captureBounds,
            backingScale: session.backingScale
        )

        lock.withLock {
            if activeSession === session {
                activeSession = nil
            }
            if pendingFinalization?.recordingId == session.recordingId {
                pendingFinalization = nil
            }
            if !session.wasConsumedByExplicitStop {
                unconsumedAutoStopReceipt = result
            }
        }

        return result
    }

    private func drainSampleQueue() async {
        await withCheckedContinuation { (cont: CheckedContinuation<Void, Never>) in
            sampleQueue.async {
                cont.resume()
            }
        }
    }

    /// Captures one static fallback frame when 0 live frames arrived before stop.
    /// Returns `true` if Secure Input prevented capturing/appending the fallback frame.
    @discardableResult
    private func appendStaticFallbackFrameIfPossible(session: RecordingSession, elapsed: TimeInterval) async -> Bool {
        guard !IsSecureEventInputEnabled() else {
            session.recordDroppedSecureFrame(duringFinalization: true)
            return true
        }
        let shotConfig = SCStreamConfiguration()
        shotConfig.width = session.width
        shotConfig.height = session.height
        shotConfig.showsCursor = session.params.showCursor
        shotConfig.scalesToFit = true
        shotConfig.pixelFormat = kCVPixelFormatType_32BGRA

        guard let cgImage = try? await SCScreenshotManager.captureImage(
            contentFilter: session.contentFilter,
            configuration: shotConfig
        ) else {
            return false
        }
        // Re-check Secure Input immediately after capture so a transition during screenshot never leaks.
        guard !IsSecureEventInputEnabled() else {
            session.recordDroppedSecureFrame(duringFinalization: true)
            return true
        }

        let frameDuration = CMTime(value: 1, timescale: CMTimeScale(session.fps))
        let endPTS = CMTime(seconds: max(0.05, elapsed), preferredTimescale: 600)
        let width = session.width
        let height = session.height

        await withCheckedContinuation { (cont: CheckedContinuation<Void, Never>) in
            sampleQueue.async {
                if let firstSample = Self.makeSampleBuffer(
                    from: cgImage,
                    width: width,
                    height: height,
                    pts: .zero,
                    duration: frameDuration
                ) {
                    let secondSample = Self.makeSampleBuffer(
                        from: cgImage,
                        width: width,
                        height: height,
                        pts: endPTS,
                        duration: frameDuration
                    )
                    session.appendFallbackSamplesOnSampleQueue(first: firstSample, second: secondSample)
                }
                cont.resume()
            }
        }
        return false
    }

    private static func makeSampleBuffer(
        from cgImage: CGImage,
        width: Int,
        height: Int,
        pts: CMTime,
        duration: CMTime
    ) -> CMSampleBuffer? {
        let attrs: [String: Any] = [
            kCVPixelBufferCGImageCompatibilityKey as String: true,
            kCVPixelBufferCGBitmapContextCompatibilityKey as String: true,
        ]
        var pixelBufferOpt: CVPixelBuffer?
        let status = CVPixelBufferCreate(
            kCFAllocatorDefault,
            width,
            height,
            kCVPixelFormatType_32BGRA,
            attrs as CFDictionary,
            &pixelBufferOpt
        )
        guard status == kCVReturnSuccess, let pixelBuffer = pixelBufferOpt else { return nil }

        CVPixelBufferLockBaseAddress(pixelBuffer, [])
        defer { CVPixelBufferUnlockBaseAddress(pixelBuffer, []) }

        guard let baseAddr = CVPixelBufferGetBaseAddress(pixelBuffer) else { return nil }
        let bytesPerRow = CVPixelBufferGetBytesPerRow(pixelBuffer)
        let colorSpace = CGColorSpace(name: CGColorSpace.sRGB) ?? CGColorSpaceCreateDeviceRGB()
        let bitmapInfo = CGBitmapInfo.byteOrder32Little.rawValue | CGImageAlphaInfo.premultipliedFirst.rawValue
        guard let ctx = CGContext(
            data: baseAddr,
            width: width,
            height: height,
            bitsPerComponent: 8,
            bytesPerRow: bytesPerRow,
            space: colorSpace,
            bitmapInfo: bitmapInfo
        ) else {
            return nil
        }
        ctx.interpolationQuality = .high
        ctx.draw(cgImage, in: CGRect(x: 0, y: 0, width: width, height: height))

        var formatDescOpt: CMVideoFormatDescription?
        let descStatus = CMVideoFormatDescriptionCreateForImageBuffer(
            allocator: kCFAllocatorDefault,
            imageBuffer: pixelBuffer,
            formatDescriptionOut: &formatDescOpt
        )
        guard descStatus == noErr, let formatDesc = formatDescOpt else { return nil }

        var timing = CMSampleTimingInfo(duration: duration, presentationTimeStamp: pts, decodeTimeStamp: .invalid)
        var sampleOpt: CMSampleBuffer?
        let sampleStatus = CMSampleBufferCreateReadyWithImageBuffer(
            allocator: kCFAllocatorDefault,
            imageBuffer: pixelBuffer,
            formatDescription: formatDesc,
            sampleTiming: &timing,
            sampleBufferOut: &sampleOpt
        )
        guard sampleStatus == noErr else { return nil }
        return sampleOpt
    }

    // MARK: - Target Resolution (Window & Display Scope)

    private struct ResolvedCaptureTarget {
        let filter: SCContentFilter
        let captureBounds: Rect
        let backingScale: Double
        let appId: String?
        let windowId: String?
    }

    private func resolveCaptureTarget(
        params: RecordStartParams,
        shareable: SCShareableContent
    ) throws -> ResolvedCaptureTarget {
        let matchedWindow = findSCWindow(in: shareable, appId: params.appId, windowId: params.windowId)

        switch params.scope {
        case .window:
            guard let win = matchedWindow else {
                if ScreenCaptureEngine.windowExistsInAllSpaces(appId: params.appId, windowId: params.windowId) {
                    throw ScreenCaptureErrorClassifier.makeWindowOffSpaceError(
                        appId: params.appId,
                        windowId: params.windowId,
                        reason: "window_off_space"
                    )
                }
                let targetDesc = params.appId ?? "any"
                throw ComputerAPIError(
                    httpStatus: 404,
                    code: "target_not_found",
                    message: "No on-screen window found for app '\(targetDesc)' (window_id: \(params.windowId ?? "frontmost"))."
                )
            }
            if let owner = win.owningApplication,
               owner.bundleIdentifier.isEmpty,
               WindowPIDResolver.isDeniedUnbundledExecutable(ScreenCaptureEngine.executableName(for: owner))
            {
                throw ComputerAPIError(
                    httpStatus: 403,
                    code: "policy_denied",
                    message: "Observation of protected unbundled security surface is prohibited."
                )
            }
            let ownerBundleId = win.owningApplication.flatMap(ScreenCaptureEngine.effectiveBundleId(for:))
                ?? params.appId
                ?? ""
            let winDecision = policy.evaluateObservation(bundleId: ownerBundleId, windowTitle: win.title)
            if case let .deny(code, message) = winDecision {
                throw ComputerAPIError(httpStatus: 403, code: code, message: message)
            }

            let filter = SCContentFilter(desktopIndependentWindow: win)
            let frame = win.frame
            let bounds = Rect(
                x: Double(frame.origin.x),
                y: Double(frame.origin.y),
                width: Double(frame.size.width),
                height: Double(frame.size.height)
            )
            let scale = Self.backingScaleForRect(frame)
            return ResolvedCaptureTarget(
                filter: filter,
                captureBounds: bounds,
                backingScale: scale,
                appId: ownerBundleId.isEmpty ? nil : ownerBundleId,
                windowId: String(win.windowID)
            )

        case .display:
            if params.windowId != nil && matchedWindow == nil {
                if ScreenCaptureEngine.windowExistsInAllSpaces(appId: params.appId, windowId: params.windowId) {
                    throw ScreenCaptureErrorClassifier.makeWindowOffSpaceError(
                        appId: params.appId,
                        windowId: params.windowId,
                        reason: "window_off_space"
                    )
                }
                throw ComputerAPIError(
                    httpStatus: 404,
                    code: "target_not_found",
                    message: "No on-screen window found for window_id '\(params.windowId ?? "")'."
                )
            }

            let display: SCDisplay
            if let win = matchedWindow,
               let best = Self.bestDisplay(for: win.frame, in: shareable.displays)
            {
                display = best
            } else if let main = shareable.displays.first(where: { $0.displayID == CGMainDisplayID() }) {
                display = main
            } else if let first = shareable.displays.first {
                display = first
            } else {
                throw ComputerAPIError(
                    httpStatus: 500,
                    code: "no_display",
                    message: "No active display available for screen recording."
                )
            }

            // Exclude companion's own host windows, hard-denied/credential/System Settings apps,
            // and all user-blocked apps at the compositor level.
            let excludedApps = shareable.applications.filter { app in
                let effectiveId = ScreenCaptureEngine.effectiveBundleId(for: app)
                let policyBundleId = effectiveId ?? app.bundleIdentifier
                if CursorFeedback.isHostApplication(pid: app.processID, bundleID: policyBundleId) {
                    return true
                }
                if app.bundleIdentifier.isEmpty,
                   WindowPIDResolver.isDeniedUnbundledExecutable(ScreenCaptureEngine.executableName(for: app))
                {
                    return true
                }
                if policy.isBlocked(bundleId: policyBundleId) {
                    return true
                }
                if case .deny = policy.evaluateObservation(bundleId: policyBundleId, windowTitle: nil) {
                    return true
                }
                return false
            }

            let filter = SCContentFilter(
                display: display,
                excludingApplications: excludedApps,
                exceptingWindows: []
            )
            let frame = display.frame
            let bounds = Rect(
                x: Double(frame.origin.x),
                y: Double(frame.origin.y),
                width: Double(frame.size.width),
                height: Double(frame.size.height)
            )
            let scale = Self.backingScaleForDisplay(displayID: display.displayID, fallbackFrame: frame)
            return ResolvedCaptureTarget(
                filter: filter,
                captureBounds: bounds,
                backingScale: scale,
                appId: params.appId,
                windowId: matchedWindow.map { String($0.windowID) } ?? params.windowId
            )
        }
    }

    private func findSCWindow(
        in content: SCShareableContent,
        appId: String?,
        windowId: String?
    ) -> SCWindow? {
        guard appId != nil || windowId != nil else { return nil }
        let candidates = content.windows.filter { win in
            guard let app = win.owningApplication,
                  let effectiveId = ScreenCaptureEngine.effectiveBundleId(for: app) else { return false }
            guard !CursorFeedback.isHostApplication(pid: app.processID, bundleID: effectiveId) else {
                return false
            }
            if let appId, effectiveId != appId {
                return false
            }
            return win.windowLayer == 0
                && win.frame.width >= 10
                && win.frame.height >= 10
        }
        return CursorWindow.select(candidates, id: windowId) { $0.windowID }
    }

    private static func bestDisplay(for rect: CGRect, in displays: [SCDisplay]) -> SCDisplay? {
        var best: SCDisplay?
        var bestArea: CGFloat = -1
        for display in displays {
            let inter = display.frame.intersection(rect)
            let area = inter.isNull ? 0 : (inter.width * inter.height)
            if area > bestArea {
                bestArea = area
                best = display
            }
        }
        return best ?? displays.first
    }

    /// Thread-safe pure CoreGraphics backing scale lookup (safe off MainActor and before AppKit boots).
    private static func backingScaleForDisplay(displayID: CGDirectDisplayID, fallbackFrame: CGRect) -> Double {
        let bounds = CGDisplayBounds(displayID)
        if bounds.width > 0, let mode = CGDisplayCopyDisplayMode(displayID) {
            let scale = Double(mode.pixelWidth) / Double(bounds.width)
            if scale.isFinite && scale > 0 {
                return scale
            }
        }
        return backingScaleForRect(fallbackFrame)
    }

    /// Thread-safe pure CoreGraphics backing scale for an arbitrary Quartz desktop rectangle.
    private static func backingScaleForRect(_ cgRect: CGRect) -> Double {
        var displayCount: UInt32 = 0
        if CGGetActiveDisplayList(0, nil, &displayCount) == .success, displayCount > 0 {
            var ids = [CGDirectDisplayID](repeating: 0, count: Int(displayCount))
            if CGGetActiveDisplayList(displayCount, &ids, &displayCount) == .success {
                var bestDisplay: CGDirectDisplayID = CGMainDisplayID()
                var bestArea: CGFloat = -1
                for i in 0..<Int(displayCount) {
                    let id = ids[i]
                    let inter = CGDisplayBounds(id).intersection(cgRect)
                    let area = inter.isNull ? 0 : (inter.width * inter.height)
                    if area > bestArea {
                        bestArea = area
                        bestDisplay = id
                    }
                }
                let bounds = CGDisplayBounds(bestDisplay)
                if bounds.width > 0, let mode = CGDisplayCopyDisplayMode(bestDisplay) {
                    let scale = Double(mode.pixelWidth) / Double(bounds.width)
                    if scale.isFinite && scale > 0 {
                        return scale
                    }
                }
            }
        }
        return 2.0
    }

    private static func fileSize(atPath path: String) -> Int {
        var st = stat()
        guard stat(path, &st) == 0 else { return 0 }
        return max(0, Int(st.st_size))
    }
}

// MARK: - Secure Input Suppression State (Shared by RecordingSession & Unit Tests)

/// Tracks Secure Input frame drops and sidecar `secure_input_skipped` emission while keeping
/// `stopping` (rejecting live stream callbacks) distinct from `finalized` (event sidecar closed),
/// so fallback screenshot suppression during `performFinalize` is never silently swallowed.
internal final class RecordingSecureInputTracker: @unchecked Sendable {
    private let lock = NSLock()
    private var stopping = false
    private var finalized = false
    private var droppedCount = 0
    private var inSecureInputSpan = false

    private let startedUptime: TimeInterval
    private let appId: String?
    private let windowId: String?
    private let captureBounds: Rect
    private let eventWriter: RecordingEventWriter?

    init(
        startedUptime: TimeInterval,
        appId: String?,
        windowId: String?,
        captureBounds: Rect,
        eventWriter: RecordingEventWriter?
    ) {
        self.startedUptime = startedUptime
        self.appId = appId
        self.windowId = windowId
        self.captureBounds = captureBounds
        self.eventWriter = eventWriter
    }

    var isStopping: Bool {
        lock.withLock { stopping }
    }

    var droppedSecureFrames: Int {
        lock.withLock { droppedCount }
    }

    func markStopping() {
        lock.withLock { stopping = true }
    }

    func markFinalized() {
        lock.withLock {
            stopping = true
            finalized = true
        }
    }

    func resetSpanOnAppendedFrame() {
        lock.withLock { inSecureInputSpan = false }
    }

    func elapsedMs(atUptime uptime: TimeInterval = ProcessInfo.processInfo.systemUptime) -> Int64 {
        max(0, Int64(((uptime - startedUptime) * 1000.0).rounded()))
    }

    func recordDroppedSecureFrame(
        duringFinalization: Bool = false,
        atUptime uptime: TimeInterval = ProcessInfo.processInfo.systemUptime
    ) {
        let shouldEmitMarker: Bool = lock.withLock {
            guard !finalized else { return false }
            if !duringFinalization && stopping {
                return false
            }
            droppedCount += 1
            if !inSecureInputSpan {
                inSecureInputSpan = true
                return true
            }
            return false
        }
        if shouldEmitMarker, let eventWriter {
            eventWriter.append(
                RecordingActionEvent.secureInputSkipped(
                    tMs: elapsedMs(atUptime: uptime),
                    appId: appId,
                    windowId: windowId,
                    captureBounds: captureBounds
                )
            )
        }
    }
}

// MARK: - Active Recording Session

private final class RecordingSession: @unchecked Sendable {
    enum AppendOutcome {
        case appended
        case skipped
        case hitMaxBytes
        case writerFailed
    }

    let recordingId: String
    let params: RecordStartParams
    let videoPath: String
    let tempVideoPath: String
    let tempParentPath: String
    let tempFileName: String
    let eventsPath: String?
    let eventWriter: RecordingEventWriter?
    let scope: RecordScope
    let appId: String?
    let windowId: String?
    let width: Int
    let height: Int
    let fps: Int
    let captureBounds: Rect
    let backingScale: Double
    let startedAt: Double
    let startedUptime: TimeInterval
    let contentFilter: SCContentFilter
    let streamConfig: SCStreamConfiguration
    let stream: SCStream
    let writer: AVAssetWriter
    let videoInput: AVAssetWriterInput
    let secureInputTracker: RecordingSecureInputTracker

    private let lock = NSLock()
    private var consumedByExplicitStop = false
    private var finalizationTask: Task<RecordStopResult, Never>?
    private var timeoutTimer: DispatchSourceTimer?

    // Frame counters & writer state (mutated on sampleQueue, read via lock for /record/status).
    private var sessionStarted = false
    private var lastPTS: CMTime?
    private var frameCount = 0
    private var cachedBytes = 0
    /// Cached path of `AVAssetWriter`'s `+faststart` sibling staging file (`<tempFileName>.sb-*`)
    /// so periodic `max_bytes` and `/record/status` size checks stay O(1) `stat(2)` calls.
    private var cachedFaststartSidecarPath: String?

    init(
        recordingId: String,
        params: RecordStartParams,
        videoPath: String,
        tempVideoPath: String,
        eventsPath: String?,
        eventWriter: RecordingEventWriter?,
        scope: RecordScope,
        appId: String?,
        windowId: String?,
        width: Int,
        height: Int,
        fps: Int,
        captureBounds: Rect,
        backingScale: Double,
        startedAt: Double,
        startedUptime: TimeInterval,
        contentFilter: SCContentFilter,
        streamConfig: SCStreamConfiguration,
        stream: SCStream,
        writer: AVAssetWriter,
        videoInput: AVAssetWriterInput
    ) {
        self.recordingId = recordingId
        self.params = params
        self.videoPath = videoPath
        self.tempVideoPath = tempVideoPath
        let tempURL = URL(fileURLWithPath: tempVideoPath)
        self.tempParentPath = tempURL.deletingLastPathComponent().path
        self.tempFileName = tempURL.lastPathComponent
        self.eventsPath = eventsPath
        self.eventWriter = eventWriter
        self.scope = scope
        self.appId = appId
        self.windowId = windowId
        self.width = width
        self.height = height
        self.fps = fps
        self.captureBounds = captureBounds
        self.backingScale = backingScale
        self.startedAt = startedAt
        self.startedUptime = startedUptime
        self.contentFilter = contentFilter
        self.streamConfig = streamConfig
        self.stream = stream
        self.writer = writer
        self.videoInput = videoInput
        self.secureInputTracker = RecordingSecureInputTracker(
            startedUptime: startedUptime,
            appId: appId,
            windowId: windowId,
            captureBounds: captureBounds,
            eventWriter: eventWriter
        )
    }

    func setTimer(_ timer: DispatchSourceTimer) {
        lock.withLock {
            timeoutTimer = timer
        }
    }

    func cancelTimer() {
        let timer: DispatchSourceTimer? = lock.withLock {
            let t = timeoutTimer
            timeoutTimer = nil
            return t
        }
        timer?.cancel()
    }

    func markStopping() {
        secureInputTracker.markStopping()
    }

    func markFinalized() {
        secureInputTracker.markFinalized()
    }

    func elapsedMs(atUptime uptime: TimeInterval = ProcessInfo.processInfo.systemUptime) -> Int64 {
        secureInputTracker.elapsedMs(atUptime: uptime)
    }

    @discardableResult
    func claimExplicitStopConsumption() -> Bool {
        lock.withLock {
            if consumedByExplicitStop {
                return false
            }
            consumedByExplicitStop = true
            return true
        }
    }

    var wasConsumedByExplicitStop: Bool {
        lock.withLock { consumedByExplicitStop }
    }

    func existingFinalizationTask() -> Task<RecordStopResult, Never>? {
        lock.withLock { finalizationTask }
    }

    func storeFinalizationTask(_ task: Task<RecordStopResult, Never>) {
        lock.withLock { finalizationTask = task }
    }

    func snapshotStatus() -> (frameCount: Int, droppedSecureFrames: Int, cachedBytes: Int) {
        let (frames, bytes) = lock.withLock { (frameCount, cachedBytes) }
        return (frames, secureInputTracker.droppedSecureFrames, bytes)
    }

    func recordDroppedSecureFrame(duringFinalization: Bool = false) {
        secureInputTracker.recordDroppedSecureFrame(duringFinalization: duringFinalization)
    }

    /// Invoked strictly on `ScreenRecordingEngine.sampleQueue`.
    func appendSampleBufferOnSampleQueue(_ sampleBuffer: CMSampleBuffer) -> AppendOutcome {
        guard !secureInputTracker.isStopping else { return .skipped }
        guard writer.status == .writing else { return .writerFailed }

        let pts = CMSampleBufferGetPresentationTimeStamp(sampleBuffer)
        guard pts.isValid, !pts.isIndefinite else { return .skipped }

        if let prev = lastPTS, CMTimeCompare(pts, prev) <= 0 {
            return .skipped
        }
        guard videoInput.isReadyForMoreMediaData else { return .skipped }

        if !sessionStarted {
            writer.startSession(atSourceTime: pts)
            sessionStarted = true
        }

        if videoInput.append(sampleBuffer) {
            lastPTS = pts
            secureInputTracker.resetSpanOnAppendedFrame()
            let newCount: Int = lock.withLock {
                frameCount += 1
                return frameCount
            }

            // Periodically check live staging bytes (including AVAssetWriter's `+faststart`
            // `.sb-*` sibling file) against `max_bytes` on an FPS-scaled cadence (~4 checks/sec).
            let stride = RecordingConstants.maxBytesCheckStride(fps: params.fps)
            if newCount % stride == 0 {
                let currentBytes = measureLiveBytes()
                lock.withLock { cachedBytes = currentBytes }
                if currentBytes >= params.maxBytes {
                    secureInputTracker.markStopping()
                    return .hitMaxBytes
                }
            }
            return .appended
        } else {
            return writer.status == .failed ? .writerFailed : .skipped
        }
    }

    /// Invoked strictly on `ScreenRecordingEngine.sampleQueue` during instant-stop static fallback.
    func appendFallbackSamplesOnSampleQueue(first: CMSampleBuffer, second: CMSampleBuffer?) {
        guard writer.status == .writing, !sessionStarted else { return }
        let pts0 = CMSampleBufferGetPresentationTimeStamp(first)
        writer.startSession(atSourceTime: pts0)
        sessionStarted = true
        if videoInput.isReadyForMoreMediaData && videoInput.append(first) {
            lastPTS = pts0
            lock.withLock { frameCount += 1 }
            if let second, videoInput.isReadyForMoreMediaData {
                let pts1 = CMSampleBufferGetPresentationTimeStamp(second)
                if CMTimeCompare(pts1, pts0) > 0 && videoInput.append(second) {
                    lastPTS = pts1
                    lock.withLock { frameCount += 1 }
                }
            }
        }
    }

    /// Returns the total live encoded bytes on disk across `tempVideoPath` and AVAssetWriter's
    /// `+faststart` temporary sibling (`<tempFileName>.sb-*`). When `shouldOptimizeForNetworkUse`
    /// is enabled, macOS AVAssetWriter keeps `tempVideoPath` at 0 bytes until `finishWriting()` and
    /// streams media payloads into the `.sb-*` sibling file.
    func measureLiveBytes() -> Int {
        var total = 0
        var mainSt = stat()
        if stat(tempVideoPath, &mainSt) == 0 {
            total += max(0, Int(mainSt.st_size))
        }

        if let cachedPath = lock.withLock({ cachedFaststartSidecarPath }) {
            var sideSt = stat()
            if stat(cachedPath, &sideSt) == 0 {
                return total + max(0, Int(sideSt.st_size))
            }
            // Sidecar rotated or removed; clear cache and rescan once.
            lock.withLock {
                if cachedFaststartSidecarPath == cachedPath {
                    cachedFaststartSidecarPath = nil
                }
            }
        }

        let sbPrefix = tempFileName + ".sb-"
        guard let dir = opendir(tempParentPath) else { return total }
        defer { closedir(dir) }

        var firstMatchedPath: String?
        while let entryPtr = readdir(dir) {
            let name = withUnsafePointer(to: entryPtr.pointee.d_name) { ptr in
                ptr.withMemoryRebound(to: CChar.self, capacity: Int(NAME_MAX)) { cStr in
                    String(cString: cStr)
                }
            }
            guard name.hasPrefix(sbPrefix) else { continue }
            let fullPath = tempParentPath == "/" ? "/\(name)" : "\(tempParentPath)/\(name)"
            var sideSt = stat()
            if stat(fullPath, &sideSt) == 0 {
                total += max(0, Int(sideSt.st_size))
                if firstMatchedPath == nil {
                    firstMatchedPath = fullPath
                }
            }
        }
        if let firstMatchedPath {
            lock.withLock {
                cachedFaststartSidecarPath = firstMatchedPath
            }
        }
        return total
    }

    func makeAbortedResult(status: RecordStopStatus) -> RecordStopResult {
        let counts = snapshotStatus()
        let durationS = max(0.0, ProcessInfo.processInfo.systemUptime - startedUptime)
        return RecordStopResult(
            recordingId: recordingId,
            path: videoPath,
            eventsPath: eventsPath,
            status: status,
            durationS: durationS,
            frameCount: counts.frameCount,
            measuredFps: durationS > 0.001 ? Double(counts.frameCount) / durationS : 0.0,
            bytes: 0,
            width: width,
            height: height,
            codec: RecordingConstants.codecName,
            droppedSecureFrames: counts.droppedSecureFrames,
            eventCount: eventWriter?.count ?? 0,
            captureBounds: captureBounds,
            backingScale: backingScale
        )
    }
}
