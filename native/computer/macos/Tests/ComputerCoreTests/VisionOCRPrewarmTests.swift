import CoreGraphics
import Foundation
import Testing
@testable import LocalOperatorComputer

@Suite("Vision OCR prewarm")
struct VisionOCRPrewarmTests {
    @Test("Warm-up synthetic frame is a 200x60 bitmap Vision can consume")
    func warmUpImageBuilds() throws {
        let image = try #require(VisionOCREngine.makeWarmUpImage())
        #expect(image.width == 200)
        #expect(image.height == 60)
    }

    @Test("warmUp is once-per-process and never throws: a repeat call returns promptly")
    func warmUpRunsOnce() async {
        // First call may pay the real one-time Vision model compile in this test process.
        await VisionOCREngine.warmUp()
        let started = ContinuousClock.now
        await VisionOCREngine.warmUp()
        let elapsed = started.duration(to: .now)
        #expect(elapsed < .seconds(1), "repeat warmUp() did work again: \(elapsed)")
    }
}
