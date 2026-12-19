import Foundation
import Photos

nonisolated enum PhotoSaveError: LocalizedError, Sendable {
    case denied
    case unsupported(ResourceKind)
    case failed(String)

    var errorDescription: String? {
        switch self {
        case .denied: "没有相册写入权限，请在系统设置中允许 hawk 添加照片和视频"
        case .unsupported(let kind): "\(kind.displayName)不能保存到系统相册，可使用分享导出原文件"
        case .failed(let message): message
        }
    }
}

nonisolated enum PhotoSaver {
    static func save(_ fileURL: URL, resourceKind: ResourceKind) async throws {
        guard resourceKind == .image || resourceKind == .video else {
            throw PhotoSaveError.unsupported(resourceKind)
        }
        let current = PHPhotoLibrary.authorizationStatus(for: .addOnly)
        let status: PHAuthorizationStatus
        if current == .notDetermined {
            status = await PHPhotoLibrary.requestAuthorization(for: .addOnly)
        } else {
            status = current
        }
        guard status == .authorized || status == .limited else {
            throw PhotoSaveError.denied
        }
        let videoCreation = VideoCreationStatus()
        do {
            try await PHPhotoLibrary.shared().performChanges {
                switch resourceKind {
                case .image:
                    let request = PHAssetCreationRequest.forAsset()
                    request.addResource(with: .photo, fileURL: fileURL, options: nil)
                case .video:
                    if PHAssetChangeRequest.creationRequestForAssetFromVideo(atFileURL: fileURL)
                        == nil
                    {
                        videoCreation.recordFailure()
                    }
                default:
                    break
                }
            }
        } catch {
            throw PhotoSaveError.failed(error.localizedDescription)
        }
        if videoCreation.hasFailed {
            throw PhotoSaveError.failed("系统无法识别此视频，未保存到相册")
        }
    }
}

/// Photos change block 不能抛出；把 nil creation request 带回 await 之后转为失败。
nonisolated private final class VideoCreationStatus: @unchecked Sendable {
    private let lock = NSLock()
    private var failed = false

    func recordFailure() {
        lock.lock()
        failed = true
        lock.unlock()
    }

    var hasFailed: Bool {
        lock.lock()
        defer { lock.unlock() }
        return failed
    }
}
