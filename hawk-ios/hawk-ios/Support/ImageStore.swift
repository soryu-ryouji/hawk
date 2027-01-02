import CryptoKit
import Foundation
import UIKit

/// 共享在途下载的订阅集合：只有最后一个订阅者离开时，调用方才应取消底层请求。
nonisolated struct InFlightSubscribers {
    private var tokens: Set<UUID> = []

    var count: Int { tokens.count }

    func contains(_ token: UUID) -> Bool {
        tokens.contains(token)
    }

    @discardableResult
    mutating func subscribe(_ token: UUID = UUID()) -> UUID {
        tokens.insert(token)
        return token
    }

    /// 移除订阅；返回 true 表示这是最后一个订阅者。
    mutating func unsubscribe(_ token: UUID) -> Bool {
        guard tokens.remove(token) != nil else { return false }
        return tokens.isEmpty
    }
}

/// 缩略图与原图的下载/解码缓存。内容寻址的缩略图可长期缓存，原图按降采样尺寸缓存。
@MainActor
final class ImageStore {
    static let shared = ImageStore()

    /// 缩略图（512/1024）与原图（更大降采样尺寸）的分界；nonisolated 以便纯策略单测。
    private nonisolated static var thumbnailMaxPixelSize: Int { 1024 }

    /// 同一次在途下载的登记：订阅数归零时真正取消共享任务。
    private struct Download {
        let id: UUID
        let task: Task<UIImage, Error>
        var subscribers = InFlightSubscribers()
    }

    private let thumbnails = NSCache<NSString, UIImage>()
    private let originals = NSCache<NSString, UIImage>()
    private var inflight: [String: Download] = [:]
    private var sessions: [String: URLSession] = [:]

    private init() {
        thumbnails.countLimit = 400
        thumbnails.totalCostLimit = 180 * 1024 * 1024
        originals.countLimit = 24
        originals.totalCostLimit = 320 * 1024 * 1024
    }

    private func image(
        for url: URL, maxPixelSize: Int, cache: NSCache<NSString, UIImage>, sessionToken: String,
        mediaRevision: Int, ignoringCache: Bool
    ) async throws -> UIImage {
        // AccessKey 只参与命名空间散列，不以明文写入缓存 key 或磁盘路径。
        let namespace = Self.cacheNamespace(for: sessionToken)
        let cacheKey =
            Self.cacheKey(
                for: url, maxPixelSize: maxPixelSize, mediaRevision: mediaRevision,
                sessionToken: sessionToken) as NSString
        if let cached = cache.object(forKey: cacheKey) {
            return cached
        }
        if Task.isCancelled { throw CancellationError() }
        // 重试（ignoringCache）使用独立在途登记，不能复用旧的失败下载。
        let key = "\(cacheKey)#\(ignoringCache)"
        let subscriber = UUID()
        let download: Download
        if var existing = inflight[key] {
            existing.subscribers.subscribe(subscriber)
            inflight[key] = existing
            download = existing
        } else {
            let id = UUID()
            let task = makeDownloadTask(
                url: url, maxPixelSize: maxPixelSize, sessionToken: sessionToken,
                namespace: namespace, mediaRevision: mediaRevision, ignoringCache: ignoringCache)
            var created = Download(id: id, task: task, subscribers: InFlightSubscribers())
            created.subscribers.subscribe(subscriber)
            inflight[key] = created
            download = created
            // 下载结束立即撤销在途登记，之后到来的请求不会加入已经完成的旧任务。
            Task { @MainActor [weak self] in
                _ = try? await task.value
                self?.removeDownload(key: key, id: id)
            }
        }

        let task = download.task
        do {
            // 订阅者取消只释放自己的订阅；最后一个订阅者离开时共享任务被取消，URLSessionTask 随之取消。
            let image = try await withTaskCancellationHandler {
                try await task.value
            } onCancel: { [weak self] in
                Task { @MainActor in
                    self?.releaseSubscription(key: key, subscriber: subscriber)
                }
            }
            releaseSubscription(key: key, subscriber: subscriber)
            if Task.isCancelled { throw CancellationError() }
            cache.setObject(image, forKey: cacheKey, cost: Self.cost(of: image))
            return image
        } catch {
            releaseSubscription(key: key, subscriber: subscriber)
            if Task.isCancelled || error is CancellationError {
                throw CancellationError()
            }
            throw error
        }
    }

