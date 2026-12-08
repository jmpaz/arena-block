import XCTest
import AVFoundation
import CoreVideo
@testable import CaptureCore

final class VideoHeldTailTests: XCTestCase {
    func testVariableFrameRateExportPreservesHeldFinalFrame() async throws {
        let directory = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: directory) }
        let file = directory.appendingPathComponent("held-tail.mp4")
        let writer = try AVAssetWriter(outputURL: file, fileType: .mp4)
        let input = AVAssetWriterInput(mediaType: .video, outputSettings: [AVVideoCodecKey: AVVideoCodecType.h264, AVVideoWidthKey: 64, AVVideoHeightKey: 64])
        let adaptor = AVAssetWriterInputPixelBufferAdaptor(assetWriterInput: input, sourcePixelBufferAttributes: [kCVPixelBufferPixelFormatTypeKey as String: kCVPixelFormatType_32ARGB, kCVPixelBufferWidthKey as String: 64, kCVPixelBufferHeightKey as String: 64])
        writer.add(input)
        XCTAssertTrue(writer.startWriting())
        writer.startSession(atSourceTime: .zero)
        var pixel: CVPixelBuffer?
        XCTAssertEqual(CVPixelBufferCreate(kCFAllocatorDefault, 64, 64, kCVPixelFormatType_32ARGB, nil, &pixel), kCVReturnSuccess)
        let buffer = try XCTUnwrap(pixel)
        CVPixelBufferLockBaseAddress(buffer, [])
        memset(CVPixelBufferGetBaseAddress(buffer), 127, CVPixelBufferGetDataSize(buffer))
        CVPixelBufferUnlockBaseAddress(buffer, [])
        for milliseconds in [0, 40, 80, 120, 160, 200, 240, 280, 320, 1000] {
            let deadline = Date().addingTimeInterval(10)
            while !input.isReadyForMoreMediaData {
                guard writer.status == .writing, Date() < deadline else { throw CaptureError.message("Fixture encoder stopped") }
                try await Task.sleep(for: .milliseconds(10))
            }
            XCTAssertTrue(adaptor.append(buffer, withPresentationTime: CMTime(value: Int64(milliseconds), timescale: 1000)))
        }
        writer.endSession(atSourceTime: CMTime(value: 3, timescale: 1))
        input.markAsFinished()
        await writer.finishWriting()
        XCTAssertEqual(writer.status, .completed)
        let source = try await NativeMediaRenderer.inspect(ref: "0.0", kind: "video", file: file)
        XCTAssertEqual(source.duration, 3, accuracy: 0.01)
        let recipe = NativeMediaRecipe(kind: "video", width: 64, height: 64, tiles: [.init(ref: "0.0", rect: CGRect(x: 0, y: 0, width: 64, height: 64))], duration: source.duration, fps: 30, maximumBytes: 1024 * 1024)
        let assets = ["0.0": source]
        XCTAssertNotNil(try NativeMediaRenderer.passthroughSource(recipe: recipe, assets: assets))
        var changed = recipe
        changed.tiles.append(changed.tiles[0])
        XCTAssertNil(try NativeMediaRenderer.passthroughSource(recipe: changed, assets: assets), "Mosaics must render")
        changed = recipe
        changed.tiles[0].rect = CGRect(x: 1, y: 0, width: 63, height: 64)
        XCTAssertNil(try NativeMediaRenderer.passthroughSource(recipe: changed, assets: assets), "Crops must render")
        changed = recipe
        changed.duration += 1
        XCTAssertNil(try NativeMediaRenderer.passthroughSource(recipe: changed, assets: assets), "Loops must render")
        changed = recipe
        changed.audioRefs = ["0.0"]
        XCTAssertNil(try NativeMediaRenderer.passthroughSource(recipe: changed, assets: assets), "Missing selected audio must not pass")
        var audible = source
        audible.hasAudio = true
        XCTAssertNil(try NativeMediaRenderer.passthroughSource(recipe: recipe, assets: ["0.0": audible]), "Muted output must render")
        changed = recipe
        changed.width = 128
        changed.tiles[0].rect = CGRect(x: 0, y: 0, width: 128, height: 64)
        XCTAssertNil(try NativeMediaRenderer.passthroughSource(recipe: changed, assets: assets), "Changed aspect ratio must render")
        let result = try await NativeMediaRenderer.render(recipe: recipe, media: [source], directory: directory)
        let output = try await NativeMediaRenderer.inspect(ref: "output", kind: "video", file: result.fileURL)
        XCTAssertEqual(output.duration, 3, accuracy: 1 / 30)
        let tracks = try await AVURLAsset(url: result.fileURL).loadTracks(withMediaType: .video)
        let track = try XCTUnwrap(tracks.first)
        let range = try await track.load(.timeRange)
        XCTAssertEqual(range.duration.seconds, 3, accuracy: 1 / 30)
        let generator = AVAssetImageGenerator(asset: AVURLAsset(url: result.fileURL))
        generator.requestedTimeToleranceBefore = .zero
        generator.requestedTimeToleranceAfter = .zero
        _ = try generator.copyCGImage(at: CMTime(seconds: 2.8, preferredTimescale: 600), actualTime: nil)
        XCTAssertFalse(output.hasAudio)
    }
}
