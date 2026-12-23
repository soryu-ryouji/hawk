import Foundation
import Observation

@MainActor
@Observable
final class PhotoImportModel {
    static let maxImages = 20
    typealias Upload = @MainActor (ImportImageLoader.Loaded, ImportDestination) async throws -> Bool

    enum Phase: Equatable {
        case preparing
        case ready
        case uploading
        case finished
        case failed(String)
    }

    private(set) var phase: Phase = .preparing
    private(set) var images: [ImportImageLoader.Loaded] = []
    private(set) var saved = 0
    private(set) var skipped = 0
    var completed: Int { saved + skipped }
    var destination: ImportDestination

    init(destination: ImportDestination = ImportDestination()) {
        self.destination = destination
    }

    func prepare(providers: [NSItemProvider], maxPixelSize: Int? = nil) async {
        guard phase == .preparing else { return }
        guard (1...Self.maxImages).contains(providers.count) else {
            phase = .failed("请选择 1 至 \(Self.maxImages) 张图片")
            return
        }
        do {
            var loaded: [ImportImageLoader.Loaded] = []
            for provider in providers {
                try Task.checkCancellation()
                let image = try await ImportImageLoader.load(
                    from: provider, maxPixelSize: maxPixelSize)
                loaded.append(image)
            }
            try Task.checkCancellation()
            images = loaded
            phase = .ready
        } catch {
            if !Task.isCancelled { phase = .failed(error.localizedDescription) }
        }
    }

    /// 失败后从未确认的第一张继续，避免重传成功项、重复计算跳过数。
    func upload(using uploadImage: Upload) async {
        guard !images.isEmpty, phase != .uploading, completed < images.count else { return }
        phase = .uploading
        let target = destination
        while completed < images.count {
            let image = images[completed]
            do {
                try Task.checkCancellation()
                let duplicate = try await uploadImage(image, target)
                if duplicate { skipped += 1 } else { saved += 1 }
            } catch {
                if !Task.isCancelled {
                    phase = .failed("\(image.filename)：\(error.localizedDescription)")
                }
                return
            }
        }
        phase = .finished
        discardImages()
    }

    func discardImages() {
        images.removeAll()
    }
}