    /// 新入库素材的缩略图可能短暂 404，最多尝试三次；原图 404 表示源文件缺失，不自动重试。
    /// 仅重试暂时性失败，第二轮起绕过 URLCache；主动取消直接结束，不显示错误也不重试。
    /// 退避等待发生在在途登记撤销之后，不占用下载资源。
    func loadWithRetry(
        for url: URL, maxPixelSize: Int, sessionToken: String = "", mediaRevision: Int = 0,
        ignoringCache: Bool = false
    ) async throws -> UIImage {
        var lastError: Error?
        for attempt in 0..<3 {
            if Task.isCancelled { throw CancellationError() }
            let isThumbnail = maxPixelSize <= Self.thumbnailMaxPixelSize
            do {
                // 缩略图（512/1024）与原图（按降采样尺寸）分缓存；缓存 key 同时包含档位与媒体版本。
                let cache = isThumbnail ? thumbnails : originals
                return try await image(
                    for: url, maxPixelSize: maxPixelSize, cache: cache, sessionToken: sessionToken,
                    mediaRevision: mediaRevision, ignoringCache: ignoringCache || attempt > 0)
            } catch is CancellationError {
                throw CancellationError()
            } catch let error as APIError {
                if Task.isCancelled { throw CancellationError() }
                lastError = error
                guard Self.shouldRetry(error, maxPixelSize: maxPixelSize), attempt < 2 else {
                    throw error
                }
            } catch {
                if Task.isCancelled { throw CancellationError() }
                throw error
            }
            do {
                try await Task.sleep(nanoseconds: 1_500_000_000)
            } catch {
                throw CancellationError()
            }
        }
        throw lastError ?? APIError(code: "INTERNAL", message: "图片加载失败", status: 0)
    }

    private func session(for namespace: String) -> URLSession {
        if let existing = sessions[namespace] { return existing }
        let configuration = URLSessionConfiguration.default
        // 每个凭证使用独立的 URLSession 与磁盘目录；旧凭证的在途响应不会污染新连接。
        configuration.urlCache = URLCache(
            memoryCapacity: 64 * 1024 * 1024, diskCapacity: 512 * 1024 * 1024,
            diskPath: "hawk-images-\(namespace)")
        configuration.requestCachePolicy = .useProtocolCachePolicy
        configuration.timeoutIntervalForRequest = 60
        configuration.waitsForConnectivity = false
        let session = URLSession(configuration: configuration)
        sessions[namespace] = session
        return session
    }

    private func makeDownloadTask(
        url: URL, maxPixelSize: Int, sessionToken: String, namespace: String,
        mediaRevision: Int, ignoringCache: Bool
    ) -> Task<UIImage, Error> {
        let downloads = session(for: namespace)
        return Task<UIImage, Error> {
            do {
                var request = URLRequest(url: url)
                if mediaRevision > 0 || ignoringCache {
                    // 内容更新与重试必须真正访问服务端，不能复用旧的失败或成功响应。
                    request.cachePolicy = .reloadIgnoringLocalCacheData
                }
                request.setValue("image/*", forHTTPHeaderField: "Accept")
                APIClient.authorize(&request, credential: sessionToken)
                // 并发 URLSession API 感知任务取消：共享任务取消即取消底层 URLSessionTask。
                let (data, response) = try await downloads.data(for: request)
                guard let http = response as? HTTPURLResponse else {
                    throw APIError(code: "NETWORK", message: "图片服务响应无效", status: 0)
                }
                guard
                    http.statusCode == 200, http.value(forHTTPHeaderField: "Content-Range") == nil
                else {
                    let envelope = try? JSONDecoder().decode(MediaErrorEnvelope.self, from: data)
                    let payload = envelope?.error
                    throw APIError(
                        code: payload?.code ?? "HTTP_\(http.statusCode)",
                        message: payload?.message ?? Self.httpErrorMessage(status: http.statusCode),
                        status: http.statusCode)
                }
                guard
                    let image = Self.downsample(data, maxPixelSize: maxPixelSize)
                        ?? UIImage(data: data)
                else {
                    throw APIError(code: "DECODE", message: "图片格式无法解码", status: 200)
                }
                return image
            } catch let error as APIError {
                throw error
            } catch let error as URLError {
                if error.code == .cancelled { throw CancellationError() }
                throw APIError(
                    code: "NETWORK", message: APIClient.networkMessage(for: error), status: 0)
            } catch is CancellationError {
                throw CancellationError()
            } catch {
                if Task.isCancelled { throw CancellationError() }
                throw APIError(code: "NETWORK", message: "图片下载失败，请稍后重试", status: 0)
            }
        }
    }

