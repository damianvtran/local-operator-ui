import Foundation

/// Thread-safe, bounded monotonic ring buffer backing `POST /direct/events`.
///
/// Replaces `DistributedNotificationCenter` broadcasts so user prompts, base64 WAV
/// audio, cancel signals, shortcut test deliveries, and TCC restart requests travel
/// exclusively over the authenticated `direct_ui` loopback control channel.
public final class DirectEventQueue: @unchecked Sendable {
    private let lock = NSLock()
    private let maxCapacity: Int
    private var nextSeq: Int = 1
    private var latestSeqValue: Int = 0
    private var events: [DirectEvent] = []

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
        timestamp: Double = Date().timeIntervalSince1970
    ) -> DirectEvent {
        lock.lock()
        defer { lock.unlock() }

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
            timestamp: timestamp
        )
        events.append(event)
        if events.count > maxCapacity {
            events.removeFirst(events.count - maxCapacity)
        }
        return event
    }

    /// Prunes acknowledged events (`seq <= ackSeq`) and returns events with `seq > afterSeq`.
    public func poll(afterSeq: Int, ackSeq: Int) -> DirectEventsResult {
        lock.lock()
        defer { lock.unlock() }

        if ackSeq > 0 {
            events.removeAll { $0.seq <= ackSeq }
        }
        let filtered = afterSeq > 0 ? events.filter { $0.seq > afterSeq } : events
        return DirectEventsResult(events: filtered, latestSeq: latestSeqValue)
    }

    public var latestSeq: Int {
        lock.lock()
        defer { lock.unlock() }
        return latestSeqValue
    }

    public var bufferedCount: Int {
        lock.lock()
        defer { lock.unlock() }
        return events.count
    }
}
