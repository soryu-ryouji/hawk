import ImageIO
import UIKit
import UniformTypeIdentifiers

nonisolated enum ImportImageLoader {
    final class Loaded: Identifiable, Sendable {
        let id = UUID()
        let fileURL: URL
        let filename: String
        let thumbnail: UIImage

        fileprivate init(fileURL: URL, filename: String, thumbnail: UIImage) {
            self.fileURL = fileURL
            self.filename = filename
            self.thumbnail = thumbnail
        }

        deinit {
            try? FileManager.default.removeItem(at: fileURL.deletingLastPathComponent())
        }
    }

    @MainActor
    static func load(from provider: NSItemProvider, maxPixelSize: Int?) async throws -> Loaded {
        guard
            let type = provider.registeredTypeIdentifiers.first(where: {
                UTType($0)?.conforms(to: .image) == true
            })
        else { throw PhotoImportError("不支持的图片类型") }

        // 系统文件只在回调期间有效，不能把原 URL 传给异步上传任务。
        let source: URL = try await withCheckedThrowingContinuation { continuation in
            provider.loadFileRepresentation(forTypeIdentifier: type) { url, error in
                guard let url else {
                    continuation.resume(throwing: error ?? PhotoImportError("图片内容为空"))
                    return
                }
                let dir = FileManager.default.temporaryDirectory
                    .appendingPathComponent("hawk-import-\(UUID().uuidString)", isDirectory: true)
                do {
                    try FileManager.default.createDirectory(
                        at: dir, withIntermediateDirectories: false)
                    let copy = dir.appendingPathComponent(url.lastPathComponent)
                    try FileManager.default.copyItem(at: url, to: copy)
                    continuation.resume(returning: copy)
                } catch {
                    try? FileManager.default.removeItem(at: dir)
                    continuation.resume(throwing: error)
                }
            }
        }
        do {
            return try await prepare(source, maxPixelSize: maxPixelSize)
        } catch {
            try? FileManager.default.removeItem(at: source.deletingLastPathComponent())
            throw error
        }
    }

    @concurrent
    private static func prepare(_ url: URL, maxPixelSize: Int?) async throws -> Loaded {
        try Task.checkCancellation()
        return try autoreleasepool {
            guard let source = CGImageSourceCreateWithURL(url as CFURL, nil),
                let identifier = CGImageSourceGetType(source),
                let type = UTType(identifier as String),
                let thumbnail = image(source, maxPixelSize: 480)
            else { throw PhotoImportError("图片无法读取：\(url.lastPathComponent)") }

            var file = url
            var filename = url.lastPathComponent
            if type.conforms(to: .heic) || type.conforms(to: .heif) {
                // 主 App 不限制长边；分享扩展单独限制转码时的位图内存。
                file = url.deletingLastPathComponent().appendingPathComponent(
                    "\(UUID().uuidString).png")
                filename = url.deletingPathExtension().lastPathComponent + ".png"
                guard let bitmap = image(source, maxPixelSize: maxPixelSize),
                    let destination = CGImageDestinationCreateWithURL(
                        file as CFURL, UTType.png.identifier as CFString, 1, nil)
                else { throw PhotoImportError("图片无法解码：\(filename)") }
                CGImageDestinationAddImage(destination, bitmap, nil)
                guard CGImageDestinationFinalize(destination) else {
                    throw PhotoImportError("图片转码失败：\(filename)")
                }
                try? FileManager.default.removeItem(at: url)
            } else if UTType(filenameExtension: url.pathExtension) != type,
                let ext = type.preferredFilenameExtension
            {
                filename = url.deletingPathExtension().lastPathComponent + "." + ext
            }
            return Loaded(fileURL: file, filename: filename, thumbnail: UIImage(cgImage: thumbnail))
        }
    }

    private static func image(_ source: CGImageSource, maxPixelSize: Int?) -> CGImage? {
        var options: [CFString: Any] = [
            kCGImageSourceCreateThumbnailFromImageAlways: true,
            kCGImageSourceCreateThumbnailWithTransform: true,
        ]
        if let maxPixelSize { options[kCGImageSourceThumbnailMaxPixelSize] = maxPixelSize }
        return CGImageSourceCreateThumbnailAtIndex(source, 0, options as CFDictionary)
    }
}