    /// 下载正常结束（成功或失败）后撤销在途登记；只移除同一次下载，不误删后续新登记。
    private func removeDownload(key: String, id: UUID) {
        guard inflight[key]?.id == id else { return }
        inflight.removeValue(forKey: key)
    }

    /// 释放一个订阅；最后一个订阅者离开时撤销登记并取消共享任务。
    private func releaseSubscription(key: String, subscriber: UUID) {
        guard var current = inflight[key], current.subscribers.contains(subscriber) else {
            return
        }
        if current.subscribers.unsubscribe(subscriber) {
            inflight.removeValue(forKey: key)
            current.task.cancel()
        } else {
            // 还有其它订阅者：写回减少后的订阅集合，最后一个离开时才能正确取消。
            inflight[key] = current
        }
    }

    /// 缓存 key：凭证命名空间 + URL（含条目 ID 与缩略图档位）+ 降采样尺寸 + 媒体版本。
    nonisolated static func cacheKey(
        for url: URL, maxPixelSize: Int, mediaRevision: Int, sessionToken: String
    ) -> String {
        let namespace = cacheNamespace(for: sessionToken)
        return "\(namespace)#\(url.absoluteString)#\(maxPixelSize)#\(mediaRevision)"
    }

    /// 仅重试暂时性失败：缩略图 404 可能是后台仍在生成，自动重试（共最多三次尝试）；
    /// 原图（maxPixelSize > 1024）404 代表源文件缺失，直接失败不重试。
    nonisolated static func shouldRetry(_ error: APIError, maxPixelSize: Int) -> Bool {
        if error.status == 404 { return maxPixelSize <= Self.thumbnailMaxPixelSize }
        return error.isOffline || error.status == 408 || error.status == 429 || error.status >= 500
    }

    private nonisolated static func cacheNamespace(for credential: String) -> String {
        guard !credential.isEmpty else { return "public" }
        return SHA256.hash(data: Data(credential.utf8)).prefix(8).map { String(format: "%02x", $0) }
            .joined()
    }

    private nonisolated static func httpErrorMessage(status: Int) -> String {
        switch status {
        case 401: "访问凭证已失效，请重新连接素材库"
        case 403: "内容尚未解锁或当前凭证无权访问"
        case 404: "图片尚未生成或源文件不存在"
        default: "图片加载失败（HTTP \(status)）"
        }
    }

    private nonisolated static func cost(of image: UIImage) -> Int {
        guard let cgImage = image.cgImage else { return 0 }
        return cgImage.bytesPerRow * cgImage.height
    }

    nonisolated private static func downsample(_ data: Data, maxPixelSize: Int) -> UIImage? {
        guard let source = CGImageSourceCreateWithData(data as CFData, nil) else {
            return nil
        }
        let options: [CFString: Any] = [
            kCGImageSourceCreateThumbnailFromImageAlways: true,
            kCGImageSourceCreateThumbnailWithTransform: true,
            kCGImageSourceShouldCacheImmediately: false,
            kCGImageSourceThumbnailMaxPixelSize: maxPixelSize,
        ]
        guard let cgImage = CGImageSourceCreateThumbnailAtIndex(source, 0, options as CFDictionary)
        else {
            return nil
        }
        return UIImage(cgImage: cgImage)
    }
}

nonisolated private struct MediaErrorEnvelope: Decodable {
    let error: MediaErrorPayload?
}

nonisolated private struct MediaErrorPayload: Decodable {
    let code: String?
    let message: String?
}
