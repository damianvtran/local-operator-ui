import AppKit
import AudioToolbox
import ComputerCore
@testable import LocalOperatorComputer
import CoreGraphics
import Foundation
import os
import Testing

@Suite("Pill Waveform, VoiceProcessingIO Fallback & DiscoveryStore Supersession")
struct PillWaveformAndLifecycleTests {

    // MARK: - 1. PillWaveformLevel

    @Test("PillWaveformLevel gates room tone to 0 and keeps quiet speech clearly visible")
    func waveformLevelNoiseGateAndQuietSpeech() {
        var level = PillWaveformLevel()

        // Room tone below noiseFloor (0.0035) stays cleanly at 0.0.
        for rms: Float in [0.0, 0.001, 0.002, 0.003, 0.0035] {
            let out = level.advance(rawRMS: rms)
            #expect(out == 0.0, "Room tone RMS \(rms) must gate to 0.0, got \(out)")
        }

        // Quiet speech (~0.012 RMS) produces a clearly visible bar (> 0.25).
        let quiet = level.advance(rawRMS: 0.012)
        #expect(quiet > 0.25 && quiet <= 1.0, "Quiet speech (0.012) should be visibly active (> 0.25), got \(quiet)")
    }

    @Test("PillWaveformLevel bounds loud speech, decays smoothly on silence, ages skipped ticks, and handles non-finite inputs")
    func waveformLevelBoundsDecayAndSanitization() {
        var level = PillWaveformLevel()

        // Loud and extreme inputs remain strictly bounded in 0...1 and never clip or produce NaN.
        for rms: Float in [0.5, 0.85, 1.0, 4.0] {
            let out = level.advance(rawRMS: rms)
            #expect(out.isFinite && out > 0.5 && out <= 1.0, "Loud RMS \(rms) must stay bounded in (0.5, 1.0], got \(out)")
        }

        // Silence release decays monotonically toward 0.
        let peak = level.shown
        let step1 = level.advance(rawRMS: 0.0)
        let step2 = level.advance(rawRMS: 0.0)
        #expect(step1 < peak && step2 < step1 && step2 >= 0.0, "Silence should decay monotonically (\(peak) -> \(step1) -> \(step2))")

        // skippedTicks ages stale peak rapidly (never replays stale peak after hidden/suspended window).
        _ = level.advance(rawRMS: 0.6)
        let afterSuspend = level.advance(rawRMS: 0.0, skippedTicks: 20)
        #expect(afterSuspend < 0.001, "20 skipped silent ticks should decay stale peak near 0, got \(afterSuspend)")

        // NaN, +Inf, -Inf, and negative values are sanitized cleanly to silence without poisoning state.
        for bad: Float in [.nan, .infinity, -.infinity, -0.5] {
            let out = level.advance(rawRMS: bad)
            #expect(out.isFinite && out >= 0.0 && out <= 1.0, "Non-finite/negative input \(bad) must sanitize cleanly, got \(out)")
        }

        // reset() restores baseline referenceFloor and shown == 0.
        _ = level.advance(rawRMS: 0.9)
        level.reset()
        #expect(level.reference == PillWaveformLevel.referenceFloor)
        #expect(level.shown == 0.0)
    }

    // MARK: - 2. PillWaveformGeometry

    @Test("PillWaveformGeometry computes exact symmetric odd counts for 272pt and 232pt lanes")
    func waveformGeometryCountsAndSymmetry() {
        let full = PillWaveformGeometry(laneWidth: 272.0)
        #expect(full.capsuleCount == 33, "272 pt lane must produce exact 33 capsules, got \(full.capsuleCount)")
        #expect(full.capsuleCount % 2 == 1)
        #expect(abs(full.x(at: 0) - 8.0) < 0.001, "First capsule starts at exact 8 pt inset")
        let lastRight = full.x(at: full.capsuleCount - 1) + PillWaveformGeometry.capsuleWidth
        #expect(abs((272.0 - lastRight) - 8.0) < 0.001, "Last capsule ends at exact 8 pt trailing inset")

        // Exact mirror symmetry around the center capsule.
        let mid = full.capsuleCount / 2
        let midCenter = full.x(at: mid) + PillWaveformGeometry.capsuleWidth / 2.0
        #expect(abs(midCenter - 136.0) < 0.001, "Center capsule aligns with exact 136 pt lane midpoint")

        let compactLane = PillWaveformGeometry(laneWidth: 232.0)
        #expect(compactLane.capsuleCount == 27, "232 pt lane (Stop visible) must produce exact 27 capsules, got \(compactLane.capsuleCount)")
        #expect(compactLane.capsuleCount % 2 == 1)
        let compactLastRight = compactLane.x(at: compactLane.capsuleCount - 1) + PillWaveformGeometry.capsuleWidth
        #expect(abs((232.0 - compactLastRight) - 8.0) < 0.001)

        // Narrow/zero/negative/NaN lanes never crash and produce 0 capsules below capsuleWidth.
        #expect(PillWaveformGeometry(laneWidth: 0).capsuleCount == 0)
        #expect(PillWaveformGeometry(laneWidth: 16).capsuleCount == 0)
        #expect(PillWaveformGeometry(laneWidth: 18).capsuleCount == 0)
        #expect(PillWaveformGeometry(laneWidth: -10).capsuleCount == 0)
        #expect(PillWaveformGeometry(laneWidth: .nan).capsuleCount == 0)
        #expect(PillWaveformGeometry(laneWidth: 19).capsuleCount == 1)
    }

    @Test("PillWaveformGeometry bar heights stay within 3...22pt and respect Reduce Motion")
    func waveformGeometryHeightsAndReduceMotion() {
        let geom = PillWaveformGeometry(laneWidth: 272.0)
        let centerIdx = geom.capsuleCount / 2

        // Reduce Motion disables idle breathing (level == 0 -> exact 3.0 pt everywhere) and ripple.
        for idx in 0..<geom.capsuleCount {
            let silent = geom.barHeight(at: idx, level: 0.0, phaseSeconds: 1.7, reducedMotion: true)
            #expect(abs(silent - PillWaveformGeometry.minBarHeight) < 0.0001)

            let peakT1 = geom.barHeight(at: idx, level: 1.0, phaseSeconds: 0.1, reducedMotion: true)
            let peakT2 = geom.barHeight(at: idx, level: 1.0, phaseSeconds: 2.3, reducedMotion: true)
            #expect(abs(peakT1 - peakT2) < 0.0001, "Reduce Motion height must be phase-invariant")
            #expect(peakT1 >= PillWaveformGeometry.minBarHeight && peakT1 <= PillWaveformGeometry.maxBarHeight)
        }

        // Center capsule hits exact 22.0 pt at level == 1.0 (Reduce Motion), tapering symmetrically outward.
        let centerPeak = geom.barHeight(at: centerIdx, level: 1.0, phaseSeconds: 0.0, reducedMotion: true)
        let edgePeak = geom.barHeight(at: 0, level: 1.0, phaseSeconds: 0.0, reducedMotion: true)
        let oppositeEdgePeak = geom.barHeight(at: geom.capsuleCount - 1, level: 1.0, phaseSeconds: 0.0, reducedMotion: true)
        #expect(abs(centerPeak - PillWaveformGeometry.maxBarHeight) < 0.001)
        #expect(abs(edgePeak - oppositeEdgePeak) < 0.001)
        #expect(edgePeak < centerPeak && edgePeak > PillWaveformGeometry.minBarHeight)

        // Normal motion stays strictly within [3.0, 22.0] across all levels & phases.
        for level: CGFloat in [0.0, 0.25, 0.65, 1.0, 2.0] {
            for t: CGFloat in [0.0, 0.4, 1.2, 2.1] {
                for idx in 0..<geom.capsuleCount {
                    let h = geom.barHeight(at: idx, level: level, phaseSeconds: t, reducedMotion: false)
                    #expect(h >= PillWaveformGeometry.minBarHeight && h <= PillWaveformGeometry.maxBarHeight)
                }
            }
        }
    }

    // MARK: - 3. VoiceCaptureCoordinator RMS Metering & VoiceProcessingIO Silent-Stream Fallback

