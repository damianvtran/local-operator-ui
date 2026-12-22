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
        #expect(row.showsWaveform)
        try await cue(.verifying)
        #expect(!row.showsWaveform)
        try await cue(.listening, "try_again") // Verification alone does not imply an attempted command either.
        #expect(row.showsWaveform)
        try await cue(.listening)
        #expect(row.showsWaveform)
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
        let app = CompanionAppDelegate(options: CompanionLaunchOptions(disableHotkey: true, isHeadless: true),
                                       voiceManager: VoiceCaptureManager(coordinator: coordinator))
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

    @Test("A route rebuild preserves offsets, ignores retired notifications, and cannot reopen a stopped mic")
    func routeRebuildKeepsStream() async throws {
        let clock = TestVoiceClock()
        let backend = TestVoiceFallbackBackend(supportsFallback: true)
        let coordinator = VoiceCaptureCoordinator(backend: backend, clock: clock)
        let stream = try coordinator.openVoiceStream(bindingId: "synthetic-route")
        let pcm = (0..<640).map { Int16(sin(2 * .pi * 440 * Double($0) / 16_000) * 8_000) }
        backend.pushPCM(pcm)
        let original = try #require(backend.handles.first)
        original.changeRoute()
        original.changeRoute() // already queued before detachment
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
        let backend = TestVoiceFallbackBackend(supportsFallback: true)
        let coordinator = VoiceCaptureCoordinator(backend: backend, clock: TestVoiceClock())
        let failures = TestAtomicCounter()
        coordinator.setCallbacks(onSpeechStateChanged: { _ in }, onBargeIn: {}, onUtterance: { _ in },
                                 onInputFailure: { _, _ in failures.increment() })
        try coordinator.enable(bindingId: "route-stop")
        backend.beforeReturn = { [weak coordinator] in coordinator?.disable(discardStream: true) }
        backend.handles.first?.changeRoute()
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
        #expect(verifying.applied && row.currentLiveCueForTesting == .verifying && !row.showsWaveform)
        let disableToggle = try await app.handleVoiceToggle(
            context: context,
            params: VoiceToggleParams(enabled: false, bindingId: nextId.bindingId, voiceCapture: nextId)
        )
        #expect(disableToggle.enabled == false && row.currentLiveCueForTesting == nil)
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
