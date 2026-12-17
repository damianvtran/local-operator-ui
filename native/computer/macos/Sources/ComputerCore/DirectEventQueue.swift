import Foundation

/// Thread-safe, bounded monotonic ring buffer backing `POST /direct/events` with
/// instant `< 1 ms` long-poll wakeup via `NSCondition`.
///
/// Replaces `DistributedNotificationCenter` broadcasts so user prompts, base64 WAV
/// audio, voice onset hints, cancel signals, shortcut test deliveries, and TCC restart
/// requests travel exclusively over the authenticated `direct_ui` loopback control channel.
public final class DirectEventQueue: @unchecked Sendable {
    private let condition = NSCondition()
    private let maxCapacity: Int
    private var nextSeq: Int = 1
    private var latestSeqValue: Int = 0
    private var events: [DirectEvent] = []
    /// Monotonic uptime recorded when each event was enqueued (used to report true `queue_wait_ms`).
    private var enqueueUptimesBySeq: [Int: TimeInterval] = [:]
    private var isShutdown = false

    public init(maxCapacity: Int = 256) {
        self.maxCapacity = max(16, maxCapacity)
    }

    @discardableResult
    public func enqueue(
        kind: DirectEventKind,
        requestId: String? = nil,
        bindingId: String? = nil,
        text: String? = nil,
        audioB64: String? = nil,
        sampleRate: Int? = nil,
        reason: String? = nil,
        shortcut: String? = nil,
        deliveryCount: Int? = nil,
        timestamp: Double = Date().timeIntervalSince1970,
        voiceMetrics: VoiceLatencyMetrics? = nil,
        enabled: Bool? = nil,
        voiceCapture: VoiceCaptureID? = nil
    ) -> DirectEvent {
        let nowUptime = ProcessInfo.processInfo.systemUptime
        condition.lock()
        defer { condition.unlock() }

        let seq = nextSeq
        nextSeq += 1
        latestSeqValue = seq

        let event = DirectEvent(
            seq: seq,
            kind: kind,
            requestId: requestId,
            bindingId: bindingId,
            text: text,
            audioB64: audioB64,
            sampleRate: sampleRate,
            reason: reason,
            shortcut: shortcut,
            deliveryCount: deliveryCount,
            timestamp: timestamp,
            voiceMetrics: voiceMetrics,
            enabled: enabled,
            voiceCapture: voiceCapture
        )
        events.append(event)
        enqueueUptimesBySeq[seq] = nowUptime
        if events.count > maxCapacity {
            let dropCount = events.count - maxCapacity
            for idx in 0..<dropCount {
                enqueueUptimesBySeq.removeValue(forKey: events[idx].seq)
            }
            events.removeFirst(dropCount)
        }
        // Wake all long-poll waiters immediately on arrival (< 1 ms latency).
        condition.broadcast()
        return event
    }

    /// Prunes acknowledged events (`seq <= ackSeq`) and returns events with `seq > afterSeq` immediately.
    public func poll(afterSeq: Int, ackSeq: Int) -> DirectEventsResult {
        waitForEvents(afterSeq: afterSeq, ackSeq: ackSeq, waitMs: 0)
    }

    /// Prunes acknowledged events (`seq <= ackSeq`) and returns events with `seq > afterSeq`.
    ///
    /// When `waitMs > 0` (clamped to `0...30_000`) and no new events are currently buffered,
    /// blocks the caller thread on `NSCondition.wait(until:)` and returns the instant an event
    /// is enqueued, `shutdown()` is called, or the deadline expires.
    public func waitForEvents(afterSeq: Int, ackSeq: Int = 0, waitMs: Int) -> DirectEventsResult {
        let clampedWaitMs = max(0, min(ComputerProtocol.maxDirectEventsWaitMs, waitMs))

        condition.lock()
        defer { condition.unlock() }

        if ackSeq > 0 {
            pruneAckedLocked(ackSeq: ackSeq)
        }

        let initial = filterEventsLocked(afterSeq: afterSeq)
        if !initial.isEmpty || clampedWaitMs == 0 || isShutdown {
            return DirectEventsResult(events: stampQueueWaitLocked(initial), latestSeq: latestSeqValue)
        }

        let deadline = Date(timeIntervalSinceNow: Double(clampedWaitMs) / 1000.0)
        while !isShutdown {
            let matched = filterEventsLocked(afterSeq: afterSeq)
            if !matched.isEmpty {
                return DirectEventsResult(events: stampQueueWaitLocked(matched), latestSeq: latestSeqValue)
            }
            if Date() >= deadline {
                break
            }
            if !condition.wait(until: deadline) {
                break
            }
        }

        let finalMatched = filterEventsLocked(afterSeq: afterSeq)
        return DirectEventsResult(events: stampQueueWaitLocked(finalMatched), latestSeq: latestSeqValue)
    }

    /// Signals shutdown so any in-flight `waitForEvents` long-poll threads unblock immediately.
    public func shutdown() {
        condition.lock()
        isShutdown = true
        condition.broadcast()
        condition.unlock()
    }

    public var latestSeq: Int {
        condition.lock()
        defer { condition.unlock() }
        return latestSeqValue
    }

    public var bufferedCount: Int {
        condition.lock()
        defer { condition.unlock() }
        return events.count
    }

    // MARK: - Private Locked Helpers

    private func pruneAckedLocked(ackSeq: Int) {
        events.removeAll { event in
            if event.seq <= ackSeq {
                enqueueUptimesBySeq.removeValue(forKey: event.seq)
                return true
            }
            return false
        }
    }

    private func filterEventsLocked(afterSeq: Int) -> [DirectEvent] {
        afterSeq > 0 ? events.filter { $0.seq > afterSeq } : events
    }

    /// Attaches true queue residence time (`queue_wait_ms`) on delivery when `voiceMetrics` is present
    /// and `queueWaitMs` was not already pre-populated by the producer.
    private func stampQueueWaitLocked(_ matched: [DirectEvent]) -> [DirectEvent] {
        guard matched.contains(where: { $0.voiceMetrics != nil && $0.voiceMetrics?.queueWaitMs == nil }) else {
            return matched
        }
        let deliveryUptime = ProcessInfo.processInfo.systemUptime
        return matched.map { event in
            guard let metrics = event.voiceMetrics, metrics.queueWaitMs == nil else {
                return event
            }
            let waitMs: Double
            if let enqueuedAt = enqueueUptimesBySeq[event.seq] {
                waitMs = max(0.0, (deliveryUptime - enqueuedAt) * 1000.0)
            } else {
                waitMs = 0.0
            }
            return event.withVoiceMetrics(metrics.withQueueWaitMs(waitMs))
        }
    }
}