    // A runner-provided config enables persistence even when headless. Each
    // press sequence needs a fresh preference so a parallel case cannot turn a
    // cold typing summon into an automatic voice resume (or vice versa).
    private static func voiceTestConfig() throws -> URL {
        let dir = FileManager.default.temporaryDirectory.appendingPathComponent("lo-voice-\(UUID().uuidString)", isDirectory: true)
        try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: false, attributes: [.posixPermissions: 0o700])
        return dir
    }

    /// Optional captures of the actual offscreen row, not synthetic preview levels or desktop pixels.
    @MainActor
    private static func saveVoiceFrame(_ row: PillRowView, config: URL, name: String) throws {
        guard ProcessInfo.processInfo.environment["COMPUTER_VOICE_TEST_FRAMES"] == "1" else { return }
        row.layoutSubtreeIfNeeded()
        let bitmap = try #require(row.bitmapImageRepForCachingDisplay(in: row.bounds))
        row.cacheDisplay(in: row.bounds, to: bitmap)
        let png = try #require(bitmap.representation(using: .png, properties: [:]))
        let destination = config.deletingLastPathComponent()
            .appendingPathComponent("\(config.lastPathComponent)-\(name).png")
        try png.write(to: destination, options: .withoutOverwriting)
        print("Offscreen voice frame \(destination.path)")
    }

    @Test("Filtered follow-up: a brief Pill hint, no speech or interruption, same stream through recovery")
    @MainActor
    func voiceFollowUpRetry() async throws {
        NSApplication.shared.setActivationPolicy(.prohibited)
        let backend = TestVoiceFallbackBackend(supportsFallback: false)
        let coordinator = VoiceCaptureCoordinator(backend: backend, clock: TestVoiceClock())
        let config = try Self.voiceTestConfig()
        defer { try? FileManager.default.removeItem(at: config) }
        let app = CompanionAppDelegate(
            options: CompanionLaunchOptions(configDirOverride: config.path, disableHotkey: true, isHeadless: true),
            voiceManager: VoiceCaptureManager(coordinator: coordinator)
        )
        let context = AuthenticatedRequestContext(requestId: "sim", invocationSource: .directUI,
            sessionId: "fixture", turnId: nil, workerId: nil, leaseId: nil, hasValidControlKey: true)
        let poll = DirectEventsParams(hostVoiceRouting: true)
        _ = try await app.handleDirectEvents(context: context, params: poll)
        let pill = app.prepareDirectSummon()
        defer { pill.onEscape?() }
        pill.prewarmOffscreen()
        let row = try #require(pill.inputField?.superview as? PillRowView)
        #expect(row.micButton.sendAction(row.micButton.action, to: row.micButton.target))
        await app.waitForVoiceStartup()
        let events = try await app.handleDirectEvents(context: context, params: poll)
        let id = try #require(events.events.first?.voiceCapture)
        _ = try await app.handleDirectAck(context: context, params: DirectAckParams(
            requestId: try #require(id.requestId), accepted: true, voiceCapture: id))
        let stream = try await app.handleVoiceStream(context: context,
            params: VoiceStreamParams(bindingId: id.bindingId, streamMode: true, voiceCapture: id))
        let request = UUID().uuidString
        func send(_ cue: VoiceLiveCue, code: String? = nil) async throws -> Bool {
            let result = try await app.handleVoiceCue(context: context, params: VoiceCueParams(
                bindingId: id.bindingId, cue: cue, code: code,
                requestId: cue == .working || cue == .settled ? request : nil, voiceCapture: id))
            await withCheckedContinuation { signal in DispatchQueue.main.async { signal.resume() } }
            return result.applied
        }
        let retry = "voice_lock_bystander"
        let first = (0..<6_400).map { Int16(6500 * sin(Double($0) * 0.137)) }
        let followUp = (0..<9_600).map { Int16(2200 * sin(Double($0) * 0.058)) }
        backend.pushPCM(first)
        #expect(try await send(.speechDetected))
        #expect(try await send(.working))
        // The second utterance straddles the working -> listening transition, and
        // never gets a verified onset. Local sound is not authority to interrupt.
        backend.pushPCM(Array(followUp.prefix(3_777)))
        #expect(try await !send(.listening, code: retry))
        #expect(try await send(.settled))
        backend.pushPCM(Array(followUp.dropFirst(3_777)))
        #expect(try await send(.listening, code: retry))
        try Self.saveVoiceFrame(row, config: config, name: "filtered")
        #expect(row.currentLiveCueForTesting == .retry && !row.showsWaveform)
        #expect(row.inputField.placeholderAttributedString?.string == L10n.t("pill.placeholder.retry"))
        #expect(!row.waveformView.isVerifiedSpeech && !pill.isVisible)
        let after = try await app.handleDirectEvents(context: context, params: poll)
        #expect(!after.events.contains { $0.kind == .directCancel || $0.kind == .voiceUtterance })

        backend.pushPCM(first)
        #expect(try await send(.speechDetected))
        #expect(try await !send(.listening, code: retry))
        #expect(row.currentLiveCueForTesting == nil && row.showsWaveform && row.waveformView.isVerifiedSpeech)
        try Self.saveVoiceFrame(row, config: config, name: "recovered")
        #expect(try await send(.listening))
        let expiry = pill.showFollowUpRetry(for: .milliseconds(1))
        await expiry.value
        #expect(row.currentLiveCueForTesting == nil && row.showsWaveform)
        coordinator.disable(discardStream: true)
        #expect(try await !send(.listening, code: retry))
        var bytes = Data()
        for await batch in stream {
            for frame in try VoiceStreamWireCodec.decodeFrames(from: batch).frames where frame.type == .pcm16 {
                bytes.append(frame.payload.dropFirst(8))
            }
        }
        #expect(bytes == (first + followUp + first).withUnsafeBytes { Data($0) })
    }

    @Test("Stream resumes keep onset audio and send only unsent silence between commands")
    func voiceFollowUpGapWire() async throws {
        let backend = TestVoiceFallbackBackend(supportsFallback: false)
        let coordinator = VoiceCaptureCoordinator(backend: backend, clock: TestVoiceClock())
        let stream = try coordinator.openVoiceStream(bindingId: "synthetic")
        let speech = (0..<6_400).map { Int16(2200 * sin(Double($0) * 0.058)) }
        backend.pushPCM(speech)
        for pauseMs in [1_000, 2_000, 1_900, 7_000] {
            coordinator.setAgentBusy(true)
            backend.pushPCM([Int16](repeating: 0, count: pauseMs * 16))
            coordinator.setAgentBusy(false)
            backend.pushPCM(speech)
        }
        coordinator.disable()
        var gaps: [Int] = []
        var pcm = Data()
        var previousShortGap = false
        for await batch in stream {
            for frame in try VoiceStreamWireCodec.decodeFrames(from: batch).frames {
                if frame.type == .pcm16 {
                    previousShortGap = false
                    pcm.append(frame.payload.dropFirst(8))
                } else if frame.type == .silenceGap {
                    let gap = try #require(JSONSerialization.jsonObject(with: frame.payload) as? [String: Any])
                    let duration = try #require(gap["duration_ms"] as? Int)
                    #expect(!previousShortGap)
                    previousShortGap = duration < 500
                    gaps.append(duration)
                }
            }
        }
        // 1.5 s of silence is real PCM and 250 ms returns as pre-roll. A short
        // resume gap is followed by PCM; only the 5 s keepalive can precede a gap.
        #expect(gaps == [250, 150, 5_000, 250])
        var expected = speech
        for retainedMs in [1_000, 1_750, 1_750, 1_750] {
            expected += [Int16](repeating: 0, count: retainedMs * 16) + speech
        }
        #expect(pcm == expected.withUnsafeBytes { Data($0) })
    }

    @Test("The Pill waits for input, independently of host adoption, and streams the very first syllable",
          arguments: ["before", "after", "fallback", "stageA", "speechSwap", "muteSwap"])
    @MainActor
    func voiceInputReadiness(order: String) async throws {
        NSApplication.shared.setActivationPolicy(.prohibited)
        let backend = TestVoiceFallbackBackend(supportsFallback: true)
        let clock = TestVoiceClock()
        let coordinator = VoiceCaptureCoordinator(backend: backend, clock: clock)
        let config = try Self.voiceTestConfig()
        defer { try? FileManager.default.removeItem(at: config) }
        let app = CompanionAppDelegate(
            options: CompanionLaunchOptions(configDirOverride: config.path, disableHotkey: true, isHeadless: true),
            voiceManager: VoiceCaptureManager(coordinator: coordinator),
            verifyingWatchdogTimeoutSeconds: 0.14
        )
        let context = AuthenticatedRequestContext(requestId: "sim", invocationSource: .directUI,
            sessionId: "fixture", turnId: nil, workerId: nil, leaseId: nil, hasValidControlKey: true)
        let poll = DirectEventsParams(hostVoiceRouting: true)
        _ = try await app.handleDirectEvents(context: context, params: poll)
        let pill = app.prepareDirectSummon()
        defer { pill.onEscape?() }
        pill.prewarmOffscreen()
        let row = try #require(pill.inputField?.superview as? PillRowView)
        func saveFrame(_ name: String) throws {
            guard order == "after" || order == "speechSwap" else { return }
            try Self.saveVoiceFrame(row, config: config, name: name)
        }
        func checkReady(_ ready: Bool, line: UInt = #line) {
            let value = row.micButton.accessibilityValue() as? String
            let key = ready ? "pill.mic.a11y_listening" : "pill.mic.a11y_starting"
            #expect(value != key && value == L10n.t(key), "line \(line)")
            #expect(row.showsWaveform == ready && row.waveformView.isHidden != ready, "line \(line)")
        }
        func flushUI() async {
            await withCheckedContinuation { signal in DispatchQueue.main.async { signal.resume() } }
        }

        let pressed = ContinuousClock.now
        #expect(row.micButton.sendAction(row.micButton.action, to: row.micButton.target))
        await app.waitForVoiceStartup()
        let started = ContinuousClock.now
        let events = try await app.handleDirectEvents(context: context, params: poll)
        let id = try #require(events.events.first?.voiceCapture)
        let claim = try await app.handleDirectAck(context: context, params: DirectAckParams(
            requestId: try #require(id.requestId), accepted: true, voiceCapture: id))
        #expect(claim.voiceClaim == id && coordinator.isListening)
        checkReady(false)
        backend.pushPCM([Int16](repeating: 0, count: 320))
        await flushUI()
        checkReady(false)
        if order == "fallback" {
            let retired = try #require(backend.handles.first)
            clock.advance(byMs: Int64(VoiceCaptureCoordinator.voiceProcessingSilenceFallbackMs))
            #expect(retired.stopped && backend.handles.count == 2)
            [Int16(77)].withUnsafeBufferPointer(retired.onPCM)
            await flushUI()
            checkReady(false)
        }
        let speech = (0..<6_400).map { Int16(6500 * sin(Double($0) * 0.137)) }
        func speak() async {
            let first = ContinuousClock.now
            backend.pushPCM(speech)
            await flushUI()
            checkReady(true)
            print("synthetic \(order) press-to-engine \(started - pressed), PCM-to-Pill \(ContinuousClock.now - first)")
        }
        if order == "stageA" {
            _ = try await app.handleVoiceToggle(context: context,
                params: VoiceToggleParams(enabled: true, bindingId: id.bindingId, streamMode: false,
                                          voiceCapture: id, discardLivePrefix: true))
            checkReady(false)
            backend.pushPCM([1]) // Even room tone counts, without a speech or speaker verdict.
            await flushUI()
            checkReady(true)
            return
        }
        if order == "before" { await speak() }
        let stream = try await app.handleVoiceStream(context: context,
            params: VoiceStreamParams(bindingId: id.bindingId, streamMode: true, voiceCapture: id))
        checkReady(order == "before")
        if order == "speechSwap" || order == "muteSwap" {
            // Verify speech on the very first buffer, before the readiness
            // notification runs. A healthy tap must keep its speech state.
            backend.pushPCM([1])
            let detected = try await app.handleVoiceCue(context: context,
                params: VoiceCueParams(bindingId: id.bindingId, cue: .speechDetected, voiceCapture: id))
            await flushUI()
            #expect(detected.applied && row.showsWaveform && row.waveformView.isVerifiedSpeech)
            let old = try #require(backend.handles.first)
            old.changeRoute()
            clock.advance(byMs: Int64(VoiceCaptureCoordinator.routeChangeDebounceMs))
            await flushUI()
            #expect(old.stopped && coordinator.isListening && !coordinator.inputReady)
            checkReady(false)
            try saveFrame("replacement-waiting")

            // Same stream, new device. Verification for the old audio arrives
            // before the new tap's first signal. No terminal cue will follow.
            let delayed = try await app.handleVoiceCue(context: context,
                params: VoiceCueParams(bindingId: id.bindingId, cue: .verifying, voiceCapture: id))
            await flushUI()
            #expect(delayed.applied && app.verifyingWatchdogForTesting == nil)
            checkReady(false)
            backend.pushPCM([1])
            if order == "muteSwap" {
                row.onToggleMic?()
                await flushUI()
                #expect(!coordinator.listeningRequested && !row.showsWaveform)
                #expect(app.verifyingWatchdogForTesting == nil)
                return
            }
            await flushUI()
            let watchdog = try #require(app.verifyingWatchdogForTesting)
            #expect(row.showsWaveform && row.waveformView.isProcessing && row.currentLiveCueForTesting == .verifying)
            try saveFrame("replacement-checking")
            await watchdog.value
            #expect(!watchdog.isCancelled && !row.waveformView.isProcessing && row.currentLiveCueForTesting == nil)
            checkReady(true)
            try saveFrame("replacement-recovered")
            return
        }
        try saveFrame("waiting")
        if order != "before" { await speak() }
        try saveFrame("listening")
        coordinator.disable()
        var bytes = Data()
        for await batch in stream {
            for frame in try VoiceStreamWireCodec.decodeFrames(from: batch).frames where frame.type == .pcm16 {
                bytes.append(frame.payload.dropFirst(8))
            }
        }
        let expected = [Int16](repeating: 0, count: order == "fallback" ? 0 : 320) + speech
        #expect(bytes == expected.withUnsafeBytes { Data($0) })
    }

    @Test("Queued first input cannot light the next press on the same Pill")
    @MainActor
    func voiceInputReadinessAfterMute() async throws {
        NSApplication.shared.setActivationPolicy(.prohibited)
        let backend = TestVoiceFallbackBackend(supportsFallback: true)
        let clock = TestVoiceClock()
        let coordinator = VoiceCaptureCoordinator(backend: backend, clock: clock)
        let config = try Self.voiceTestConfig()
        defer { try? FileManager.default.removeItem(at: config) }
        let app = CompanionAppDelegate(
            options: CompanionLaunchOptions(configDirOverride: config.path, disableHotkey: true, isHeadless: true),
            voiceManager: VoiceCaptureManager(coordinator: coordinator)
        )
        let pill = app.prepareDirectSummon()
        defer { pill.onEscape?() }
        pill.prewarmOffscreen()
        let row = try #require(pill.inputField?.superview as? PillRowView)
        row.onToggleMic?()
        await app.waitForVoiceStartup()
        let first = try #require(backend.handles.first)
        backend.pushPCM([1])
        row.onToggleMic?() // Stop and re-arm before the queued main-thread update.
        row.onToggleMic?()
        await app.waitForVoiceStartup()
        [Int16(1)].withUnsafeBufferPointer(first.onPCM)
        await withCheckedContinuation { signal in DispatchQueue.main.async { signal.resume() } }
        #expect(first.stopped && !row.showsWaveform && coordinator.isListening)
        backend.pushPCM([1])
        await withCheckedContinuation { signal in DispatchQueue.main.async { signal.resume() } }
        #expect(row.showsWaveform && !row.waveformView.isProcessing)
        let second = try #require(backend.handles.last)
        second.changeRoute()
        clock.advance(byMs: Int64(VoiceCaptureCoordinator.routeChangeDebounceMs))
        await withCheckedContinuation { signal in DispatchQueue.main.async { signal.resume() } }
        #expect(second.stopped && !row.showsWaveform)
        backend.pushPCM([1])
        await withCheckedContinuation { signal in DispatchQueue.main.async { signal.resume() } }
        #expect(row.showsWaveform)
    }

    @Test("A blocked input start does not block claim, cancel or dismissal", arguments: [false, true])
    @MainActor
    func voiceStartupOverlap(cancel: Bool) async throws {
        NSApplication.shared.setActivationPolicy(.prohibited)
        let backend = TestVoiceFallbackBackend(supportsFallback: false, startupPCM: [123])
        let coordinator = VoiceCaptureCoordinator(backend: backend, clock: TestVoiceClock())
        let app = CompanionAppDelegate(options: CompanionLaunchOptions(disableHotkey: true, isHeadless: true),
                                       voiceManager: VoiceCaptureManager(coordinator: coordinator))
        let context = AuthenticatedRequestContext(requestId: "sim", invocationSource: .directUI,
            sessionId: "fixture", turnId: nil, workerId: nil, leaseId: nil, hasValidControlKey: true)
        let poll = DirectEventsParams(hostVoiceRouting: true)
        _ = try await app.handleDirectEvents(context: context, params: poll)
        let pill = app.prepareDirectSummon()
        pill.prewarmOffscreen()
        let row = try #require(pill.inputField?.superview as? PillRowView)
        let (entered, signal) = AsyncStream<Void>.makeStream()
        let release = DispatchSemaphore(value: 0)
        defer { release.signal(); pill.onEscape?() }
        backend.beforeReturn = {
            signal.yield(())
            signal.finish()
            if Thread.isMainThread { Issue.record("CoreAudio startup blocked AppKit") }
            else { release.wait() }
        }
        row.onToggleMic?()
        for await _ in entered { break }
        let events = try await app.handleDirectEvents(context: context, params: poll)
        let id = try #require(events.events.first?.voiceCapture)
        let claim = try await app.handleDirectAck(context: context, params: DirectAckParams(
            requestId: try #require(id.requestId), accepted: true, voiceCapture: id))
        #expect(claim.voiceClaim == id && coordinator.listeningRequested && !coordinator.isListening)
        #expect(!row.showsWaveform)
        if cancel { row.onEscape?() }
        release.signal()
        await app.waitForVoiceStartup()
        #expect(coordinator.isListening == !cancel && row.showsWaveform == !cancel)
        let engine = try #require(backend.handles.first)
        #expect(engine.stopped == cancel)
        if cancel {
            #expect(throws: ComputerAPIError.self) {
                _ = try app.startHostVoice(bindingId: id.bindingId, capture: id) {
                    try coordinator.openVoiceStream(bindingId: id.bindingId, capture: id)
                }
            }
            #expect(backend.handles.count == 1 && coordinator.latestInputRMS == 0)
            return
        }
        _ = try app.startHostVoice(bindingId: id.bindingId, capture: id) {
            try coordinator.openVoiceStream(bindingId: id.bindingId, capture: id)
        }
        func cue(_ cue: VoiceLiveCue, _ code: String? = nil) async throws {
            let result = try await app.handleVoiceCue(context: context, params: VoiceCueParams(
                bindingId: id.bindingId, cue: cue, code: code, voiceCapture: id))
            #expect(result.applied)
        }
        try await cue(.listening, "try_again") // passive filter from an older host
        #expect(row.showsWaveform && !row.waveformView.isProcessing)
        try await cue(.verifying)
        #expect(row.showsWaveform && row.waveformView.isProcessing)
        try await cue(.listening, "try_again") // Verification alone does not imply an attempted command either.
        #expect(row.showsWaveform && !row.waveformView.isProcessing)
        try await cue(.listening)
        #expect(row.showsWaveform && !row.waveformView.isProcessing)
    }

    @Test("Only the current Stage A utterance can become an editable, unsent draft",
          arguments: ["review", "empty", "edit", "typed", "partial", "hidden", "muted", "wrong",
                      "superseded", "admitted", "rebound", "restarted"])
    @MainActor
    func voiceReviewDraft(phase: String) async throws {
        NSApplication.shared.setActivationPolicy(.prohibited)
        let backend = TestVoiceFallbackBackend(supportsFallback: false)
        let coordinator = VoiceCaptureCoordinator(backend: backend, clock: TestVoiceClock())
        let app = CompanionAppDelegate(options: CompanionLaunchOptions(disableHotkey: true, isHeadless: true),
                                       voiceManager: VoiceCaptureManager(coordinator: coordinator))
        let context = AuthenticatedRequestContext(requestId: "sim", invocationSource: .directUI,
            sessionId: "fixture", turnId: nil, workerId: nil, leaseId: nil, hasValidControlKey: true)
        let poll = DirectEventsParams(hostVoiceRouting: phase == "restarted" ? nil : false)
        _ = try await app.handleDirectEvents(context: context, params: poll)
        let pill = app.prepareDirectSummon()
        pill.prewarmOffscreen()
        defer { pill.onEscape?() }
        let row = try #require(pill.inputField?.superview as? PillRowView)
        row.onToggleMic?()
        await app.waitForVoiceStartup()
        let command = (0..<3_200).map { Int16(6500 * sin(Double($0) * 0.137)) } + [Int16](repeating: 0, count: 6_400)
        backend.pushPCM(command)
        let events = try await app.handleDirectEvents(context: context, params: poll)
        let request = try #require(events.events.last?.requestId)
        #expect(events.events.last?.kind == .voiceUtterance && row.showsWaveform)
        var target = request
        switch phase {
        case "hidden": row.onEscape?()
        case "muted": row.onToggleMic?()
        case "rebound": _ = app.prepareDirectSummon()
        case "restarted": // A legacy host does not supply a capture id for either press.
            row.onToggleMic?()
            row.onToggleMic?()
            await app.waitForVoiceStartup()
            #expect(coordinator.isListening)
        case "wrong": target = "not-an-utterance"
        case "superseded": backend.pushPCM(command)
        case "edit", "typed":
            row.inputField.stringValue = "newer edit"
            row.controlTextDidChange(Notification(name: NSControl.textDidChangeNotification))
            if phase == "typed" {
                pill.onSubmit?("newer edit")
                let submits = try await app.handleDirectEvents(context: context, params: poll)
                target = try #require(submits.events.last?.requestId)
            }
        default: break
        }
        let ack = DirectAckParams(requestId: target, accepted: true,
            partialTranscript: ["partial", "admitted"].contains(phase) ? "admitted" : nil,
            reviewDraft: ["empty", "admitted"].contains(phase) ? nil : "review me")
        _ = try await app.handleDirectAck(context: context, params: ack)
        let after = try await app.handleDirectEvents(context: context, params: DirectEventsParams(afterSeq: events.latestSeq))
        if phase == "review" {
            #expect(!coordinator.listeningRequested && backend.handles.first?.stopped == true)
            #expect(row.inputField.stringValue == "review me" && row.inputField.isEditable)
            #expect(after.events.map(\.kind) == [.voiceMute])
            row.inputField.stringValue = "explicit edit"
            _ = try await app.handleDirectAck(context: context, params: ack)
            #expect(row.inputField.stringValue == "explicit edit")
        } else if phase == "edit" || phase == "typed" {
            #expect(row.inputField.stringValue == "newer edit")
        } else {
            #expect(row.inputField.stringValue.isEmpty)
            if phase == "empty" { #expect(row.showsWaveform && coordinator.isListening && after.events.isEmpty) }
            if phase == "admitted" { #expect(!row.showsWaveform && coordinator.isListening) }
        }
    }

    @Test("Draft acknowledgement is capability gated and cannot double as admission")
    func voiceReviewWire() throws {
        #expect(ComputerProtocol.defaultCapabilities.contains("voice_review_draft"))
        func decode(_ fields: String) throws -> DirectAckParams {
            try JSONDecoder().decode(DirectAckParams.self, from: Data("{\"request_id\":\"x\",\(fields)}".utf8))
        }
        #expect(try decode(#""accepted":true,"review_draft":"review""#).reviewDraft == "review")
        for bad in [#""accepted":false,"review_draft":"review""#, #""accepted":true,"review_draft":1"#,
                    #""accepted":true,"review_draft":" ""#, #""accepted":true,"review_draft":"review","partial_transcript":"draft""#] {
            #expect(throws: RequestValidationError.self) { _ = try decode(bad) }
        }
    }

    @Test("A click, key clack, hum, DC or hiss cannot open the stream, signal onset or interrupt playback")
    func passiveAcousticGate() throws {
        func tone(_ hz: Double, _ frames: Int, amp: Double = 5400) -> [Int16] {
            (0..<(160 * frames)).map { Int16(amp * sin(2 * .pi * hz * Double($0) / 16_000)) }
        }
        var click = [Int16](repeating: 0, count: 160)
        click[15] = 28_000
        let tail = [Int16](repeating: 0, count: 25_600)
        // The 10 ms plosive is part of a minimum-length (100 ms) utterance, not
        // a reason to lose either the command or the earliest 10 ms of pre-roll.
        let command = [Int16](repeating: 2, count: 4_000) + click + tone(220, 9)
        let spoken = VoiceVADEngine().process(command + tail).compactMap { event -> VoiceVADEngine.Utterance? in
            if case let .utterance(utterance) = event { return utterance }
            return nil
        }
        #expect(spoken.count == 1 && spoken.first?.pcm16.starts(with: command) == true)
        let hum = VoiceVADEngine(config: .streamSquelch).process(tone(60, 500))
        #expect(hum.count == 1)
        guard case .silenceGap = hum.first else { Issue.record("Missing keepalive during hum"); return }
        let noise = [click, click + tone(6_000, 3), click + tone(50, 12), tone(60, 40),
                     tone(440, 1), [Int16](repeating: 4_000, count: 1_600), tone(5_500, 20)]
        for stream in [false, true] {
            let backend = TestVoiceFallbackBackend(supportsFallback: false)
            let coordinator = VoiceCaptureCoordinator(backend: backend, clock: TestVoiceClock())
            defer { coordinator.disable(discardStream: true) }
            let reactions = TestAtomicCounter()
            coordinator.setCallbacks(onSpeechStateChanged: { _ in reactions.increment() },
                onSpeechOnset: { _, _, _ in reactions.increment() }, onBargeIn: { reactions.increment() },
                onUtterance: { _ in reactions.increment() }, onPCMChunk: { _, _ in reactions.increment() })
            try coordinator.enable(bindingId: "test", streamMode: stream)
            coordinator.setPlaybackSpeaking(true)
            for clip in noise { backend.pushPCM(clip + tail) }
            #expect(reactions.value == 0)
            backend.pushPCM(click + tone(85, 10, amp: stream ? 155 : 5400) + tail)
            #expect(reactions.value > 0)
        }
    }

    @Test("A private prefix reaches only the exact admitted generation; rejection, revoke and late taps discard")
    func gatedPreroll() async throws {
        let pcm = (0..<1280).map { Int16(sin(2 * .pi * 440 * Double($0) / 16_000) * 8_000) }
        let backend = TestVoiceFallbackBackend(supportsFallback: true)
        let coordinator = VoiceCaptureCoordinator(backend: backend, clock: TestVoiceClock())
        let published = TestAtomicCounter()
        coordinator.setCallbacks(onSpeechStateChanged: { _ in published.increment() }, onBargeIn: { published.increment() },
            onUtterance: { _ in published.increment() }, onPCMChunk: { _, _ in published.increment() })
        let old = VoiceCaptureID(bindingId: "pill", requestId: "old", generation: "a")
        let fresh = VoiceCaptureID(bindingId: "pill", requestId: "new", generation: "b")
        try coordinator.prepareInput(for: old)
        let retired = try #require(backend.handles.first)
        backend.pushPCM(pcm)
        #expect(coordinator.latestInputRMS > 0 && published.value == 0)
        #expect(throws: ComputerAPIError.self) { try coordinator.enable(bindingId: "pill") }
        #expect(throws: ComputerAPIError.self) { _ = try coordinator.openVoiceStream(bindingId: "pill", capture: fresh) }
        #expect(throws: ComputerAPIError.self) { _ = try coordinator.startSampleCapture() }
        #expect(published.value == 0)
        coordinator.discardPreparedInput(for: old)
        #expect(retired.stopped && !coordinator.listeningRequested)
        try coordinator.prepareInput(for: fresh)
        coordinator.discardPreparedInput(for: old)
        pcm.withUnsafeBufferPointer { retired.onPCM($0) }
        #expect(coordinator.latestInputRMS == 0)
        backend.pushPCM(pcm)
        #expect(published.value == 0)
        let stream = try coordinator.openVoiceStream(bindingId: "pill", capture: fresh)
        coordinator.discardPreparedInput(for: fresh)
        #expect(coordinator.isStreamMode && backend.handles.count == 2)
        coordinator.disable()
        var frames: [Data] = []
        for await frame in stream { frames.append(frame) }
        #expect(frames == [VoiceStreamWireCodec.encodePCMChunk(sampleOffset: 0, pcm16: Array(pcm.prefix(640))),
                           VoiceStreamWireCodec.encodePCMChunk(sampleOffset: 640, pcm16: Array(pcm.suffix(640)))])
        try coordinator.prepareInput(for: old)
        backend.pushPCM(pcm)
        backend.permission = .denied
        #expect(throws: ComputerAPIError.self) { try coordinator.enable(bindingId: "pill", capture: old) }
        #expect(!coordinator.listeningRequested && coordinator.latestInputRMS == 0)
    }

    @Test("A live fallback cuts off all earlier PCM and cannot be undone by late stream adoption", arguments: [false, true])
    @MainActor
    func liveFallbackDiscardsPrefix(streamFirst: Bool) async throws {
        NSApplication.shared.setActivationPolicy(.prohibited)
        let backend = TestVoiceFallbackBackend(supportsFallback: false)
        let coordinator = VoiceCaptureCoordinator(backend: backend, clock: TestVoiceClock())
        let manager = VoiceCaptureManager(coordinator: coordinator)
        let app = CompanionAppDelegate(options: CompanionLaunchOptions(disableHotkey: true, isHeadless: true),
                                       voiceManager: manager)
        let context = AuthenticatedRequestContext(requestId: "sim", invocationSource: .directUI,
            sessionId: "fixture", turnId: nil, workerId: nil, leaseId: nil, hasValidControlKey: true)
        let poll = DirectEventsParams(hostVoiceRouting: true)
        _ = try await app.handleDirectEvents(context: context, params: poll)
        let pill = app.prepareDirectSummon()
        defer { pill.onEscape?() }
        pill.onToggleMic?()
        await app.waitForVoiceStartup()
        let events = try await app.handleDirectEvents(context: context, params: poll)
        let id = try #require(events.events.first?.voiceCapture)
        let ack = DirectAckParams(requestId: try #require(id.requestId), accepted: true, voiceCapture: id)
        let claim = try await app.handleDirectAck(context: context, params: ack)
        #expect(claim.voiceClaim == id)
        let speech = (0..<12_800).map { Int16(6500 * sin(Double($0) * 0.137)) }
        let silence = [Int16](repeating: 0, count: 26_000)
        func takes() async throws -> Int {
            let batch = try await app.handleDirectEvents(context: context, params: poll)
            return batch.events.filter { $0.kind == .voiceUtterance && $0.audioB64 != nil }.count
        }
        func adopt() throws -> AsyncStream<Data> {
            try app.startHostVoice(bindingId: id.bindingId, capture: id) {
                try manager.openVoiceStream(bindingId: id.bindingId, capture: id)
            }
        }
        backend.pushPCM(speech + silence)
        #expect(try await takes() == 0)
        if streamFirst { _ = try adopt() }
        let capture = String(decoding: try JSONEncoder().encode(id), as: UTF8.self)
        let wire = #"{"enabled":true,"binding_id":"\#(id.bindingId)","voice_capture":\#(capture),"stream_mode":false,"discard_live_prefix":true}"#
        let params = try JSONDecoder().decode(VoiceToggleParams.self, from: Data(wire.utf8))
        #expect(params.discardLivePrefix == true)
        try app.enableHostVoice(params: params)
        backend.pushPCM(silence)
        #expect(try await takes() == 0)
        #expect(throws: ComputerAPIError.self) { _ = try adopt() }
        #expect(!coordinator.isStreamMode && backend.handles.count == 1)
        backend.pushPCM(speech + silence)
        #expect(try await takes() == 1)
        #expect(ComputerProtocol.defaultCapabilities.contains("voice_discard_live_prefix"))
    }

    @Test("A claimed Stage A resume adopts the local prefix exactly once and only on its scoped enable")
    func stageAClaimedPreroll() throws {
        let backend = TestVoiceFallbackBackend(supportsFallback: false)
        let coordinator = VoiceCaptureCoordinator(backend: backend, clock: TestVoiceClock())
        defer { coordinator.disable(discardStream: true) }
        let router = HostVoiceToggleRouter()
        router.setHostRouting(false)
        guard case let .requested(id) = router.beginEnable(bindingId: "pill", resuming: true) else {
            Issue.record("A Stage A resumption must not bypass the host claim")
            return
        }
        let onsets = TestAtomicCounter()
        coordinator.setCallbacks(onSpeechStateChanged: { _ in }, onSpeechOnset: { _, _, capture in
            #expect(capture == id)
            onsets.increment()
        }, onBargeIn: {}, onUtterance: { _ in })
        try router.prepare(id) { try coordinator.prepareInput(for: id) }
        backend.pushPCM((0..<6400).map { Int16(sin(2 * .pi * 220 * Double($0) / 16_000) * 8_000) })
        func enable() throws {
            try router.start(bindingId: "pill", capture: id) {
                try coordinator.enable(bindingId: "pill", streamMode: false, capture: id)
            }
        }
        #expect(throws: ComputerAPIError.self) { try enable() }
        let ack = DirectAckParams(requestId: try #require(id.requestId), accepted: true, voiceCapture: id)
        #expect(router.acknowledge(ack).voiceClaim == id)
        #expect(onsets.value == 0)
        try enable()
        try enable()
        #expect(onsets.value == 1 && backend.handles.count == 1 && !coordinator.isStreamMode)
        #expect(router.abandonPending() == id)
        #expect(throws: ComputerAPIError.self) { try enable() }
    }

    @Test("The claim deadline preserves a claimed prefix; expiry or failed adoption cannot start a replacement",
          arguments: ["adopt", "unclaimed", "stalled", "denied"])
    @MainActor
    func voiceClaimDeadline(phase: String) async throws {
        NSApplication.shared.setActivationPolicy(.prohibited)
        let pcm = (0..<12_800).map { Int16(6500 * sin(Double($0) * 0.137)) }
        let backend = TestVoiceFallbackBackend(supportsFallback: false, startupPCM: pcm)
        let coordinator = VoiceCaptureCoordinator(backend: backend, clock: TestVoiceClock())
        let app = CompanionAppDelegate(options: CompanionLaunchOptions(disableHotkey: true, isHeadless: true),
                                       voiceManager: VoiceCaptureManager(coordinator: coordinator))
        let context = AuthenticatedRequestContext(requestId: "sim", invocationSource: .directUI,
            sessionId: "fixture", turnId: nil, workerId: nil, leaseId: nil, hasValidControlKey: true)
        let poll = DirectEventsParams(hostVoiceRouting: true)
        _ = try await app.handleDirectEvents(context: context, params: poll)
        let pill = app.prepareDirectSummon()
        defer { pill.onEscape?() }
        pill.onToggleMic?()
        await app.waitForVoiceStartup()
        let events = try await app.handleDirectEvents(context: context, params: poll)
        let id = try #require(events.events.first?.voiceCapture)
        let ack = DirectAckParams(requestId: try #require(id.requestId), accepted: true, voiceCapture: id)
        let engine = try #require(backend.handles.first)
        let claimed = phase != "unclaimed"
        if claimed {
            let result = try await app.handleDirectAck(context: context, params: ack)
            #expect(result.voiceClaim == id)
        }
        let deadline = HostVoiceToggleRouter.monotonicNowMs() + HostVoiceToggleRouter.claimTimeoutMs
        #expect(app.checkVoiceClaim(id, nowMs: deadline) == claimed)
        #expect(engine.stopped == !claimed)
        func adopt() throws -> AsyncStream<Data> {
            try app.startHostVoice(bindingId: id.bindingId, capture: id) {
                try coordinator.openVoiceStream(bindingId: id.bindingId, capture: id)
            }
        }
        if phase == "adopt" {
            let stream = try adopt()
            app.failPendingClaim(id) // an already scheduled deadline cannot revoke an adopted stream
            #expect(coordinator.isStreamMode && backend.handles.count == 1 && !engine.stopped)
            coordinator.disable()
            var frames: [Data] = []
            for await frame in stream { frames.append(frame) }
            let expected = stride(from: 0, to: pcm.count, by: 640).map { offset in
                VoiceStreamWireCodec.encodePCMChunk(sampleOffset: UInt64(offset), pcm16: Array(pcm[offset..<(offset + 640)]))
            }
            #expect(frames == expected)
            return
        }
        if phase == "denied" {
            backend.permission = .denied
            #expect(throws: ComputerAPIError.self) { _ = try adopt() }
            backend.permission = .granted
        } else if phase == "stalled" {
            app.failPendingClaim(id)
        }
        #expect(engine.stopped && !coordinator.listeningRequested)
        let late = try await app.handleDirectAck(context: context, params: ack)
        #expect(late.voiceClaim == nil)
        #expect(throws: ComputerAPIError.self) { _ = try adopt() }
        let after = try await app.handleDirectEvents(context: context, params: DirectEventsParams(afterSeq: events.latestSeq))
        #expect(after.events.count == (claimed ? 1 : 0))
        if claimed {
            let failure = try #require(after.events.first)
            #expect(failure.kind == .voiceMute && failure.voiceCapture == id && failure.reason == "input_failed")
        }
        pill.onToggleMic?()
        await app.waitForVoiceStartup()
        app.failPendingClaim(id)
        #expect(throws: ComputerAPIError.self) { _ = try adopt() }
        #expect(backend.handles.count == 2 && coordinator.isListening)
    }

    @Test("The shortcut restores only chosen voice, after presentation and before a remote claim")
    @MainActor
    func hotkeyVoiceLifecycle() async throws {
        NSApplication.shared.setActivationPolicy(.prohibited)
        let pcm = Array(repeating: Int16(3210), count: 640)
        let backend = TestVoiceFallbackBackend(supportsFallback: false, startupPCM: pcm)
        let coordinator = VoiceCaptureCoordinator(backend: backend, clock: TestVoiceClock())
        let config = try Self.voiceTestConfig()
        defer { try? FileManager.default.removeItem(at: config) }
        let app = CompanionAppDelegate(
            options: CompanionLaunchOptions(configDirOverride: config.path, disableHotkey: true, isHeadless: true),
            voiceManager: VoiceCaptureManager(coordinator: coordinator)
        )
        let context = AuthenticatedRequestContext(requestId: "sim", invocationSource: .directUI,
            sessionId: "fixture", turnId: nil, workerId: nil, leaseId: nil, hasValidControlKey: true)
        let poll = DirectEventsParams(hostVoiceRouting: false)
        _ = try await app.handleDirectEvents(context: context, params: poll)
        var cached: PillWindowController?
        func summon(typing: Bool) {
            app.toggleOrSummonPillFromHotkey { pill, focus in
                #expect(focus == typing && !coordinator.listeningRequested)
                if cached == nil { pill.prewarmOffscreen() }
                cached = pill
                return true // Offscreen presenter + purely synthetic audio backend.
            }
        }
        summon(typing: true)
        let pill = try #require(cached)
        let row = try #require(pill.inputField?.superview as? PillRowView)
        #expect(backend.handles.isEmpty)
        row.onToggleMic?()
        await app.waitForVoiceStartup()
        #expect(coordinator.isListening && row.showsWaveform)
        row.onEscape?()
        #expect(!coordinator.listeningRequested && backend.handles.last?.stopped == true)
        app.toggleOrSummonPillFromHotkey { _, _ in false }
        #expect(backend.handles.count == 1)
        backend.permission = .notDetermined
        summon(typing: true)
        #expect(backend.handles.count == 1)
        row.onEscape?()
        backend.permission = .granted
        var times: [Double] = []
        for _ in 0..<15 {
            let start = ProcessInfo.processInfo.systemUptime
            summon(typing: false)
            await app.waitForVoiceStartup()
            let rms = coordinator.latestInputRMS
            times.append((ProcessInfo.processInfo.systemUptime - start) * 1000)
            #expect(rms > 0 && row.showsWaveform)
            app.toggleOrSummonPillFromHotkey { _, _ in Issue.record("Shortcut did not dismiss"); return false }
            #expect(!coordinator.listeningRequested && backend.handles.last?.stopped == true)
        }
        times.sort()
        print("Offscreen hotkey to synthetic startup PCM (ms) n=\(times.count) median=\(times[times.count / 2]) max=\(times.last!)")
        let prior = try await app.handleDirectEvents(context: context, params: poll)
        let toggles = prior.events.filter { $0.kind == .voiceToggle }
        #expect(toggles.count == times.count && toggles.allSatisfy { $0.reason == "stage_a_resume" })
        #expect(!prior.events.contains { $0.kind == .voiceUtterance || $0.audioB64 != nil })
        let last = try #require(toggles.last?.voiceCapture)
        let stale = try await app.handleDirectAck(context: context, params: DirectAckParams(
            requestId: try #require(last.requestId), accepted: true, voiceCapture: last))
        #expect(stale.voiceClaim == nil)
        summon(typing: false)
        row.onToggleMic?()
        row.onEscape?()
        summon(typing: true)
        #expect(!coordinator.listeningRequested)
        row.onToggleMic?()
        row.onToggleMic?()
        row.onToggleMic?()
        await app.waitForVoiceStartup()
        let warm = try await app.handleDirectEvents(context: context, params: poll)
        let event = try #require(warm.events.last)
        #expect(event.kind == .voiceToggle && event.reason == "stage_a_resume" && coordinator.isListening)
        _ = try await app.handleDirectAck(context: context, params: DirectAckParams(
            requestId: try #require(event.requestId), accepted: false, voiceCapture: event.voiceCapture))
        #expect(!coordinator.listeningRequested && !row.showsWaveform)
        row.onToggleMic?()
        row.inputField.stringValue = "typing"
        row.controlTextDidChange(Notification(name: NSControl.textDidChangeNotification))
        #expect(!coordinator.listeningRequested)
        row.onEscape?()
        summon(typing: true)
        #expect(!coordinator.listeningRequested)
        row.onEscape?()
    }

    @Test("Stage A scopes onset, utterance and later input failure to the same local press", arguments: [false, true])
    @MainActor
    func stageAInputFailureEvent(spoken: Bool) async throws {
        let clock = TestVoiceClock()
        let backend = TestVoiceFallbackBackend(supportsFallback: true)
        let coordinator = VoiceCaptureCoordinator(backend: backend, clock: clock)
        let app = CompanionAppDelegate(options: CompanionLaunchOptions(disableHotkey: true, isHeadless: true),
                                       voiceManager: VoiceCaptureManager(coordinator: coordinator))
        let context = AuthenticatedRequestContext(requestId: "sim", invocationSource: .directUI,
            sessionId: "fixture", turnId: nil, workerId: nil, leaseId: nil, hasValidControlKey: true)
        _ = try await app.handleDirectEvents(context: context, params: DirectEventsParams(hostVoiceRouting: false))
        let pill = app.prepareDirectSummon()
        pill.onToggleMic?()
        await app.waitForVoiceStartup()
        if spoken {
            backend.pushPCM(Array(repeating: 0, count: 3200))
            backend.pushPCM((0..<12_800).map { Int16(6500 * sin(Double($0) * 0.137)) })
            backend.pushPCM(Array(repeating: 0, count: 26_000))
            clock.advance(byMs: Int64(VoiceCaptureCoordinator.voiceProcessingSilenceFallbackMs))
        }
        let before = try await app.handleDirectEvents(context: context, params: DirectEventsParams())
        let id = try #require(before.localVoiceCapture)
        if spoken {
            #expect(id.requestId == nil && before.events.map(\.kind) == [.voiceOnset, .voiceUtterance])
            #expect(before.events.allSatisfy { $0.voiceCapture == id })
            #expect(before.events.last?.requestId != nil)
        }
        for _ in 0..<2 { clock.advance(byMs: Int64(VoiceCaptureCoordinator.voiceProcessingSilenceFallbackMs)) }
        let after = try await app.handleDirectEvents(context: context, params: DirectEventsParams(
            afterSeq: before.latestSeq, waitMs: Int(HostVoiceToggleRouter.claimTimeoutMs)))
        // Only the non-waiting /direct/events snapshot used by host teardown
        // carries localVoiceCapture; the event long-poll carries its own scope.
        let snapshot = try await app.handleDirectEvents(context: context, params: DirectEventsParams())
        #expect(!coordinator.listeningRequested && snapshot.localVoiceCapture == id)
        let event = try #require(after.events.first)
        #expect(event.kind == .voiceMute && event.reason == "input_failed" && event.voiceCapture == id)
        #expect(event.bindingId == id.bindingId && event.audioB64 == nil)
        pill.onEscape?()
    }

    @Test("A short command beginning inside engine.start reaches the stream; a retired tap cannot feed a new press")
    func speechAtStreamStartup() async throws {
        let pcm = (0..<1280).map { Int16(sin(2 * .pi * 440 * Double($0) / 16_000) * 8_000) }
        let backend = TestVoiceFallbackBackend(supportsFallback: false, startupPCM: pcm)
        let coordinator = VoiceCaptureCoordinator(backend: backend, clock: TestVoiceClock())
        let first = try coordinator.openVoiceStream(bindingId: "first")
        let retired = try #require(backend.handles.first)
        coordinator.disable()
        #expect(retired.stopped)
        var frames: [Data] = []
        for await frame in first { frames.append(frame) }
        #expect(frames.count == 2)
        #expect(frames == [
            VoiceStreamWireCodec.encodePCMChunk(sampleOffset: 0, pcm16: Array(pcm.prefix(640))),
            VoiceStreamWireCodec.encodePCMChunk(sampleOffset: 640, pcm16: Array(pcm.suffix(640))),
        ])

        let second = try coordinator.openVoiceStream(bindingId: "second")
        backend.pushPCM([Int16](repeating: 0, count: 160))
        pcm.withUnsafeBufferPointer { retired.onPCM($0) }
        #expect(coordinator.latestInputRMS == 0)
        coordinator.disable(discardStream: true)
        var tail: Data?
        for await frame in second { tail = frame }
        #expect(tail == VoiceStreamWireCodec.encodeDiscard())
    }

    @Test("Stream flush preserves the sub-frame tail without admitting residual noise before speech")
    func shortStreamTail() {
        let vad = VoiceVADEngine(config: .streamSquelch)
        let pcm = (0..<713).map { Int16(sin(2 * .pi * 440 * Double($0) / 16_000) * 8_000) }
        let events = vad.process(pcm) + vad.flushIfSpeaking()
        let chunks = events.compactMap { event -> VoiceVADEngine.PCMChunk? in
            if case let .pcmChunk(chunk) = event { return chunk }
            return nil
        }
        #expect(chunks.map(\.sampleOffset) == [0, 640])
        #expect(chunks.flatMap(\.pcm16).count == pcm.count)
        #expect(vad.flushIfSpeaking().isEmpty)
        #expect(vad.process(Array(pcm.suffix(73))).isEmpty)
        #expect(vad.flushIfSpeaking().isEmpty)
    }

    @Test("Both a stalled tap and persistent digital zeros fail closed after standard fallback", arguments: [false, true])
    func inputFailureStopsCapture(zeros: Bool) async throws {
        let clock = TestVoiceClock()
        let backend = TestVoiceFallbackBackend(supportsFallback: true)
        let coordinator = VoiceCaptureCoordinator(backend: backend, clock: clock)
        let failures = TestAtomicCounter()
        coordinator.setCallbacks(onSpeechStateChanged: { _ in }, onBargeIn: {}, onUtterance: { _ in },
            onInputFailure: { [weak coordinator] binding, stopped in
                if binding == "synthetic", coordinator?.isCurrentInputFailure(stopped) == true { failures.increment() }
            })
        let stream = try coordinator.openVoiceStream(bindingId: "synthetic")
        defer { coordinator.disable(discardStream: true) }
        for _ in 0..<2 {
            if zeros { backend.pushPCM(Array(repeating: 0, count: 320)) }
            clock.advance(byMs: 1200)
        }
        #expect(backend.startVoiceProcessingFlags == [true, false])
        try #require(!coordinator.listeningRequested && !coordinator.hasRunningEngine)
        #expect(backend.handles.allSatisfy { $0.stopped })
        #expect(failures.value == 1)
        var frames: [Data] = []
        for await frame in stream { frames.append(frame) }
        let last = try #require(frames.last)
        #expect(last.first == 3)
        #expect(String(decoding: last.dropFirst(5), as: UTF8.self) == #"{"type":"stream.discard","reason":"input_failed"}"#)
    }

    @Test("A route rebuild preserves offsets, coalesces bursts, ignores retired notifications, and cannot reopen a stopped mic")
    func routeRebuildKeepsStream() async throws {
        let clock = TestVoiceClock()
        let backend = TestVoiceFallbackBackend(supportsFallback: true)
        let coordinator = VoiceCaptureCoordinator(backend: backend, clock: clock)
        let stream = try coordinator.openVoiceStream(bindingId: "synthetic-route")
        let pcm = (0..<640).map { Int16(sin(2 * .pi * 440 * Double($0) / 16_000) * 8_000) }
        backend.pushPCM(pcm)
        let original = try #require(backend.handles.first)
        original.changeRoute()
        original.changeRoute() // rapid duplicate / already queued before detachment
        // Trailing debounce holds rebuild until CoreAudio finishes settling (~120 ms).
        #expect(!original.stopped && backend.handles.count == 1)
        clock.advance(byMs: Int64(VoiceCaptureCoordinator.routeChangeDebounceMs))
        #expect(original.stopped && coordinator.isListening)
        #expect(backend.startVoiceProcessingFlags == [true, true])
        backend.pushPCM(pcm)
        coordinator.disable(discardStream: true)
        backend.handles.last?.changeRoute()
        clock.advance(byMs: 2400)
        #expect(!coordinator.hasRunningEngine && backend.handles.count == 2)
        var frames: [Data] = []
        for await frame in stream { frames.append(frame) }
        #expect(frames == [
            VoiceStreamWireCodec.encodePCMChunk(sampleOffset: 0, pcm16: pcm),
            VoiceStreamWireCodec.encodePCMChunk(sampleOffset: 640, pcm16: pcm),
            VoiceStreamWireCodec.encodeDiscard(),
        ])
    }

    @Test("A route change racing Stop tears down the replacement, never reconnects or reports input failure")
    func routeChangeRacingStop() throws {
        let clock = TestVoiceClock()
        let backend = TestVoiceFallbackBackend(supportsFallback: true)
        let coordinator = VoiceCaptureCoordinator(backend: backend, clock: clock)
        let failures = TestAtomicCounter()
        coordinator.setCallbacks(onSpeechStateChanged: { _ in }, onBargeIn: {}, onUtterance: { _ in },
                                 onInputFailure: { _, _ in failures.increment() })
        try coordinator.enable(bindingId: "route-stop")
        backend.beforeReturn = { [weak coordinator] in coordinator?.disable(discardStream: true) }
        backend.handles.first?.changeRoute()
        clock.advance(byMs: Int64(VoiceCaptureCoordinator.routeChangeDebounceMs))
        #expect(!coordinator.listeningRequested && backend.handles.count == 2)
        #expect(backend.handles.allSatisfy { $0.stopped })
        #expect(failures.value == 0)
    }

    @Test("A failed or withdrawn startup cannot publish or retain early PCM", arguments: [true, false])
    func startupCancellationAndFailure(backendFails: Bool) async throws {
        let pcm = (0..<640).map { Int16(sin(2 * .pi * 440 * Double($0) / 16_000) * 8_000) }
        let backend = TestVoiceFallbackBackend(supportsFallback: false, startupPCM: pcm)
        let coordinator = VoiceCaptureCoordinator(backend: backend, clock: TestVoiceClock())
        let published = TestAtomicCounter()
        coordinator.setStreamCallbacks(onPCMChunk: { _, _ in published.increment() }, onSilenceGap: nil)
        backend.beforeReturn = { [weak coordinator] in
            if backendFails { throw ComputerAPIError(httpStatus: 500, code: "unavailable", message: "synthetic") }
            coordinator?.disable(discardStream: true)
        }
        #expect(throws: ComputerAPIError.self) { try coordinator.openVoiceStream(bindingId: "old") }
        #expect(!coordinator.isListening && published.value == 0)
        backend.beforeReturn = nil
        let next = try coordinator.openVoiceStream(bindingId: "new")
        coordinator.disable()
        var frames: [Data] = []
        for await frame in next { frames.append(frame) }
        #expect(frames == [VoiceStreamWireCodec.encodePCMChunk(sampleOffset: 0, pcm16: pcm)])
        #expect(published.value == 1)
    }

    @Test("Muted warm sessions need a live claim on both routes; close revokes even an acknowledged press", arguments: [false, true])
    func mutedWarmClaimCannotRevive(hostRouted: Bool) throws {
        let router = HostVoiceToggleRouter()
        router.setHostRouting(hostRouted)
        func resume() throws -> VoiceCaptureID {
            guard case let .requested(id) = router.beginEnable(bindingId: "synthetic", resuming: true, nowMs: 0) else {
                throw RequestValidationError.invalidParams("Expected a routed warm press")
            }
            return id
        }
        let lost = try resume()
        #expect(router.expireUnclaimed(lost, nowMs: HostVoiceToggleRouter.claimTimeoutMs))
        #expect(!router.isPending(lost))
        let press = try resume()
        let ack = DirectAckParams(requestId: try #require(press.requestId), accepted: true, voiceCapture: press)
        #expect(router.acknowledge(ack, nowMs: 1).voiceClaim == press)
        #expect(!router.expireUnclaimed(press, nowMs: HostVoiceToggleRouter.claimTimeoutMs))
        #expect(router.abandonPending() == press)
        #expect(throws: ComputerAPIError.self) { try router.start(bindingId: "synthetic", capture: press) {} }
        #expect(!router.owns(press, bindingId: "synthetic", allowEnded: true))
    }

    @Test("After dismissal a standalone mode-change cannot restart the exact retired capture")
    func standaloneDismissal() throws {
        let router = HostVoiceToggleRouter()
        let previous = VoiceCaptureID(bindingId: "hud", requestId: nil, generation: "old", standalone: true)
        try router.start(bindingId: "hud", capture: previous) {}
        #expect(router.abandonPending() == previous)
        #expect(throws: ComputerAPIError.self) { try router.start(bindingId: "hud", capture: previous) {} }
        let next = VoiceCaptureID(bindingId: "hud", requestId: nil, generation: "new", standalone: true)
        try router.start(bindingId: "hud", capture: next) {}
        router.retireFailedInput(bindingId: "hud")
        #expect(!router.owns(next, bindingId: "hud"))
        #expect(router.owns(next, bindingId: "hud", allowEnded: true))
        #expect(throws: ComputerAPIError.self) { try router.start(bindingId: "hud", capture: next) {} }
    }

    @Test("A stale HUD close cannot revoke the next input lease")
    func scopedClose() throws {
        let manager = LeaseManager()
        let lease = try manager.acquire(sessionId: "synthetic", turnId: nil, workerId: nil, mode: .input,
                                        target: Target(appId: "example.synthetic"), ttlSeconds: 30)
        #expect(manager.interruptByUser(matchingLeaseId: "old") == nil)
        #expect(manager.currentLease()?.leaseId == lease.leaseId)
        #expect(manager.interruptByUser(matchingLeaseId: lease.leaseId)?.interrupted == true)
        #expect(manager.currentLease() == nil)
    }

    @Test("VoiceCaptureCoordinator meters live PCM RMS and resets cleanly on disable")
    func voiceCoordinatorMetersLiveRMS() throws {
        let clock = TestVoiceClock()
        let backend = TestVoiceFallbackBackend(supportsFallback: true)
        let coordinator = VoiceCaptureCoordinator(backend: backend, clock: clock)

        #expect(coordinator.latestInputRMS == 0.0)
        try coordinator.enable(bindingId: "b-rms", streamMode: true)
        #expect(coordinator.latestInputRMS == 0.0)

        // Feed a 20 ms 440 Hz sine wave at 0.20 peak amplitude (~0.1414 RMS).
        let samples: [Int16] = (0..<320).map { i in
            Int16(sin(2.0 * .pi * 440.0 * Double(i) / 16_000.0) * 0.20 * 32767.0)
        }
        backend.pushPCM(samples)
        let measured = coordinator.latestInputRMS
        #expect(measured > 0.12 && measured < 0.16, "Expected ~0.1414 RMS, got \(measured)")

        // Digital silence buffer drops RMS back to 0.0.
        backend.pushPCM([Int16](repeating: 0, count: 320))
        #expect(coordinator.latestInputRMS == 0.0)

        // Disable resets RMS cleanly even after loud speech.
        backend.pushPCM(samples)
        #expect(coordinator.latestInputRMS > 0.1)
        coordinator.disable()
        #expect(coordinator.latestInputRMS == 0.0)
    }

    @Test("VoiceCaptureCoordinator falls back to standard audio input after 1.2s of VoiceProcessingIO digital silence while preserving stream subscriber")
    func voiceCoordinatorSilentVPFallbackPreservesStream() async throws {
        let clock = TestVoiceClock()
        let backend = TestVoiceFallbackBackend(supportsFallback: true)
        let coordinator = VoiceCaptureCoordinator(backend: backend, clock: clock)

        let stream = try coordinator.openVoiceStream(bindingId: "b-vp-fallback", streamMode: true)
        let collector = Task { () -> [Data] in
            var received: [Data] = []
            for await frame in stream {
                received.append(frame)
            }
            return received
        }

        // Initial start must request voiceProcessing == true.
        #expect(backend.startVoiceProcessingFlags == [true])
        #expect(backend.handles.count == 1)
        #expect(backend.handles[0].stopped == false)

        // Simulate CoreAudio VoiceProcessingIO delivering digital zeros for 1.1 s (not yet 1.2 s).
        let zeros = [Int16](repeating: 0, count: 320)
        backend.pushPCM(zeros)
        clock.advance(byMs: 1_100)
        #expect(backend.startVoiceProcessingFlags == [true], "Fallback must not fire before 1200 ms")

        // Advance past 1200 ms -> watchdog stops wedged VP engine and starts standard engine (voiceProcessing == false).
        clock.advance(byMs: 150)
        #expect(backend.startVoiceProcessingFlags == [true, false], "Watchdog must restart once with voiceProcessing: false")
        #expect(backend.handles.count == 2)
        #expect(backend.handles[0].stopped == true, "Wedged VoiceProcessingIO handle must be stopped")
        #expect(backend.handles[1].stopped == false)
        #expect(coordinator.isListening == true && coordinator.isStreamMode == true)

        // Push real speech on the fallback standard engine -> existing AsyncStream subscriber still receives PCM frames!
        let speech400ms: [Int16] = (0..<6_400).map { i in
            Int16(sin(2.0 * .pi * 260.0 * Double(i) / 16_000.0) * 0.16 * 32767.0)
        }
        backend.pushPCM(speech400ms)
        #expect(coordinator.latestInputRMS > 0.08)

        coordinator.disable()
        let rawFrames = await collector.value
        let decodedPCM = try rawFrames
            .flatMap { try VoiceStreamWireCodec.decodeFrames(from: $0).frames }
            .filter { $0.type == .pcm16 }
        #expect(decodedPCM.count >= 6, "Preserved stream subscriber must receive speech frames after VP fallback (got \(decodedPCM.count))")
    }

    @Test("VoiceCaptureCoordinator does NOT fall back when VoiceProcessingIO delivers non-zero audio before 1.2s")
    func voiceCoordinatorNoFallbackWhenAudioArrives() throws {
        let clock = TestVoiceClock()
        let backend = TestVoiceFallbackBackend(supportsFallback: true)
        let coordinator = VoiceCaptureCoordinator(backend: backend, clock: clock)

        try coordinator.enable(bindingId: "b-vp-healthy", streamMode: true)
        #expect(backend.startVoiceProcessingFlags == [true])

        // Even subtle non-zero room noise is a healthy input, not a stalled tap.
        let roomNoise: [Int16] = (0..<320).map { i in Int16((i % 2 == 0) ? 18 : -18) }
        backend.pushPCM(roomNoise)

        // Advance well past 1.2 s -> still on the original VoiceProcessingIO engine.
        clock.advance(byMs: 5_000)
        #expect(backend.startVoiceProcessingFlags == [true], "Healthy non-zero audio must not trigger fallback")
        #expect(backend.handles.count == 1 && backend.handles[0].stopped == false)
        coordinator.disable()
    }

    @Test("AudioQueueVoiceHandle configures exact 16 kHz mono packed Int16 LE format with 320-sample / 640-byte buffers")
    func audioQueueFormatAndCallbackTeardownSafety() {
        let format = AudioQueueVoiceHandle.makeInputFormat(sampleRate: 16_000.0)
        #expect(format.mSampleRate == 16_000.0)
        #expect(format.mFormatID == kAudioFormatLinearPCM)
        #expect(format.mFormatFlags == (kLinearPCMFormatFlagIsSignedInteger | kLinearPCMFormatFlagIsPacked))
        #expect(format.mChannelsPerFrame == 1)
        #expect(format.mBitsPerChannel == 16)
        #expect(format.mBytesPerFrame == 2)
        #expect(format.mBytesPerPacket == 2)
        #expect(format.mFramesPerPacket == 1)
        #expect(AudioQueueVoiceHandle.samplesPerBuffer(sampleRate: 16_000.0) == 320)
        #expect(AudioQueueVoiceHandle.bytesPerBuffer(sampleRate: 16_000.0) == 640)
        #expect(AudioQueueVoiceHandle.defaultBufferCount == 6)

        // Callback context forwards PCM and re-enqueues while active, then drops cleanly once marked stopped.
        let forwardedCount = TestAtomicCounter()
        let reenqueueCount = TestAtomicCounter()
        let context = AudioQueueCallbackContext { buf in
            for _ in buf { forwardedCount.increment() }
        }
        let samples: [Int16] = [100, -100, 250, -250]
        samples.withUnsafeBufferPointer { buf in
            context.handleSamples(buf) { reenqueueCount.increment() }
        }
        #expect(forwardedCount.value == 4)
        #expect(reenqueueCount.value == 1)

        // After markStopped(), neither onPCM nor reenqueue executes (prevents UAF / stale flush audio).
        context.markStopped()
        #expect(context.isStopped)
        samples.withUnsafeBufferPointer { buf in
            context.handleSamples(buf) { reenqueueCount.increment() }
        }
        #expect(forwardedCount.value == 4)
        #expect(reenqueueCount.value == 1)

        // Marking stopped mid-callback also prevents re-enqueuing onto the stopping queue.
        let midStopReenqueue = TestAtomicCounter()
        let contextBox = OSAllocatedUnfairLock<AudioQueueCallbackContext?>(initialState: nil)
        let midStopContext = AudioQueueCallbackContext { _ in
            contextBox.withLock { $0 }?.markStopped()
        }
        contextBox.withLock { $0 = midStopContext }
        samples.withUnsafeBufferPointer { buf in
            midStopContext.handleSamples(buf) { midStopReenqueue.increment() }
        }
        #expect(midStopContext.isStopped)
        #expect(midStopReenqueue.value == 0)
    }

    @Test("Fast preroll capture retains opening speech and replays zero-clipped first utterance on stream adoption")
    func fastPrerollPreservesOpeningSpeechWithoutClipping() async throws {
        let clock = TestVoiceClock()
        let backend = TestVoiceFallbackBackend(supportsFallback: true)
        let coordinator = VoiceCaptureCoordinator(backend: backend, clock: clock)
        let queue = DispatchQueue(label: "com.local-operator.computer.test-preroll")
        let capture = VoiceCaptureID(bindingId: "b-preroll", requestId: "req-1", generation: "g-1")

        // 1. Begin preroll immediately on Option+Space (preparing: true).
        let startTask = try coordinator.beginInput(bindingId: "b-preroll", capture: capture, queue: queue)
        try await startTask.value

        // 2. Simulate one brief initial zero buffer followed immediately by 400 ms of real opening speech
        //    BEFORE POST /voice/stream adopts preroll.
        let initialZeroBuffer = [Int16](repeating: 0, count: 320)
        let openingSpeech: [Int16] = (0..<6_400).map { i in
            Int16(sin(2.0 * .pi * 280.0 * Double(i) / 16_000.0) * 0.18 * 32767.0)
        }
        backend.pushPCM(initialZeroBuffer)
        backend.pushPCM(openingSpeech)
        #expect(coordinator.latestInputRMS > 0.10, "Preroll must meter live RMS before stream adoption")

        // 3. Adopt preroll via POST /voice/stream and continue with another 200 ms of speech.
        let stream = try coordinator.openVoiceStream(bindingId: "b-preroll", streamMode: true, capture: capture)
        let collector = Task { () -> [Data] in
            var received: [Data] = []
            for await frame in stream { received.append(frame) }
            return received
        }
        let trailingSpeech: [Int16] = (0..<3_200).map { i in
            Int16(sin(2.0 * .pi * 300.0 * Double(i) / 16_000.0) * 0.18 * 32767.0)
        }
        backend.pushPCM(trailingSpeech)

        // Advance past 1.2s watchdog: real samples arrived during preroll + live, so NO fallback!
        clock.advance(byMs: 1_500)
        #expect(backend.startVoiceProcessingFlags == [true], "Initial brief zero buffer followed by speech must NOT trigger fallback")

        coordinator.disable()
        let rawFrames = await collector.value
        let pcmFrames = try rawFrames
            .flatMap { try VoiceStreamWireCodec.decodeFrames(from: $0).frames }
            .filter { $0.type == .pcm16 }
        let totalSamples = pcmFrames.reduce(0) { $0 + max(0, ($1.payload.count - 8) / 2) }
        // First PCM chunk starts at sampleOffset == 0 (8-byte LE uint64 prefix) and preserves ALL samples:
        // 320 initial zeros + 6,400 opening speech + 3,200 trailing speech = 9,920 samples (620 ms), zero clipped!
        let firstPayload = try #require(pcmFrames.first?.payload)
        let firstOffset = firstPayload.prefix(8).withUnsafeBytes { raw -> UInt64 in
            UInt64(littleEndian: raw.loadUnaligned(as: UInt64.self))
        }
        #expect(firstOffset == 0)
        #expect(totalSamples == initialZeroBuffer.count + openingSpeech.count + trailingSpeech.count)
    }

    @Test("Bluetooth route-change bursts coalesce into one trailing rebuild and cancel cleanly on disable")
    func routeChangeBurstCoalescingAndCancelOnDisable() throws {
        let clock = TestVoiceClock()
        let backend = TestVoiceFallbackBackend(supportsFallback: true)
        let coordinator = VoiceCaptureCoordinator(backend: backend, clock: clock)

        try coordinator.enable(bindingId: "b-bt-burst", streamMode: true)
        let handle1 = try #require(backend.handles.first)

        // Simulate AirPods A2DP -> HFP emitting 4 property notifications over 100 ms.
        handle1.changeRoute()
        clock.advance(byMs: 30)
        handle1.changeRoute()
        clock.advance(byMs: 30)
        handle1.changeRoute()
        clock.advance(byMs: 40)
        handle1.changeRoute()

        // Still inside the 120 ms trailing debounce window after the 4th notification -> zero rebuilds yet.
        clock.advance(byMs: Int64(VoiceCaptureCoordinator.routeChangeDebounceMs - 10))
        #expect(backend.handles.count == 1 && !handle1.stopped)

        // Crossing 120 ms after the final notification triggers ONE clean rebuild on primary HAL.
        clock.advance(byMs: 15)
        #expect(backend.handles.count == 2)
        #expect(backend.startVoiceProcessingFlags == [true, true])
        #expect(handle1.stopped && backend.handles[1].stopped == false)

        // Disabling mid-debounce cancels the scheduled rebuild cleanly (never opens a 3rd handle).
        backend.handles[1].changeRoute()
        clock.advance(byMs: 40)
        coordinator.disable(discardStream: true)
        clock.advance(byMs: 500)
        #expect(backend.handles.count == 2 && !coordinator.hasRunningEngine)
    }

    @Test("Preroll arms watchdog and route recovery before stream adoption and survives mid-swap stream adoption")
    func prerollWatchdogAndRouteRecoveryBeforeStreamAdoption() async throws {
        let queue = DispatchQueue(label: "com.local-operator.computer.test-preroll-recovery")
        let speech400ms: [Int16] = (0..<6_400).map { i in
            Int16(sin(2.0 * .pi * 260.0 * Double(i) / 16_000.0) * 0.18 * 32767.0)
        }
        let speech200ms: [Int16] = (0..<3_200).map { i in
            Int16(sin(2.0 * .pi * 300.0 * Double(i) / 16_000.0) * 0.18 * 32767.0)
        }

        // Scenario A: Stalled tap during preroll recovers via watchdog BEFORE /voice/stream arrives.
        do {
            let clock = TestVoiceClock()
            let backend = TestVoiceFallbackBackend(supportsFallback: true)
            let coordinator = VoiceCaptureCoordinator(backend: backend, clock: clock)
            let capture = VoiceCaptureID(bindingId: "b-stall", requestId: "req-stall", generation: "g-1")

            let startTask = try coordinator.beginInput(bindingId: "b-stall", capture: capture, queue: queue)
            try await startTask.value
            #expect(backend.startVoiceProcessingFlags == [true])

            // Zero callbacks arrive for 1200 ms while still in preroll -> watchdog fires and switches to tier 2.
            clock.advance(byMs: Int64(VoiceCaptureCoordinator.voiceProcessingSilenceFallbackMs))
            #expect(backend.startVoiceProcessingFlags == [true, false])
            #expect(backend.handles[0].stopped && !backend.handles[1].stopped)

            // Recovered engine delivers speech while still in preroll -> meters RMS cleanly without publishing.
            backend.pushPCM(speech400ms)
            #expect(coordinator.latestInputRMS > 0.08)

            // Now /voice/stream arrives and adopts the recovered preroll cleanly.
            let stream = try coordinator.openVoiceStream(bindingId: "b-stall", streamMode: true, capture: capture)
            let collector = Task { () -> [Data] in
                var out: [Data] = []
                for await frame in stream { out.append(frame) }
                return out
            }
            coordinator.disable()
            let rawFrames = await collector.value
            let pcmFrames = try rawFrames
                .flatMap { try VoiceStreamWireCodec.decodeFrames(from: $0).frames }
                .filter { $0.type == .pcm16 }
            let totalSamples = pcmFrames.reduce(0) { $0 + max(0, ($1.payload.count - 8) / 2) }
            #expect(totalSamples == speech400ms.count)
        }

        // Scenario B: Healthy preroll audio sets tapState = .signal and does NOT falsely fall back,
        // and a Bluetooth route-change burst during preroll coalesces into ONE rebuild preserving speech.
        do {
            let clock = TestVoiceClock()
            let backend = TestVoiceFallbackBackend(supportsFallback: true)
            let coordinator = VoiceCaptureCoordinator(backend: backend, clock: clock)
            let capture = VoiceCaptureID(bindingId: "b-route-preroll", requestId: "req-route", generation: "g-2")

            let startTask = try coordinator.beginInput(bindingId: "b-route-preroll", capture: capture, queue: queue)
            try await startTask.value

            backend.pushPCM(speech200ms)
            // Advance 1200 ms -> tapState was .signal during preroll, so NO fallback!
            clock.advance(byMs: Int64(VoiceCaptureCoordinator.voiceProcessingSilenceFallbackMs))
            #expect(backend.startVoiceProcessingFlags == [true])

            // Emit a 3-notification Bluetooth HFP burst during preroll.
            let handle1 = try #require(backend.handles.first)
            handle1.changeRoute()
            clock.advance(byMs: 30)
            handle1.changeRoute()
            clock.advance(byMs: 30)
            handle1.changeRoute()
            clock.advance(byMs: Int64(VoiceCaptureCoordinator.routeChangeDebounceMs))
            #expect(backend.startVoiceProcessingFlags == [true, true])
            #expect(handle1.stopped && !backend.handles[1].stopped)

            // Replacement delivers more opening speech before adoption; BOTH pre- and post-route speech survive.
            backend.pushPCM(speech400ms)
            let stream = try coordinator.openVoiceStream(bindingId: "b-route-preroll", streamMode: true, capture: capture)
            let collector = Task { () -> [Data] in
                var out: [Data] = []
                for await frame in stream { out.append(frame) }
                return out
            }
            coordinator.disable()
            let rawFrames = await collector.value
            let pcmFrames = try rawFrames
                .flatMap { try VoiceStreamWireCodec.decodeFrames(from: $0).frames }
                .filter { $0.type == .pcm16 }
            let totalSamples = pcmFrames.reduce(0) { $0 + max(0, ($1.payload.count - 8) / 2) }
            #expect(totalSamples == speech200ms.count + speech400ms.count)
        }

        // Scenario C: /voice/stream adopts preroll WHILE recoverInput is mid-swap (engineHandle == nil).
        do {
            let clock = TestVoiceClock()
            let backend = TestVoiceFallbackBackend(supportsFallback: true, startupPCM: speech200ms)
            let coordinator = VoiceCaptureCoordinator(backend: backend, clock: clock)
            let capture = VoiceCaptureID(bindingId: "b-midswap", requestId: "req-midswap", generation: "g-3")

            let startTask = try coordinator.beginInput(bindingId: "b-midswap", capture: capture, queue: queue)
            try await startTask.value

            let adoptedStreamBox = OSAllocatedUnfairLock<AsyncStream<Data>?>(initialState: nil)
            backend.beforeReturn = { [weak coordinator] in
                guard let coordinator else { return }
                let stream = try coordinator.openVoiceStream(bindingId: "b-midswap", streamMode: true, capture: capture)
                adoptedStreamBox.withLock { $0 = stream }
            }
            backend.handles.first?.changeRoute()
            clock.advance(byMs: Int64(VoiceCaptureCoordinator.routeChangeDebounceMs))

            let stream = try #require(adoptedStreamBox.withLock { $0 })
            let collector = Task { () -> [Data] in
                var out: [Data] = []
                for await frame in stream { out.append(frame) }
                return out
            }
            #expect(coordinator.isStreamMode && backend.handles.count == 2)
            backend.pushPCM(speech200ms)
            coordinator.disable()
            let rawFrames = await collector.value
            let pcmFrames = try rawFrames
                .flatMap { try VoiceStreamWireCodec.decodeFrames(from: $0).frames }
                .filter { $0.type == .pcm16 }
            let totalSamples = pcmFrames.reduce(0) { $0 + max(0, ($1.payload.count - 8) / 2) }
            // Retained pre-route startupPCM (200ms) + replacement startupPCM (200ms) + live (200ms).
            #expect(totalSamples == speech200ms.count * 3)
        }
    }

    @Test("CoreAudioHALCallbackContext converts mono/stereo/4ch interleaved & non-interleaved formats and handles teardown safely")
    func coreAudioHALConverterFormatsAndZeroCrashSafety() throws {
        func computeRMS(_ samples: [Int16]) -> Double {
            guard !samples.isEmpty else { return 0.0 }
            let sumSq = samples.reduce(0.0) { acc, s in
                let d = Double(s) / 32_768.0
                return acc + d * d
            }
            return sqrt(sumSq / Double(samples.count))
        }

        func makeFloatASBD(sampleRate: Double, channels: UInt32, nonInterleaved: Bool) -> AudioStreamBasicDescription {
            let flags: AudioFormatFlags = kAudioFormatFlagIsFloat | kAudioFormatFlagIsPacked
                | (nonInterleaved ? kAudioFormatFlagIsNonInterleaved : 0)
            let bytesPerFrame = nonInterleaved ? UInt32(MemoryLayout<Float>.size) : channels * UInt32(MemoryLayout<Float>.size)
            return AudioStreamBasicDescription(
                mSampleRate: sampleRate,
                mFormatID: kAudioFormatLinearPCM,
                mFormatFlags: flags,
                mBytesPerPacket: bytesPerFrame,
                mFramesPerPacket: 1,
                mBytesPerFrame: bytesPerFrame,
                mChannelsPerFrame: channels,
                mBitsPerChannel: 32,
                mReserved: 0
            )
        }

        func makeInt16ASBD(sampleRate: Double, channels: UInt32, nonInterleaved: Bool) -> AudioStreamBasicDescription {
            let flags: AudioFormatFlags = kLinearPCMFormatFlagIsSignedInteger | kLinearPCMFormatFlagIsPacked
                | (nonInterleaved ? kAudioFormatFlagIsNonInterleaved : 0)
            let bytesPerFrame = nonInterleaved ? UInt32(MemoryLayout<Int16>.size) : channels * UInt32(MemoryLayout<Int16>.size)
            return AudioStreamBasicDescription(
                mSampleRate: sampleRate,
                mFormatID: kAudioFormatLinearPCM,
                mFormatFlags: flags,
                mBytesPerPacket: bytesPerFrame,
                mFramesPerPacket: 1,
                mBytesPerFrame: bytesPerFrame,
                mChannelsPerFrame: channels,
                mBitsPerChannel: 16,
                mReserved: 0
            )
        }

        // 1. Mono Float32 across real macOS / Bluetooth rates: 48 kHz, 44.1 kHz, 24 kHz (AirPods HFP), 16 kHz, 8 kHz (BT SCO).
        for rate: Double in [48_000.0, 44_100.0, 24_000.0, 16_000.0, 8_000.0] {
            let collected = OSAllocatedUnfairLock<[Int16]>(initialState: [])
            let ctx = try CoreAudioHALCallbackContext(
                hardwareFormat: makeFloatASBD(sampleRate: rate, channels: 1, nonInterleaved: false),
                totalInputChannels: 1,
                targetSampleRate: 16_000.0
            ) { buf in
                let slice = Array(buf)
                collected.withLock { $0.append(contentsOf: slice) }
            }
            defer { ctx.dispose() }

            // Feed 4 consecutive 512-frame callbacks (~phase-continuous 300 Hz sine at 0.25 amplitude -> ~0.1768 RMS).
            let chunkFrames = 512
            let chunks = 4
            for chunk in 0..<chunks {
                var samples = (0..<chunkFrames).map { i -> Float in
                    let idx = chunk * chunkFrames + i
                    return Float(sin(2.0 * .pi * 300.0 * Double(idx) / rate) * 0.25)
                }
                samples.withUnsafeMutableBytes { raw in
                    var abl = AudioBufferList(
                        mNumberBuffers: 1,
                        mBuffers: AudioBuffer(
                            mNumberChannels: 1,
                            mDataByteSize: UInt32(raw.count),
                            mData: raw.baseAddress
                        )
                    )
                    ctx.processInputBufferList(&abl)
                }
            }

            let out = collected.withLock { $0 }
            let expected = Double(chunkFrames * chunks) * (16_000.0 / rate)
            #expect(abs(Double(out.count) - expected) < 64.0, "Rate \(rate): expected ~\(expected) samples, got \(out.count)")
            let rms = computeRMS(out)
            #expect(rms > 0.14 && rms < 0.21, "Rate \(rate): expected ~0.177 RMS, got \(rms)")
        }

        // 2. Stereo Interleaved Float32 @ 48 kHz (USB stereo mic).
        do {
            let collected = OSAllocatedUnfairLock<[Int16]>(initialState: [])
            let ctx = try CoreAudioHALCallbackContext(
                hardwareFormat: makeFloatASBD(sampleRate: 48_000.0, channels: 2, nonInterleaved: false),
                totalInputChannels: 2,
                targetSampleRate: 16_000.0
            ) { buf in
                let slice = Array(buf)
                collected.withLock { $0.append(contentsOf: slice) }
            }
            defer { ctx.dispose() }

            let frames = 1_536
            var interleaved = [Float](repeating: 0, count: frames * 2)
            for i in 0..<frames {
                let s = Float(sin(2.0 * .pi * 320.0 * Double(i) / 48_000.0) * 0.30)
                interleaved[i * 2] = s
                interleaved[i * 2 + 1] = s
            }
            interleaved.withUnsafeMutableBytes { raw in
                var abl = AudioBufferList(
                    mNumberBuffers: 1,
                    mBuffers: AudioBuffer(mNumberChannels: 2, mDataByteSize: UInt32(raw.count), mData: raw.baseAddress)
                )
                ctx.processInputBufferList(&abl)
            }
            let out = collected.withLock { $0 }
            #expect(abs(out.count - 512) < 32)
            let rms = computeRMS(out)
            #expect(rms > 0.18 && rms < 0.25, "Stereo interleaved downmix RMS expected ~0.212, got \(rms)")
        }

        // 3. 4-channel Non-Interleaved Float32 @ 48 kHz (multi-channel interface / aggregate device).
        do {
            let collected = OSAllocatedUnfairLock<[Int16]>(initialState: [])
            let ctx = try CoreAudioHALCallbackContext(
                hardwareFormat: makeFloatASBD(sampleRate: 48_000.0, channels: 4, nonInterleaved: true),
                totalInputChannels: 4,
                targetSampleRate: 16_000.0
            ) { buf in
                let slice = Array(buf)
                collected.withLock { $0.append(contentsOf: slice) }
            }
            defer { ctx.dispose() }

            let frames = 1_536
            var ch0 = (0..<frames).map { Float(sin(2.0 * .pi * 280.0 * Double($0) / 48_000.0) * 0.40) }
            var ch1 = ch0
            var ch2 = ch0
            var ch3 = ch0
            let ablPtr = AudioBufferList.allocate(maximumBuffers: 4)
            defer { free(ablPtr.unsafeMutablePointer) }
            ch0.withUnsafeMutableBytes { r0 in
                ch1.withUnsafeMutableBytes { r1 in
                    ch2.withUnsafeMutableBytes { r2 in
                        ch3.withUnsafeMutableBytes { r3 in
                            ablPtr[0] = AudioBuffer(mNumberChannels: 1, mDataByteSize: UInt32(r0.count), mData: r0.baseAddress)
                            ablPtr[1] = AudioBuffer(mNumberChannels: 1, mDataByteSize: UInt32(r1.count), mData: r1.baseAddress)
                            ablPtr[2] = AudioBuffer(mNumberChannels: 1, mDataByteSize: UInt32(r2.count), mData: r2.baseAddress)
                            ablPtr[3] = AudioBuffer(mNumberChannels: 1, mDataByteSize: UInt32(r3.count), mData: r3.baseAddress)
                            ctx.processInputBufferList(ablPtr.unsafePointer)
                        }
                    }
                }
            }
            let out = collected.withLock { $0 }
            #expect(abs(out.count - 512) < 32)
            let rms = computeRMS(out)
            #expect(rms > 0.24 && rms < 0.33, "4-ch non-interleaved downmix RMS expected ~0.283, got \(rms)")
        }

        // 4. Mono Int16 @ 24 kHz + Stereo Interleaved Int16 @ 48 kHz + oversized frame burst (8,192 frames > 4,096 scratch).
        do {
            let collected = OSAllocatedUnfairLock<[Int16]>(initialState: [])
            let ctx = try CoreAudioHALCallbackContext(
                hardwareFormat: makeInt16ASBD(sampleRate: 24_000.0, channels: 1, nonInterleaved: false),
                totalInputChannels: 1,
                targetSampleRate: 16_000.0,
                initialInputFrameCapacity: 512
            ) { buf in
                let slice = Array(buf)
                collected.withLock { $0.append(contentsOf: slice) }
            }
            defer { ctx.dispose() }

            let frames = 8_192
            var samples = (0..<frames).map { Int16(sin(2.0 * .pi * 300.0 * Double($0) / 24_000.0) * 0.25 * 32_767.0) }
            samples.withUnsafeMutableBytes { raw in
                var abl = AudioBufferList(
                    mNumberBuffers: 1,
                    mBuffers: AudioBuffer(mNumberChannels: 1, mDataByteSize: UInt32(raw.count), mData: raw.baseAddress)
                )
                ctx.processInputBufferList(&abl)
            }
            let out = collected.withLock { $0 }
            let expected = Double(frames) * (16_000.0 / 24_000.0)
            #expect(abs(Double(out.count) - expected) < 64.0)
            #expect(computeRMS(out) > 0.14)
        }

        do {
            let collected = OSAllocatedUnfairLock<[Int16]>(initialState: [])
            let ctx = try CoreAudioHALCallbackContext(
                hardwareFormat: makeInt16ASBD(sampleRate: 48_000.0, channels: 2, nonInterleaved: false),
                totalInputChannels: 2,
                targetSampleRate: 16_000.0
            ) { buf in
                let slice = Array(buf)
                collected.withLock { $0.append(contentsOf: slice) }
            }
            defer { ctx.dispose() }

            let frames = 1_536
            var interleaved = [Int16](repeating: 0, count: frames * 2)
            for i in 0..<frames {
                let s = Int16(sin(2.0 * .pi * 250.0 * Double(i) / 48_000.0) * 0.25 * 32_767.0)
                interleaved[i * 2] = s
                interleaved[i * 2 + 1] = s
            }
            interleaved.withUnsafeMutableBytes { raw in
                var abl = AudioBufferList(
                    mNumberBuffers: 1,
                    mBuffers: AudioBuffer(mNumberChannels: 2, mDataByteSize: UInt32(raw.count), mData: raw.baseAddress)
                )
                ctx.processInputBufferList(&abl)
            }
            let out = collected.withLock { $0 }
            #expect(abs(out.count - 512) < 32)
            #expect(computeRMS(out) > 0.14)
        }

        // 5. Malformed/empty AudioBufferLists and markStopped/dispose teardown safety.
        do {
            let count = TestAtomicCounter()
            let ctx = try CoreAudioHALCallbackContext(
                hardwareFormat: makeFloatASBD(sampleRate: 48_000.0, channels: 1, nonInterleaved: false),
                totalInputChannels: 1,
                targetSampleRate: 16_000.0
            ) { _ in
                count.increment()
            }

            // mNumberBuffers == 0
            var zeroBuffers = AudioBufferList(
                mNumberBuffers: 0,
                mBuffers: AudioBuffer(mNumberChannels: 0, mDataByteSize: 0, mData: nil)
            )
            ctx.processInputBufferList(&zeroBuffers)

            // mData == nil and mDataByteSize == 0
            var nilData = AudioBufferList(
                mNumberBuffers: 1,
                mBuffers: AudioBuffer(mNumberChannels: 1, mDataByteSize: 0, mData: nil)
            )
            ctx.processInputBufferList(&nilData)
            #expect(count.value == 0)

            // markStopped() immediately fences subsequent buffers; double dispose() is idempotent.
            ctx.markStopped()
            #expect(ctx.isStopped)
            var samples = [Float](repeating: 0.25, count: 512)
            samples.withUnsafeMutableBytes { raw in
                var abl = AudioBufferList(
                    mNumberBuffers: 1,
                    mBuffers: AudioBuffer(mNumberChannels: 1, mDataByteSize: UInt32(raw.count), mData: raw.baseAddress)
                )
                ctx.processInputBufferList(&abl)
            }
            #expect(count.value == 0)
            ctx.dispose()
            ctx.dispose()
        }
    }

    @Test("CoreAudioDeviceQueries.DeviceAudioState filters property chatter and catches Bluetooth HFP & hot-swap transitions")
    func coreAudioDeviceStateRebuildPredicate() {
        let captured = CoreAudioDeviceQueries.DeviceAudioState(
            defaultDeviceID: 91,
            isAlive: true,
            nominalSampleRate: 24_000.0,
            inputChannelCount: 1
        )
        // Identical state or negligible float jitter must NOT trigger spurious rebuilds.
        #expect(!captured.requiresRebuild(comparedTo: captured))
        let jitter = CoreAudioDeviceQueries.DeviceAudioState(
            defaultDeviceID: 91,
            isAlive: true,
            nominalSampleRate: 24_000.2,
            inputChannelCount: 1
        )
        #expect(!jitter.requiresRebuild(comparedTo: captured))

        // Sample-rate shift (e.g. AirPods A2DP 48 kHz -> HFP 24 kHz / 16 kHz) MUST rebuild.
        let rateChanged = CoreAudioDeviceQueries.DeviceAudioState(
            defaultDeviceID: 91,
            isAlive: true,
            nominalSampleRate: 48_000.0,
            inputChannelCount: 1
        )
        #expect(rateChanged.requiresRebuild(comparedTo: captured))

        // Input channel layout shift (e.g. stereo -> mono or 0 channels) MUST rebuild.
        let channelsChanged = CoreAudioDeviceQueries.DeviceAudioState(
            defaultDeviceID: 91,
            isAlive: true,
            nominalSampleRate: 24_000.0,
            inputChannelCount: 2
        )
        #expect(channelsChanged.requiresRebuild(comparedTo: captured))

        // Default input hot-swap MUST rebuild.
        let defaultSwapped = CoreAudioDeviceQueries.DeviceAudioState(
            defaultDeviceID: 77,
            isAlive: true,
            nominalSampleRate: 24_000.0,
            inputChannelCount: 1
        )
        #expect(defaultSwapped.requiresRebuild(comparedTo: captured))

        // Device death (BT disconnect / USB unplug) MUST rebuild.
        let died = CoreAudioDeviceQueries.DeviceAudioState(
            defaultDeviceID: 91,
            isAlive: false,
            nominalSampleRate: 24_000.0,
            inputChannelCount: 1
        )
        #expect(died.requiresRebuild(comparedTo: captured))
    }

    @Test("Post-registration drift check catches changes landed during AudioDeviceStart and falls back when nominal sample rate is omitted")
    func coreAudioPostRegistrationDriftCheckAndSampleRateFallback() {
        // 1. Sample-rate fallback prevents infinite rebuild loops on drivers omitting global nominal rate.
        let fallbackCalled = TestAtomicCounter()
        let directRate = CoreAudioDeviceQueries.resolveDeviceSampleRate(nominalRate: 24_000.0) {
            fallbackCalled.increment()
            return 48_000.0
        }
        #expect(directRate == 24_000.0 && fallbackCalled.value == 0)

        let fallbackRate = CoreAudioDeviceQueries.resolveDeviceSampleRate(nominalRate: 0.0) {
            fallbackCalled.increment()
            return 48_000.0
        }
        #expect(fallbackRate == 48_000.0 && fallbackCalled.value == 1)

        let missingRate = CoreAudioDeviceQueries.resolveDeviceSampleRate(nominalRate: 0.0) { nil }
        #expect(missingRate == 0.0)

        // 2. One-shot post-registration drift check catches AirPods A2DP -> HFP transition that happened
        //    during AudioDeviceStart (before edge-triggered listeners were attached).
        let captured = CoreAudioDeviceQueries.DeviceAudioState(
            defaultDeviceID: 91,
            isAlive: true,
            nominalSampleRate: 48_000.0,
            inputChannelCount: 1
        )
        let drifted = CoreAudioDeviceQueries.DeviceAudioState(
            defaultDeviceID: 91,
            isAlive: true,
            nominalSampleRate: 24_000.0,
            inputChannelCount: 1
        )
        let queue = DispatchQueue(label: "com.local-operator.computer.test-drift-check")

        // Drifted + active -> notifies exactly once.
        let driftNotifies = TestAtomicCounter()
        schedulePostRegistrationDriftCheck(
            capturedState: captured,
            queue: queue,
            queryState: { drifted },
            isStopped: { false },
            notify: { driftNotifies.increment() }
        )
        queue.sync {}
        #expect(driftNotifies.value == 1)

        // Unchanged + active -> zero notifications.
        let stableNotifies = TestAtomicCounter()
        schedulePostRegistrationDriftCheck(
            capturedState: captured,
            queue: queue,
            queryState: { captured },
            isStopped: { false },
            notify: { stableNotifies.increment() }
        )
        queue.sync {}
        #expect(stableNotifies.value == 0)

        // Drifted + already stopped -> suppressed cleanly.
        let stoppedNotifies = TestAtomicCounter()
        schedulePostRegistrationDriftCheck(
            capturedState: captured,
            queue: queue,
            queryState: { drifted },
            isStopped: { true },
            notify: { stoppedNotifies.increment() }
        )
        queue.sync {}
        #expect(stoppedNotifies.value == 0)
    }

    @Test("Route change firing after preroll adoption before drainStartupPCM completes preserves buffered opening speech")
    func routeChangeAfterPrerollAdoptionBeforeDrainCompletesPreservesOpeningSpeech() async throws {
        let clock = TestVoiceClock()
        let backend = TestVoiceFallbackBackend(supportsFallback: true)
        let coordinator = VoiceCaptureCoordinator(backend: backend, clock: clock)
        let capture = VoiceCaptureID(bindingId: "b-drain-race", requestId: "req-drain", generation: "g-drain")

        let chunk1: [Int16] = (0..<640).map { Int16(sin(2.0 * .pi * 240.0 * Double($0) / 16_000.0) * 0.20 * 32_767.0) }
        let chunk2: [Int16] = (0..<640).map { Int16(sin(2.0 * .pi * 320.0 * Double($0) / 16_000.0) * 0.20 * 32_767.0) }
        let chunk3: [Int16] = (0..<640).map { Int16(sin(2.0 * .pi * 400.0 * Double($0) / 16_000.0) * 0.20 * 32_767.0) }

        try coordinator.prepareInput(for: capture)
        let handle1 = try #require(backend.handles.first)
        backend.pushPCM(chunk1)

        // During enable()'s drainStartupPCM() replay of chunk1 (`preroll` is already nil while
        // `startupPCM` is still non-nil []), push chunk2 onto handle1 and fire a debounced route change
        // BEFORE drainStartupPCM() loops for its second iteration.
        let triggered = TestAtomicCounter()
        coordinator.setStreamCallbacks(onPCMChunk: { _, _ in
            guard triggered.value == 0 else { return }
            triggered.increment()
            chunk2.withUnsafeBufferPointer { handle1.onPCM($0) }
            handle1.changeRoute()
            clock.advance(byMs: Int64(VoiceCaptureCoordinator.routeChangeDebounceMs))
        }, onSilenceGap: nil)

        let stream = try coordinator.openVoiceStream(bindingId: "b-drain-race", streamMode: true, capture: capture)
        #expect(triggered.value == 1)
        #expect(backend.handles.count == 2 && handle1.stopped && !backend.handles[1].stopped)

        backend.pushPCM(chunk3)
        coordinator.disable()

        var frames: [Data] = []
        for await frame in stream { frames.append(frame) }
        #expect(frames == [
            VoiceStreamWireCodec.encodePCMChunk(sampleOffset: 0, pcm16: chunk1),
            VoiceStreamWireCodec.encodePCMChunk(sampleOffset: 640, pcm16: chunk2),
            VoiceStreamWireCodec.encodePCMChunk(sampleOffset: 1_280, pcm16: chunk3),
        ])
    }

    @Test("CoreAudioHALCallbackContext.selectInputMode routes unpacked 16-bit and Float32 PCM to genericPCM")
    func coreAudioHALSelectInputModeUnpackedPCM() {
        // Unpacked 16-bit signed integer in 32-bit container (kAudioFormatFlagIsPacked == 0), mono & stereo.
        let unpackedMonoInt16 = AudioStreamBasicDescription(
            mSampleRate: 48_000.0,
            mFormatID: kAudioFormatLinearPCM,
            mFormatFlags: kLinearPCMFormatFlagIsSignedInteger,
            mBytesPerPacket: 4,
            mFramesPerPacket: 1,
            mBytesPerFrame: 4,
            mChannelsPerFrame: 1,
            mBitsPerChannel: 16,
            mReserved: 0
        )
        let (monoUnpackedMode, _) = CoreAudioHALCallbackContext.selectInputMode(
            hardwareFormat: unpackedMonoInt16,
            totalInputChannels: 1
        )
        #expect(monoUnpackedMode == .genericPCM(bytesPerFrame: 4))

        let unpackedStereoInt16 = AudioStreamBasicDescription(
            mSampleRate: 48_000.0,
            mFormatID: kAudioFormatLinearPCM,
            mFormatFlags: kLinearPCMFormatFlagIsSignedInteger,
            mBytesPerPacket: 8,
            mFramesPerPacket: 1,
            mBytesPerFrame: 8,
            mChannelsPerFrame: 2,
            mBitsPerChannel: 16,
            mReserved: 0
        )
        let (stereoUnpackedMode, _) = CoreAudioHALCallbackContext.selectInputMode(
            hardwareFormat: unpackedStereoInt16,
            totalInputChannels: 2
        )
        #expect(stereoUnpackedMode == .genericPCM(bytesPerFrame: 8))

        // Unpacked 32-bit float (kAudioFormatFlagIsPacked == 0) also routes safely to genericPCM.
        let unpackedFloat32 = AudioStreamBasicDescription(
            mSampleRate: 48_000.0,
            mFormatID: kAudioFormatLinearPCM,
            mFormatFlags: kAudioFormatFlagIsFloat,
            mBytesPerPacket: 8,
            mFramesPerPacket: 1,
            mBytesPerFrame: 8,
            mChannelsPerFrame: 1,
            mBitsPerChannel: 32,
            mReserved: 0
        )
        let (unpackedFloatMode, _) = CoreAudioHALCallbackContext.selectInputMode(
            hardwareFormat: unpackedFloat32,
            totalInputChannels: 1
        )
        #expect(unpackedFloatMode == .genericPCM(bytesPerFrame: 8))

        // Packed mono Int16 and packed stereo Int16 still select their fast paths.
        let packedMonoInt16 = CoreAudioDeviceQueries.makeTargetPCM16Format(sampleRate: 24_000.0)
        #expect(CoreAudioHALCallbackContext.selectInputMode(hardwareFormat: packedMonoInt16, totalInputChannels: 1).mode == .directMonoInt16)
        let packedStereoInt16 = AudioStreamBasicDescription(
            mSampleRate: 48_000.0,
            mFormatID: kAudioFormatLinearPCM,
            mFormatFlags: kLinearPCMFormatFlagIsSignedInteger | kLinearPCMFormatFlagIsPacked,
            mBytesPerPacket: 4,
            mFramesPerPacket: 1,
            mBytesPerFrame: 4,
            mChannelsPerFrame: 2,
            mBitsPerChannel: 16,
            mReserved: 0
        )
        #expect(CoreAudioHALCallbackContext.selectInputMode(hardwareFormat: packedStereoInt16, totalInputChannels: 2).mode == .downmixInt16)
    }

    @Test("AVFoundationVoiceBackend 3-tier chain advances directly to AVAudioEngine when primary already fell back to AudioQueue")
    func threeTierFallbackAdvancesToAVAudioEngineWhenPrimaryFellBackToAudioQueue() throws {
        let log = OSAllocatedUnfairLock<[String]>(initialState: [])
        let failHAL = OSAllocatedUnfairLock<Error?>(initialState: nil)
        let failAQ = OSAllocatedUnfairLock<Error?>(initialState: nil)

        let backend = AVFoundationVoiceBackend(
            targetSampleRate: 16_000.0,
            tapBufferSize: 512,
            halStarter: { onPCM in
                log.withLock { $0.append("hal") }
                if let err = failHAL.withLock({ $0 }) { throw err }
                return TestVoiceEngineHandle(onPCM: onPCM)
            },
            audioQueueStarter: { onPCM in
                log.withLock { $0.append("aq") }
                if let err = failAQ.withLock({ $0 }) { throw err }
                return TestVoiceEngineHandle(onPCM: onPCM)
            },
            avAudioEngineStarter: { onPCM in
                log.withLock { $0.append("av") }
                return TestVoiceEngineHandle(onPCM: onPCM)
            }
        )

        // 1. Primary succeeds on HAL -> watchdog recovery (`voiceProcessing: false`) tries AudioQueue (Tier 2).
        _ = try backend.startAudioEngine(voiceProcessing: true) { _ in }
        _ = try backend.startAudioEngine(voiceProcessing: false) { _ in }
        #expect(log.withLock { $0 } == ["hal", "aq"])

        // 2. Primary HAL init fails -> falls back to AudioQueue -> watchdog recovery skips AudioQueue and
        //    advances directly to AVAudioEngine (Tier 3) instead of repeating AudioQueue.
        log.withLock { $0.removeAll() }
        failHAL.withLock { $0 = ComputerAPIError(httpStatus: 500, code: "audio_init_failed", message: "synthetic hal err") }
        _ = try backend.startAudioEngine(voiceProcessing: true) { _ in }
        _ = try backend.startAudioEngine(voiceProcessing: false) { _ in }
        #expect(log.withLock { $0 } == ["hal", "aq", "av"])

        // 3. Once HAL succeeds again on a new primary start, the flag resets so watchdog uses Tier 2 again.
        log.withLock { $0.removeAll() }
        failHAL.withLock { $0 = nil }
        _ = try backend.startAudioEngine(voiceProcessing: true) { _ in }
        _ = try backend.startAudioEngine(voiceProcessing: false) { _ in }
        #expect(log.withLock { $0 } == ["hal", "aq"])

        // 4. microphone_unavailable from Tier 1 or Tier 2 rethrows immediately without falling back.
        log.withLock { $0.removeAll() }
        failHAL.withLock { $0 = ComputerAPIError(httpStatus: 503, code: "microphone_unavailable", message: "no mic") }
        #expect(throws: ComputerAPIError.self) {
            _ = try backend.startAudioEngine(voiceProcessing: true) { _ in }
        }
        #expect(log.withLock { $0 } == ["hal"])

        log.withLock { $0.removeAll() }
        failHAL.withLock { $0 = nil }
        failAQ.withLock { $0 = ComputerAPIError(httpStatus: 503, code: "microphone_unavailable", message: "no mic") }
        #expect(throws: ComputerAPIError.self) {
            _ = try backend.startAudioEngine(voiceProcessing: false) { _ in }
        }
        #expect(log.withLock { $0 } == ["aq"])
    }

    // MARK: - 4. DiscoveryStore Supersession Protection

    @Test("DiscoveryStore yields without clobbering host.json when superseded by a newer live instance")
    func discoveryStoreYieldsOnLiveSupersession() throws {
        let tmpDir = FileManager.default.temporaryDirectory
            .appendingPathComponent("lo-discovery-supersede-\(UUID().uuidString)", isDirectory: true)
        defer { try? FileManager.default.removeItem(at: tmpDir) }

        let aliveSet = TestPidSet([1001, 2002])
        let probe: DiscoveryStore.PidLivenessProbe = { pid in
            aliveSet.contains(pid)
        }

        let oldStore = DiscoveryStore(configDir: tmpDir, isPidAlive: probe)
        let newStore = DiscoveryStore(configDir: tmpDir, isPidAlive: probe)

        let oldRecord = DiscoveryRecord(
            instanceId: "inst-old",
            pid: 1001,
            port: 41001,
            sessionKey: DiscoveryStore.generateHexKey(),
            platform: "darwin",
            arch: "arm64",
            appVersion: "0.79.28",
            bundleId: ComputerProtocol.bundleID,
            startedAt: 1_000,
            heartbeatAt: 1_000,
            capabilities: ComputerProtocol.defaultCapabilities
        )
        let newRecord = DiscoveryRecord(
            instanceId: "inst-new",
            pid: 2002,
            port: 42002,
            sessionKey: DiscoveryStore.generateHexKey(),
            platform: "darwin",
            arch: "arm64",
            appVersion: "0.79.29",
            bundleId: ComputerProtocol.bundleID,
            startedAt: 1_010,
            heartbeatAt: 1_010,
            capabilities: ComputerProtocol.defaultCapabilities
        )

        let oldCounter = TestAtomicCounter()
        try oldStore.publish(record: oldRecord) {
            oldCounter.increment()
        }
        try newStore.publish(record: newRecord)

        // Old instance's heartbeat fires -> detects live newer PID 2002, refuses to overwrite host.json,
        // stops its heartbeat state, and fires onSuperseded exactly once.
        try oldStore.refreshHeartbeat(now: 1_025)
        try oldStore.refreshHeartbeat(now: 1_040)

        let onDisk = try newStore.readHostRecord()
        #expect(onDisk.instanceId == "inst-new", "Old heartbeat must never overwrite newer live host.json")
        #expect(onDisk.pid == 2002 && onDisk.port == 42002)
        #expect(oldCounter.value == 1, "onSuperseded must fire exactly once")

        // Dead PID on disk is NOT treated as supersession (normal recovery still works).
        aliveSet.remove(3003)
        let deadRecord = DiscoveryRecord(
            instanceId: "inst-dead",
            pid: 3003,
            port: 43003,
            sessionKey: DiscoveryStore.generateHexKey(),
            platform: "darwin",
            arch: "arm64",
            appVersion: "0.79.28",
            bundleId: ComputerProtocol.bundleID,
            startedAt: 900,
            heartbeatAt: 900,
            capabilities: ComputerProtocol.defaultCapabilities
        )
        let deadWriter = DiscoveryStore(configDir: tmpDir, isPidAlive: probe)
        let newCounter = TestAtomicCounter()
        try newStore.publish(record: newRecord) {
            newCounter.increment()
        }
        try deadWriter.publish(record: deadRecord)
        deadWriter.removeIfOwned(instanceId: "never-matches") // stops deadWriter's timer without deleting host.json

        try newStore.refreshHeartbeat(now: 1_055)
        let recovered = try newStore.readHostRecord()
        #expect(recovered.instanceId == "inst-new", "Dead PID on disk must NOT trigger supersession")
        #expect(newCounter.value == 0)
        newStore.removeIfOwned(instanceId: "inst-new")
    }

    @Test("Voice Lock ended notices are suppressed silently while hardware microphone errors still report")
    @MainActor
    func voiceLockEndedNoticesAreSuppressed() async throws {
        for suppressed in [
            nil,
            "",
            "live_unavailable",
            "voice_lock_not_configured",
            "voice_profile_not_found",
            "voice_profile_recalibration_required",
            "personal_auth_required",
            "consent_required",
            "consent_version_stale",
            "isolation_unavailable",
            "isolation_unacknowledged",
            "speaker_isolation_unsupported_provider",
            "speaker_isolation_unsupported_model",
            "stream_limit_reached",
            "insufficient_credits",
            "startup_failed",
            "unknown_future_voice_lock_code",
        ] as [String?] {
            #expect(
                VoiceLockHUDCopy.shouldSuppressEndedNotice(forCode: suppressed) == true,
                "Expected Voice Lock code '\(suppressed ?? "nil")' to be silently suppressed"
            )
        }
        for visibleOperational in ["microphone_unavailable", "superseded", "voice_not_enabled"] {
            #expect(
                VoiceLockHUDCopy.shouldSuppressEndedNotice(forCode: visibleOperational) == false,
                "Expected non-Voice-Lock operational code '\(visibleOperational)' to remain visible"
            )
        }

        NSApplication.shared.setActivationPolicy(.prohibited)
        let tmpDir = FileManager.default.temporaryDirectory
            .appendingPathComponent("lo-voicelock-silent-\(UUID().uuidString)", isDirectory: true)
        try FileManager.default.createDirectory(at: tmpDir, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: tmpDir) }

        let backend = TestVoiceFallbackBackend(supportsFallback: false)
        let coordinator = VoiceCaptureCoordinator(backend: backend, clock: TestVoiceClock())
        let app = CompanionAppDelegate(
            options: CompanionLaunchOptions(configDirOverride: tmpDir.path, disableHotkey: true, isHeadless: true),
            voiceManager: VoiceCaptureManager(coordinator: coordinator)
        )
        let context = AuthenticatedRequestContext(
            requestId: "sim", invocationSource: .directUI,
            sessionId: "fixture", turnId: nil, workerId: nil, leaseId: nil, hasValidControlKey: true
        )
        let poll = DirectEventsParams(hostVoiceRouting: true)
        _ = try await app.handleDirectEvents(context: context, params: poll)
        let pill = app.prepareDirectSummon()
        defer { pill.onEscape?() }
        pill.onToggleMic?()
        await app.waitForVoiceStartup()
        #expect(app.prefersDirectVoiceForTesting == true)

        let events = try await app.handleDirectEvents(context: context, params: poll)
        let id = try #require(events.events.first?.voiceCapture)
        _ = try await app.handleDirectAck(
            context: context,
            params: DirectAckParams(requestId: try #require(id.requestId), accepted: true, voiceCapture: id)
        )

        // Ending with a Voice Lock code must NOT clobber the user's mic preference and must
        // stay silent without surfacing any HUD error card.
        _ = try await app.handleVoiceCue(
            context: context,
            params: VoiceCueParams(bindingId: id.bindingId, cue: .ended, code: "live_unavailable", voiceCapture: id)
        )
        #expect(app.prefersDirectVoiceForTesting == true)
        #expect(DiscoveryStore(configDir: tmpDir).loadVoicePreference()?.prefersDirectVoice == true)
    }

    @Test("DiscoveryStore persists prefers_direct_voice atomically with 0600 permissions")
    func discoveryStoreVoicePreferencePersistence() throws {
        let tmpDir = FileManager.default.temporaryDirectory
            .appendingPathComponent("lo-voice-pref-store-\(UUID().uuidString)", isDirectory: true)
        try FileManager.default.createDirectory(at: tmpDir, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: tmpDir) }

        let store = DiscoveryStore(configDir: tmpDir)
        #expect(store.loadVoicePreference() == nil)

        try store.saveVoicePreference(true)
        #expect(store.loadVoicePreference()?.prefersDirectVoice == true)
        let attrs = try FileManager.default.attributesOfItem(atPath: store.voicePreferenceURL.path)
        let posix = (attrs[.posixPermissions] as? NSNumber)?.intValue
        #expect(posix == 0o600)

        try store.saveVoicePreference(false)
        #expect(store.loadVoicePreference()?.prefersDirectVoice == false)

        // Corrupt JSON fails safely to nil without throwing.
        try Data("not-valid-json".utf8).write(to: store.voicePreferenceURL)
        #expect(store.loadVoicePreference() == nil)
    }

    @Test("Microphone preference persists across restarts and resumes via Option+Space even before host declaration")
    @MainActor
    func microphonePreferencePersistsAcrossRestartsAndResumesWithoutHostDeclaration() async throws {
        NSApplication.shared.setActivationPolicy(.prohibited)
        let tmpDir = FileManager.default.temporaryDirectory
            .appendingPathComponent("lo-voice-pref-restart-\(UUID().uuidString)", isDirectory: true)
        try FileManager.default.createDirectory(at: tmpDir, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: tmpDir) }

        let pcm = Array(repeating: Int16(3210), count: 640)

        // --- Instance 1: Fresh install starts muted; user explicitly clicks mic -> persists true ---
        do {
            let backend = TestVoiceFallbackBackend(supportsFallback: false, startupPCM: pcm)
            let coordinator = VoiceCaptureCoordinator(backend: backend, clock: TestVoiceClock())
            let app = CompanionAppDelegate(
                options: CompanionLaunchOptions(configDirOverride: tmpDir.path, disableHotkey: true, isHeadless: true),
                voiceManager: VoiceCaptureManager(coordinator: coordinator)
            )
            #expect(app.prefersDirectVoiceForTesting == false)

            var cached: PillWindowController?
            app.toggleOrSummonPillFromHotkey { pill, focus in
                #expect(focus == true)
                pill.prewarmOffscreen()
                cached = pill
                return true
            }
            let pill = try #require(cached)
            let row = try #require(pill.inputField?.superview as? PillRowView)
            #expect(!coordinator.listeningRequested)

            // User clicks mic -> persists prefersDirectVoice = true.
            row.onToggleMic?()
            await app.waitForVoiceStartup()
            #expect(coordinator.isListening == true)
            #expect(app.prefersDirectVoiceForTesting == true)
            #expect(DiscoveryStore(configDir: tmpDir).loadVoicePreference()?.prefersDirectVoice == true)

            // Transient stop / Escape dismissal MUST NOT clobber the persisted preference.
            row.onEscape?()
            #expect(app.prefersDirectVoiceForTesting == true)
            #expect(DiscoveryStore(configDir: tmpDir).loadVoicePreference()?.prefersDirectVoice == true)
        }

        // --- Instance 2: Simulated restart BEFORE any host declaration ---
        do {
            let backend = TestVoiceFallbackBackend(supportsFallback: false, startupPCM: pcm)
            let coordinator = VoiceCaptureCoordinator(backend: backend, clock: TestVoiceClock())
            let app = CompanionAppDelegate(
                options: CompanionLaunchOptions(configDirOverride: tmpDir.path, disableHotkey: true, isHeadless: true),
                voiceManager: VoiceCaptureManager(coordinator: coordinator)
            )
            #expect(app.prefersDirectVoiceForTesting == true)

            // Without mic permission granted, Option+Space MUST NOT prompt or auto-start mic.
            backend.permission = .notDetermined
            var cached: PillWindowController?
            app.toggleOrSummonPillFromHotkey { pill, focus in
                #expect(focus == true)
                pill.prewarmOffscreen()
                cached = pill
                return true
            }
            #expect(backend.handles.isEmpty && !coordinator.listeningRequested)
            let pill = try #require(cached)
            let row = try #require(pill.inputField?.superview as? PillRowView)
            row.onEscape?()

            // With mic permission granted and NO host declaration yet, Option+Space opens directly into listening!
            backend.permission = .granted
            app.toggleOrSummonPillFromHotkey { _, focus in
                #expect(focus == false)
                return true
            }
            await app.waitForVoiceStartup()
            #expect(coordinator.isListening == true && row.showsWaveform)

            // User explicitly mutes -> persists prefersDirectVoice = false.
            row.onToggleMic?()
            #expect(!coordinator.listeningRequested)
            #expect(app.prefersDirectVoiceForTesting == false)
            #expect(DiscoveryStore(configDir: tmpDir).loadVoicePreference()?.prefersDirectVoice == false)
            row.onEscape?()
        }

        // --- Instance 3: Simulated restart after explicit user mute -> stays muted on Option+Space ---
        do {
            let backend = TestVoiceFallbackBackend(supportsFallback: false, startupPCM: pcm)
            let coordinator = VoiceCaptureCoordinator(backend: backend, clock: TestVoiceClock())
            let app = CompanionAppDelegate(
                options: CompanionLaunchOptions(configDirOverride: tmpDir.path, disableHotkey: true, isHeadless: true),
                voiceManager: VoiceCaptureManager(coordinator: coordinator)
            )
            #expect(app.prefersDirectVoiceForTesting == false)
            app.toggleOrSummonPillFromHotkey { pill, focus in
                #expect(focus == true)
                pill.prewarmOffscreen()
                return true
            }
            #expect(backend.handles.isEmpty && !coordinator.listeningRequested)
        }
    }

    @Test("Stage A fallback via handleVoiceToggle and handleVoiceStream clears stale reconnecting/verifying live cue")
    @MainActor
    func stageAFallbackClearsStaleLiveCue() async throws {
        NSApplication.shared.setActivationPolicy(.prohibited)
        let backend = TestVoiceFallbackBackend(supportsFallback: false, startupPCM: [1])
        let coordinator = VoiceCaptureCoordinator(backend: backend, clock: TestVoiceClock())
        let app = CompanionAppDelegate(
            options: CompanionLaunchOptions(disableHotkey: true, isHeadless: true),
            voiceManager: VoiceCaptureManager(coordinator: coordinator)
        )
        let context = AuthenticatedRequestContext(
            requestId: "sim", invocationSource: .directUI,
            sessionId: "fixture", turnId: nil, workerId: nil, leaseId: nil, hasValidControlKey: true
        )
        let poll = DirectEventsParams(hostVoiceRouting: true)
        _ = try await app.handleDirectEvents(context: context, params: poll)
        let pill = app.prepareDirectSummon()
        pill.prewarmOffscreen()
        let row = try #require(pill.inputField?.superview as? PillRowView)
        defer { pill.onEscape?() }
        row.onToggleMic?()
        await app.waitForVoiceStartup()
        let events = try await app.handleDirectEvents(context: context, params: poll)
        let id = try #require(events.events.first?.voiceCapture)
        _ = try await app.handleDirectAck(
            context: context,
            params: DirectAckParams(requestId: try #require(id.requestId), accepted: true, voiceCapture: id)
        )

        // Start live stream, then set .reconnecting cue so the waveform hides behind status copy.
        _ = try await app.handleVoiceStream(
            context: context,
            params: VoiceStreamParams(bindingId: id.bindingId, streamMode: true, voiceCapture: id)
        )
        #expect(row.showsWaveform == true && row.currentLiveCueForTesting == nil)

        let reconnecting = try await app.handleVoiceCue(
            context: context,
            params: VoiceCueParams(bindingId: id.bindingId, cue: .reconnecting, voiceCapture: id)
        )
        #expect(reconnecting.applied && row.currentLiveCueForTesting == .reconnecting && !row.showsWaveform)

        // Silent live -> Stage A fallback re-enables listening via handleVoiceToggle(streamMode: false)
        // and MUST clear the stale .reconnecting cue immediately so the live waveform returns!
        let captureJSON = String(decoding: try JSONEncoder().encode(id), as: UTF8.self)
        let fallbackWire = #"{"enabled":true,"binding_id":"\#(id.bindingId)","voice_capture":\#(captureJSON),"stream_mode":false,"discard_live_prefix":true}"#
        let fallbackParams = try JSONDecoder().decode(VoiceToggleParams.self, from: Data(fallbackWire.utf8))
        let toggleRes = try await app.handleVoiceToggle(context: context, params: fallbackParams)
        #expect(toggleRes.enabled == true)
        #expect(row.currentLiveCueForTesting == nil && row.showsWaveform == true)

        // Also verify handleVoiceStream and handleVoiceToggle(enabled: false) clear stale .verifying cues cleanly.
        pill.onEscape?()
        _ = app.prepareDirectSummon()
        row.onToggleMic?()
        await app.waitForVoiceStartup()
        let nextEvents = try await app.handleDirectEvents(context: context, params: DirectEventsParams(afterSeq: events.latestSeq, hostVoiceRouting: true))
        let nextId = try #require(nextEvents.events.last(where: { $0.kind == .voiceToggle })?.voiceCapture)
        _ = try await app.handleDirectAck(
            context: context,
            params: DirectAckParams(requestId: try #require(nextId.requestId), accepted: true, voiceCapture: nextId)
        )
        _ = try await app.handleVoiceStream(
            context: context,
            params: VoiceStreamParams(bindingId: nextId.bindingId, streamMode: true, voiceCapture: nextId)
        )
        let verifying = try await app.handleVoiceCue(
            context: context,
            params: VoiceCueParams(bindingId: nextId.bindingId, cue: .verifying, voiceCapture: nextId)
        )
        #expect(verifying.applied && row.currentLiveCueForTesting == .verifying && row.showsWaveform && row.waveformView.isProcessing)
        let disableToggle = try await app.handleVoiceToggle(
            context: context,
            params: VoiceToggleParams(enabled: false, bindingId: nextId.bindingId, voiceCapture: nextId)
        )
        #expect(disableToggle.enabled == false && row.currentLiveCueForTesting == nil && !row.waveformView.isProcessing)
    }

    @Test("PillWaveformEngine processing waveform sweeps smoothly, mirrors RTL, respects Reduce Motion, and blends parallel speech")
    func processingWaveformMath() {
        let count = PillWaveformEngine.defaultBarCount
        // 1. Quiet processing baseline stays strictly above idle 3pt dot and within [4pt, 13pt].
        for phase in [0.0, 0.2, 0.35, 0.72, 1.0] {
            for idx in 0..<count {
                let h = PillWaveformEngine.processingBarHeight(
                    at: idx,
                    level: 0.0,
                    phaseSeconds: phase,
                    reducedMotion: false
                )
                let blend = PillWaveformEngine.processingAccentBlend(
                    at: idx,
                    level: 0.0,
                    phaseSeconds: phase,
                    reducedMotion: false
                )
                #expect(h >= PillWaveformEngine.processingBaselineHeight - 0.001)
                #expect(h <= PillWaveformEngine.processingPeakHeight + 0.001)
                #expect(h > PillWaveformGeometry.minBarHeight)
                #expect(blend >= PillWaveformEngine.processingBaseAccent - 0.001 && blend <= 1.0001)
            }
        }

        // 2. Traveling crest moves monotonically from leading half (t=0.35) to trailing half (t=0.72).
        let heightsF1 = (0..<count).map {
            PillWaveformEngine.processingBarHeight(at: $0, level: 0.0, phaseSeconds: 0.35, reducedMotion: false)
        }
        let heightsF2 = (0..<count).map {
            PillWaveformEngine.processingBarHeight(at: $0, level: 0.0, phaseSeconds: 0.72, reducedMotion: false)
        }
        let peakIdxF1 = heightsF1.enumerated().max(by: { $0.element < $1.element })?.offset ?? -1
        let peakIdxF2 = heightsF2.enumerated().max(by: { $0.element < $1.element })?.offset ?? -1
        #expect(peakIdxF1 >= 0 && peakIdxF1 < count / 2)
        #expect(peakIdxF2 > count / 2 && peakIdxF2 < count)
        #expect(heightsF1[peakIdxF1] > 12.0 && heightsF2[peakIdxF2] > 12.0)

        // 3. Exact RTL mirror symmetry for both height and accent blend.
        for idx in 0..<count {
            let mirror = count - 1 - idx
            let hLTR = PillWaveformEngine.processingBarHeight(
                at: idx, level: 0.0, phaseSeconds: 0.35, reducedMotion: false, isRTL: false
            )
            let hRTL = PillWaveformEngine.processingBarHeight(
                at: mirror, level: 0.0, phaseSeconds: 0.35, reducedMotion: false, isRTL: true
            )
            let bLTR = PillWaveformEngine.processingAccentBlend(
                at: idx, level: 0.0, phaseSeconds: 0.35, reducedMotion: false, isRTL: false
            )
            let bRTL = PillWaveformEngine.processingAccentBlend(
                at: mirror, level: 0.0, phaseSeconds: 0.35, reducedMotion: false, isRTL: true
            )
            #expect(abs(hLTR - hRTL) < 0.0001)
            #expect(abs(bLTR - bRTL) < 0.0001)
        }

        // 4. Reduce Motion renders a phase-invariant, symmetric center-weighted arch.
        let center = count / 2
        for idx in 0..<count {
            let hA = PillWaveformEngine.processingBarHeight(
                at: idx, level: 0.0, phaseSeconds: 0.15, reducedMotion: true
            )
            let hB = PillWaveformEngine.processingBarHeight(
                at: idx, level: 0.0, phaseSeconds: 0.85, reducedMotion: true
            )
            #expect(abs(hA - hB) < 0.0001)
            #expect(hA > PillWaveformGeometry.minBarHeight)
        }
        let rmCenter = PillWaveformEngine.processingBarHeight(at: center, level: 0.0, phaseSeconds: 0.0, reducedMotion: true)
        let rmEdge = PillWaveformEngine.processingBarHeight(at: 0, level: 0.0, phaseSeconds: 0.0, reducedMotion: true)
        let rmOtherEdge = PillWaveformEngine.processingBarHeight(at: count - 1, level: 0.0, phaseSeconds: 0.0, reducedMotion: true)
        #expect(rmCenter > rmEdge && abs(rmEdge - rmOtherEdge) < 0.0001)

        // 5. Parallel follow-up speech (level=0.65) takes max(processing, live) and boosts accent blend immediately.
        let geom = PillWaveformGeometry(laneWidth: 232.0)
        #expect(geom.capsuleCount == count)
        for idx in 0..<count {
            let quietProc = geom.processingBarHeight(at: idx, level: 0.0, phaseSeconds: 0.35, reducedMotion: false)
            let liveProc = geom.processingBarHeight(at: idx, level: 0.65, phaseSeconds: 0.35, reducedMotion: false)
            let pureLive = geom.barHeight(at: idx, level: 0.65, phaseSeconds: 0.35, reducedMotion: false)
            let liveBlend = geom.processingAccentBlend(at: idx, level: 0.65, phaseSeconds: 0.35, reducedMotion: false)
            #expect(liveProc >= quietProc - 0.001)
            #expect(liveProc >= pureLive - 0.001)
            #expect(liveBlend >= min(1.0, CGFloat(0.65) * 1.15) - 0.001)
        }
        // Center capsule rises above processingPeakHeight when speaking loudly mid-processing.
        let centerParallel = geom.processingBarHeight(at: center, level: 0.85, phaseSeconds: 0.35, reducedMotion: true)
        #expect(centerParallel > PillWaveformEngine.processingPeakHeight)
    }

    @Test("PillRowView in verifying shows processing waveform without literal checking text while reconnecting and retry keep text cues")
    @MainActor
    func pillRowVerifyingWaveformContract() {
        NSApplication.shared.setActivationPolicy(.prohibited)
        let row = PillRowView(frame: NSRect(x: 0, y: 0, width: 352, height: 40))
        row.layoutSubtreeIfNeeded()

        row.update(micState: .listening, taskState: .idle, partialSpeech: nil, liveCue: .verifying)
        #expect(row.showsWaveform)
        #expect(!row.waveformView.isHidden)
        #expect(row.waveformView.isProcessing)
        #expect(row.inputField.placeholderAttributedString == nil)
        #expect((row.micButton.accessibilityValue() as? String) == L10n.t("pill.mic.a11y_verifying"))

        // Parallel follow-up speech keeps processing waveform mounted with verifiedSpeech + processing both active.
        row.update(micState: .speechDetected, taskState: .idle, partialSpeech: nil, liveCue: .verifying)
        #expect(row.showsWaveform && row.waveformView.isProcessing && row.waveformView.isVerifiedSpeech)

        // Working turn never displays literal checking text even if verifying is passed.
        row.update(micState: .listening, taskState: .thinking(step: "Working"), partialSpeech: nil, liveCue: .verifying)
        #expect(!row.showsWaveform && !row.waveformView.isProcessing)
        #expect(row.inputField.placeholderAttributedString?.string == L10n.t("pill.placeholder.steer"))

        // Reconnecting and retry continue to display their explicit status text cues.
        row.update(micState: .listening, taskState: .idle, partialSpeech: nil, liveCue: .reconnecting)
        #expect(!row.showsWaveform && row.waveformView.isHidden && !row.waveformView.isProcessing)
        #expect(row.inputField.placeholderAttributedString?.string == L10n.t("pill.placeholder.reconnecting"))

        row.update(micState: .listening, taskState: .idle, partialSpeech: nil, liveCue: .retry)
        #expect(!row.showsWaveform && row.waveformView.isHidden && !row.waveformView.isProcessing)
        #expect(row.inputField.placeholderAttributedString?.string == L10n.t("pill.placeholder.retry"))
    }

    @Test("handleVoiceCue(.settled) and handleVoiceCue(.listening) always clear verifying even if applyVerifiedSpeech returns false")
    @MainActor
    func handleVoiceCueSettledAndListeningClearVerifying() async throws {
        NSApplication.shared.setActivationPolicy(.prohibited)
        let backend = TestVoiceFallbackBackend(supportsFallback: false, startupPCM: [1])
        let coordinator = VoiceCaptureCoordinator(backend: backend, clock: TestVoiceClock())
        let app = CompanionAppDelegate(
            options: CompanionLaunchOptions(disableHotkey: true, isHeadless: true),
            voiceManager: VoiceCaptureManager(coordinator: coordinator)
        )
        let context = AuthenticatedRequestContext(
            requestId: "sim", invocationSource: .directUI,
            sessionId: "fixture", turnId: nil, workerId: nil, leaseId: nil, hasValidControlKey: true
        )
        let poll = DirectEventsParams(hostVoiceRouting: true)
        _ = try await app.handleDirectEvents(context: context, params: poll)
        let pill = app.prepareDirectSummon()
        pill.prewarmOffscreen()
        let row = try #require(pill.inputField?.superview as? PillRowView)
        defer { pill.onEscape?() }

        row.onToggleMic?()
        await app.waitForVoiceStartup()
        let events = try await app.handleDirectEvents(context: context, params: poll)
        let id = try #require(events.events.first?.voiceCapture)
        _ = try await app.handleDirectAck(
            context: context,
            params: DirectAckParams(requestId: try #require(id.requestId), accepted: true, voiceCapture: id)
        )
        _ = try await app.handleVoiceStream(
            context: context,
            params: VoiceStreamParams(bindingId: id.bindingId, streamMode: true, voiceCapture: id)
        )

        // 1. Enter verifying -> transition to working -> settled MUST clear verifying cleanly when returning to idle.
        let v1 = try await app.handleVoiceCue(
            context: context,
            params: VoiceCueParams(bindingId: id.bindingId, cue: .verifying, voiceCapture: id)
        )
        #expect(v1.applied && row.currentLiveCueForTesting == .verifying && row.waveformView.isProcessing)

        let reqId = "11111111-1111-4111-8111-111111111111"
        let w1 = try await app.handleVoiceCue(
            context: context,
            params: VoiceCueParams(bindingId: id.bindingId, cue: .working, requestId: reqId, voiceCapture: id, userText: "Open Mail")
        )
        #expect(w1.applied && row.currentLiveCueForTesting == nil)

        let settled = try await app.handleVoiceCue(
            context: context,
            params: VoiceCueParams(bindingId: id.bindingId, cue: .settled, requestId: reqId, voiceCapture: id)
        )
        #expect(settled.applied && row.currentLiveCueForTesting == nil && row.showsWaveform && !row.waveformView.isProcessing)

        // 2. Enter verifying, then disable voiceManager capture directly so `applyVerifiedSpeech` returns false:
        //    `handleVoiceCue(.listening)` MUST still clear `currentLiveCue` and `pillController` verifying state!
        let v2 = try await app.handleVoiceCue(
            context: context,
            params: VoiceCueParams(bindingId: id.bindingId, cue: .verifying, voiceCapture: id)
        )
        #expect(v2.applied && row.currentLiveCueForTesting == .verifying && row.waveformView.isProcessing)

        coordinator.disable(discardStream: true)
        let listeningRes = try await app.handleVoiceCue(
            context: context,
            params: VoiceCueParams(bindingId: id.bindingId, cue: .listening, voiceCapture: id)
        )
        #expect(listeningRes.applied == false)
        #expect(row.currentLiveCueForTesting == nil && !row.waveformView.isProcessing)
    }

    @Test("Swift verifying watchdog self-heals stuck verifying cue and cancels cleanly when superseded")
    @MainActor
    func swiftVerifyingWatchdogRecoveryAndCancel() async throws {
        NSApplication.shared.setActivationPolicy(.prohibited)
        let backend = TestVoiceFallbackBackend(supportsFallback: false, startupPCM: [1])
        let coordinator = VoiceCaptureCoordinator(backend: backend, clock: TestVoiceClock())
        let app = CompanionAppDelegate(
            options: CompanionLaunchOptions(disableHotkey: true, isHeadless: true),
            voiceManager: VoiceCaptureManager(coordinator: coordinator),
            verifyingWatchdogTimeoutSeconds: 0.12
        )
        let context = AuthenticatedRequestContext(
            requestId: "sim", invocationSource: .directUI,
            sessionId: "fixture", turnId: nil, workerId: nil, leaseId: nil, hasValidControlKey: true
        )
        let poll = DirectEventsParams(hostVoiceRouting: true)
        _ = try await app.handleDirectEvents(context: context, params: poll)
        let pill = app.prepareDirectSummon()
        pill.prewarmOffscreen()
        let row = try #require(pill.inputField?.superview as? PillRowView)
        defer { pill.onEscape?() }

        row.onToggleMic?()
        await app.waitForVoiceStartup()
        let events = try await app.handleDirectEvents(context: context, params: poll)
        let id = try #require(events.events.first?.voiceCapture)
        _ = try await app.handleDirectAck(
            context: context,
            params: DirectAckParams(requestId: try #require(id.requestId), accepted: true, voiceCapture: id)
        )
        _ = try await app.handleVoiceStream(
            context: context,
            params: VoiceStreamParams(bindingId: id.bindingId, streamMode: true, voiceCapture: id)
        )

        // 1. Stuck .verifying auto-clears once the watchdog expires.
        let v1 = try await app.handleVoiceCue(
            context: context,
            params: VoiceCueParams(bindingId: id.bindingId, cue: .verifying, voiceCapture: id)
        )
        #expect(v1.applied && row.currentLiveCueForTesting == .verifying && row.waveformView.isProcessing)

        let expired = try #require(app.verifyingWatchdogForTesting)
        await expired.value
        #expect(!expired.isCancelled && row.currentLiveCueForTesting == nil)
        #expect(row.showsWaveform && !row.waveformView.isProcessing)

        // 2. Superseded watchdog (verifying -> reconnecting -> verifying) cancels cleanly without cutting off newer cue.
        _ = try await app.handleVoiceCue(
            context: context,
            params: VoiceCueParams(bindingId: id.bindingId, cue: .verifying, voiceCapture: id)
        )
        let superseded = try #require(app.verifyingWatchdogForTesting)
        _ = try await app.handleVoiceCue(
            context: context,
            params: VoiceCueParams(bindingId: id.bindingId, cue: .reconnecting, voiceCapture: id)
        )
        await superseded.value
        #expect(superseded.isCancelled && app.verifyingWatchdogForTesting == nil)
        #expect(row.currentLiveCueForTesting == .reconnecting, "Cancelled verifying watchdog must not clear .reconnecting")
    }

    @Test("Stage A back-to-back utterances keep processing waveform active in parallel until all acks drain")
    @MainActor
    func stageAParallelUtterancesKeepProcessingWaveform() async throws {
        NSApplication.shared.setActivationPolicy(.prohibited)
        let backend = TestVoiceFallbackBackend(supportsFallback: false, startupPCM: [1])
        let coordinator = VoiceCaptureCoordinator(backend: backend, clock: TestVoiceClock())
        let app = CompanionAppDelegate(
            options: CompanionLaunchOptions(disableHotkey: true, isHeadless: true),
            voiceManager: VoiceCaptureManager(coordinator: coordinator)
        )
        let context = AuthenticatedRequestContext(
            requestId: "sim", invocationSource: .directUI,
            sessionId: "fixture", turnId: nil, workerId: nil, leaseId: nil, hasValidControlKey: true
        )
        let poll = DirectEventsParams(hostVoiceRouting: false)
        _ = try await app.handleDirectEvents(context: context, params: poll)
        let pill = app.prepareDirectSummon()
        pill.prewarmOffscreen()
        let row = try #require(pill.inputField?.superview as? PillRowView)
        defer { pill.onEscape?() }

        row.onToggleMic?()
        await app.waitForVoiceStartup()
        #expect(row.showsWaveform && !row.waveformView.isProcessing)

        let phrase = (0..<3_200).map { Int16(6500 * sin(Double($0) * 0.137)) } + [Int16](repeating: 0, count: 6_400)
        backend.pushPCM(phrase)
        #expect(app.pendingStageAUtteranceCountForTesting == 1)
        #expect(row.showsWaveform && row.waveformView.isProcessing && row.currentLiveCueForTesting == .verifying)

        // Speak a second phrase while phrase #1 is still awaiting /direct/ack.
        backend.pushPCM(phrase)
        #expect(app.pendingStageAUtteranceCountForTesting == 2)
        #expect(row.showsWaveform && row.waveformView.isProcessing)

        let events = try await app.handleDirectEvents(context: context, params: poll)
        let utterances = events.events.filter { $0.kind == .voiceUtterance }
        #expect(utterances.count == 2)
        let req1 = try #require(utterances[0].requestId)
        let req2 = try #require(utterances[1].requestId)

        // Phrase #1 filtered (empty): phrase #2 is still pending so processing waveform MUST stay active!
        _ = try await app.handleDirectAck(context: context, params: DirectAckParams(requestId: req1, accepted: true))
        #expect(app.pendingStageAUtteranceCountForTesting == 1)
        #expect(row.showsWaveform && row.waveformView.isProcessing)

        // Phrase #2 filtered (empty): queue drains to 0 so processing waveform returns cleanly to idle listening!
        _ = try await app.handleDirectAck(context: context, params: DirectAckParams(requestId: req2, accepted: true))
        #expect(app.pendingStageAUtteranceCountForTesting == 0)
        #expect(row.showsWaveform && !row.waveformView.isProcessing && row.currentLiveCueForTesting == nil)
    }

    @Test("Stage A utterance emitted while working arms verifying watchdog when working turn settles to idle")
    @MainActor
    func stageAUtteranceWhileWorkingArmsWatchdogOnSettle() async throws {
        NSApplication.shared.setActivationPolicy(.prohibited)
        let backend = TestVoiceFallbackBackend(supportsFallback: false)
        let coordinator = VoiceCaptureCoordinator(backend: backend, clock: TestVoiceClock())
        let app = CompanionAppDelegate(
            options: CompanionLaunchOptions(disableHotkey: true, isHeadless: true),
            voiceManager: VoiceCaptureManager(coordinator: coordinator),
            verifyingWatchdogTimeoutSeconds: 0.14
        )
        let context = AuthenticatedRequestContext(
            requestId: "sim", invocationSource: .directUI,
            sessionId: "fixture", turnId: nil, workerId: nil, leaseId: nil, hasValidControlKey: true
        )
        let poll = DirectEventsParams(hostVoiceRouting: false)
        _ = try await app.handleDirectEvents(context: context, params: poll)
        let pill = app.prepareDirectSummon()
        pill.prewarmOffscreen()
        let row = try #require(pill.inputField?.superview as? PillRowView)
        defer { pill.onEscape?() }

        row.onToggleMic?()
        await app.waitForVoiceStartup()

        let phrase = (0..<3_200).map { Int16(6500 * sin(Double($0) * 0.137)) } + [Int16](repeating: 0, count: 6_400)
        backend.pushPCM(phrase)
        let ev1 = try await app.handleDirectEvents(context: context, params: poll)
        let req1 = try #require(ev1.events.last(where: { $0.kind == .voiceUtterance })?.requestId)
        let bindingId = try #require(ev1.events.last(where: { $0.kind == .voiceUtterance })?.bindingId)

        // Admit phrase #1 so Turn 1 enters `.thinking` (cancelling the watchdog).
        _ = try await app.handleDirectAck(
            context: context,
            params: DirectAckParams(requestId: req1, accepted: true, partialTranscript: "Open Mail")
        )
        #expect(app.verifyingWatchdogForTesting == nil)

        // Speak phrase #2 while Turn 1 is still working: queued in pendingStageARequestIds, but
        // effectiveCue is nil while working so watchdog stays disarmed until Turn 1 settles.
        backend.pushPCM(phrase)
        #expect(app.pendingStageAUtteranceCountForTesting == 1)
        #expect(app.verifyingWatchdogForTesting == nil)

        // Turn 1 settles via `.settled` while phrase #2 is still unacked:
        // effectiveCue transitions nil -> .verifying AND syncVerifyingWatchdog MUST arm the watchdog!
        let settled = try await app.handleVoiceCue(
            context: context,
            params: VoiceCueParams(bindingId: bindingId, cue: .settled, requestId: req1)
        )
        #expect(settled.applied)
        #expect(row.currentLiveCueForTesting == .verifying && row.waveformView.isProcessing)
        let watchdog = try #require(app.verifyingWatchdogForTesting)
        await watchdog.value
        #expect(!watchdog.isCancelled)
        #expect(app.pendingStageAUtteranceCountForTesting == 0)
        #expect(row.currentLiveCueForTesting == nil && !row.waveformView.isProcessing)
    }

    @Test("Queued Stage A phrase #2 receiving accepted: false after phrase #1 settled surfaces rejection cleanly")
    @MainActor
    func queuedStageAPhrase2RejectionSurfacesAfterPhrase1Settled() async throws {
        NSApplication.shared.setActivationPolicy(.prohibited)
        let backend = TestVoiceFallbackBackend(supportsFallback: false)
        let coordinator = VoiceCaptureCoordinator(backend: backend, clock: TestVoiceClock())
        let app = CompanionAppDelegate(
            options: CompanionLaunchOptions(disableHotkey: true, isHeadless: true),
            voiceManager: VoiceCaptureManager(coordinator: coordinator)
        )
        let context = AuthenticatedRequestContext(
            requestId: "sim", invocationSource: .directUI,
            sessionId: "fixture", turnId: nil, workerId: nil, leaseId: nil, hasValidControlKey: true
        )
        let poll = DirectEventsParams(hostVoiceRouting: false)
        _ = try await app.handleDirectEvents(context: context, params: poll)
        let pill = app.prepareDirectSummon()
        pill.prewarmOffscreen()
        let row = try #require(pill.inputField?.superview as? PillRowView)
        defer { pill.onEscape?() }

        row.onToggleMic?()
        await app.waitForVoiceStartup()

        let phrase = (0..<3_200).map { Int16(6500 * sin(Double($0) * 0.137)) } + [Int16](repeating: 0, count: 6_400)
        backend.pushPCM(phrase)
        backend.pushPCM(phrase)

        let events = try await app.handleDirectEvents(context: context, params: poll)
        let utterances = events.events.filter { $0.kind == .voiceUtterance }
        #expect(utterances.count == 2)
        let req1 = try #require(utterances[0].requestId)
        let req2 = try #require(utterances[1].requestId)
        let bindingId = try #require(utterances[0].bindingId)

        // Phrase #1 is admitted, runs, and settles back to idle while phrase #2 is still pending.
        _ = try await app.handleDirectAck(
            context: context,
            params: DirectAckParams(requestId: req1, accepted: true, partialTranscript: "Open Notes")
        )
        let settled = try await app.handleVoiceCue(
            context: context,
            params: VoiceCueParams(bindingId: bindingId, cue: .settled, requestId: req1)
        )
        #expect(settled.applied)
        #expect(app.pendingStageAUtteranceCountForTesting == 1)
        #expect(row.currentLiveCueForTesting == .verifying && row.waveformView.isProcessing)

        // Phrase #2 is then rejected (`accepted: false`): MUST surface the rejection error instead of swallowing it!
        _ = try await app.handleDirectAck(
            context: context,
            params: DirectAckParams(requestId: req2, accepted: false, error: "Could not process voice request")
        )
        #expect(app.lastDirectAckRejectionForTesting == "Could not process voice request")
        #expect(app.pendingStageAUtteranceCountForTesting == 0)
        #expect(row.currentLiveCueForTesting == nil && !row.waveformView.isProcessing)
    }
}

// MARK: - Deterministic Test Doubles

private final class TestPidSet: @unchecked Sendable {
    private let lock = NSLock()
    private var pids: Set<Int32>

    init(_ initial: Set<Int32>) {
        self.pids = initial
    }

    func contains(_ pid: Int32) -> Bool {
        lock.withLock { pids.contains(pid) }
    }

    func remove(_ pid: Int32) {
        lock.withLock { _ = pids.remove(pid) }
    }
}

private final class TestAtomicCounter: @unchecked Sendable {
    private let lock = NSLock()
    private var count = 0

    var value: Int {
        lock.withLock { count }
    }

    func increment() {
        lock.withLock { count += 1 }
    }
}

private final class TestVoiceCancellable: VoiceCaptureCancellable, @unchecked Sendable {
    private let lock = NSLock()
    private var _cancelled = false
    let fireAtMs: Int64
    let work: @Sendable () -> Void

    init(fireAtMs: Int64, work: @escaping @Sendable () -> Void) {
        self.fireAtMs = fireAtMs
        self.work = work
    }

    func cancel() {
        lock.withLock { _cancelled = true }
    }

    func claimFire() -> Bool {
        lock.withLock {
            if _cancelled { return false }
            _cancelled = true
            return true
        }
    }
}

private final class TestVoiceClock: VoiceCaptureClock, @unchecked Sendable {
    private let lock = NSLock()
    private var currentMs: Int64 = 1_000
    private var scheduled: [TestVoiceCancellable] = []

    func nowMs() -> Int64 {
        lock.withLock { currentMs }
    }

    func scheduleAfter(milliseconds: Int, _ work: @escaping @Sendable () -> Void) -> any VoiceCaptureCancellable {
        let entry = TestVoiceCancellable(fireAtMs: nowMs() + Int64(max(0, milliseconds)), work: work)
        lock.withLock { scheduled.append(entry) }
        return entry
    }

    func dispatchAsync(_ work: @escaping @Sendable () -> Void) {
        work()
    }

    func advance(byMs delta: Int64) {
        let target = lock.withLock { () -> Int64 in
            currentMs += delta
            return currentMs
        }
        while true {
            let next: TestVoiceCancellable? = lock.withLock {
                let due = scheduled.enumerated().filter { $0.element.fireAtMs <= target }
                guard let earliest = due.min(by: { $0.element.fireAtMs < $1.element.fireAtMs }) else {
                    return nil
                }
                scheduled.remove(at: earliest.offset)
                return earliest.element
            }
            guard let entry = next else { break }
            if entry.claimFire() {
                entry.work()
            }
        }
    }
}

private final class TestVoiceEngineHandle: VoiceAudioEngineHandle, @unchecked Sendable {
    private let lock = NSLock()
    private var _stopped = false
    let onPCM: @Sendable (UnsafeBufferPointer<Int16>) -> Void
    private var notify: (@Sendable () -> Void)?

    func observeInputChanges(_ notify: @escaping @Sendable () -> Void) { lock.withLock { self.notify = notify } }
    func changeRoute() { lock.withLock { notify }?() }

    init(onPCM: @escaping @Sendable (UnsafeBufferPointer<Int16>) -> Void) {
        self.onPCM = onPCM
    }

    var stopped: Bool {
        lock.withLock { _stopped }
    }

    func stop() {
        lock.withLock { _stopped = true }
    }
}

private final class TestVoiceFallbackBackend: VoiceCaptureBackend, @unchecked Sendable {
    private let lock = NSLock()
    let supportsVoiceProcessingFallback: Bool
    private var _handles: [TestVoiceEngineHandle] = []
    private var _flags: [Bool] = []

    private let startupPCM: [Int16]
    var beforeReturn: (@Sendable () throws -> Void)?

    init(supportsFallback: Bool, startupPCM: [Int16] = []) {
        self.startupPCM = startupPCM
        self.supportsVoiceProcessingFallback = supportsFallback
    }

    var handles: [TestVoiceEngineHandle] {
        lock.withLock { _handles }
    }

    var startVoiceProcessingFlags: [Bool] {
        lock.withLock { _flags }
    }

    var permission: PermissionState = .granted
    func microphonePermissionState() -> PermissionState { permission }

    func startAudioEngine(onPCM: @escaping @Sendable (UnsafeBufferPointer<Int16>) -> Void) throws -> any VoiceAudioEngineHandle {
        try startAudioEngine(voiceProcessing: true, onPCM: onPCM)
    }

    func startAudioEngine(
        voiceProcessing: Bool,
        onPCM: @escaping @Sendable (UnsafeBufferPointer<Int16>) -> Void
    ) throws -> any VoiceAudioEngineHandle {
        let handle = TestVoiceEngineHandle(onPCM: onPCM)
        lock.withLock {
            _handles.append(handle)
            _flags.append(voiceProcessing)
        }
        if !startupPCM.isEmpty { startupPCM.withUnsafeBufferPointer(onPCM) }
        try beforeReturn?()
        return handle
    }

    func pushPCM(_ samples: [Int16]) {
        guard let latest = handles.last, !latest.stopped else { return }
        samples.withUnsafeBufferPointer { latest.onPCM($0) }
    }
}
