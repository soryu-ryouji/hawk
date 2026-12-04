import CryptoKit
import Foundation
import UIKit

/// 缩略图与原图的下载/解码缓存。内容寻址的缩略图可长期缓存，原图按降采样尺寸缓存。
@MainActor
final class ImageStore {
    static let shared = ImageStore()

    private let thumbnails = NSCache<NSString, UIImage>()
    private let originals = NSCache<NSString, UIImage>()
    private var inflight: [String: Task<UIImage, Error>] = [:]
    private var sessions: [String: URLSession] = [:]

    private init() {
        thumbnails.countLimit = 400
        thumbnails.totalCostLimit = 180 * 1024 * 1024
        originals.countLimit = 24
        originals.totalCostLimit = 320 * 1024 * 1024
    }

    private func thumbnail(
        for url: URL, sessionToken: String, mediaRevision: Int, ignoringCache: Bool
    ) async throws -> UIImage {
        try await image(
            for: url, maxPixelSize: 1024, cache: thumbnails, sessionToken: sessionToken,
            mediaRevision: mediaRevision, ignoringCache: ignoringCache)
    }

    private func original(
        for url: URL, maxPixelSize: Int, sessionToken: String, mediaRevision: Int,
        ignoringCache: Bool
    ) async throws -> UIImage {
        try await image(
            for: url, maxPixelSize: maxPixelSize, cache: originals, sessionToken: sessionToken,
            mediaRevision: mediaRevision, ignoringCache: ignoringCache)
    }

    private func image(
        for url: URL, maxPixelSize: Int, cache: NSCache<NSString, UIImage>, sessionToken: String,
        mediaRevision: Int, ignoringCache: Bool
    ) async throws -> UIImage {
        // AccessKey 只参与命名空间散列，不以明文写入缓存 key 或磁盘路径。
        let namespace = Self.cacheNamespace(for: sessionToken)
        let cacheKey =
            "\(namespace)#\(url.absoluteString)#\(maxPixelSize)#\(mediaRevision)" as NSString
        if let cached = cache.object(forKey: cacheKey) {
            return cached
        }
        let key = "\(cacheKey)#\(ignoringCache)"
        if let existing = inflight[key] {
            return try await existing.value
        }

        let downloads = session(for: namespace)
        let task = Task<UIImage, Error> {
            do {
                var request = URLRequest(url: url)
                if mediaRevision > 0 || ignoringCache {
                    // 内容更新与重试必须真正访问服务端，不能复用旧的失败或成功响应。
                    request.cachePolicy = .reloadIgnoringLocalCacheData
                }
                request.setValue("image/*", forHTTPHeaderField: "Accept")
                APIClient.authorize(&request, credential: sessionToken)
                let (data, response) = try await downloads.data(for: request)
                guard let http = response as? HTTPURLResponse else {
                    throw APIError(code: "NETWORK", message: "图片服务响应无效", status: 0)
                }
                guard (200..<300).contains(http.statusCode) else {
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
            } catch {
                throw APIError(code: "NETWORK", message: "图片下载失败，请稍后重试", status: 0)
            }
        }
        inflight[key] = task
        defer { inflight.removeValue(forKey: key) }
        let image = try await task.value
        cache.setObject(image, forKey: cacheKey, cost: Self.cost(of: image))
        return image
    }

    /// 新入库素材的缩略图可能短暂 404。仅重试暂时性失败，第二轮起绕过 URLCache。
    func loadWithRetry(
        for url: URL, maxPixelSize: Int, sessionToken: String = "", mediaRevision: Int = 0,
        ignoringCache: Bool = false
    ) async throws -> UIImage {
        var lastError: Error?
        for attempt in 0..<3 {
            if Task.isCancelled { throw CancellationError() }
            do {
                if maxPixelSize <= 1024 {
                    return try await thumbnail(
                        for: url, sessionToken: sessionToken, mediaRevision: mediaRevision,
                        ignoringCache: ignoringCache || attempt > 0)
                }
                return try await original(
                    for: url, maxPixelSize: maxPixelSize, sessionToken: sessionToken,
                    mediaRevision: mediaRevision, ignoringCache: ignoringCache || attempt > 0)
            } catch let error as APIError {
                if Task.isCancelled { throw CancellationError() }
                lastError = error
                guard Self.shouldRetry(error), attempt < 2 else { throw error }
            }
            do {
                try await Task.sleep(nanoseconds: 1_500_000_000)
            } catch {
                throw CancellationError()
            }
        }
        throw lastError ?? APIError(code: "INTERNAL", message: "图片加载失败", status: 0)
    }

    /// 预取相邻页的原图（左右滑动前先落缓存），失败静默。
    func prefetchOriginals(
        _ requests: [(url: URL, mediaRevision: Int)], maxPixelSize: Int = 4096,
        sessionToken: String = ""
    ) {
        for request in requests {
            Task(priority: .utility) {
                _ = try? await original(
                    for: request.url, maxPixelSize: maxPixelSize, sessionToken: sessionToken,
                    mediaRevision: request.mediaRevision, ignoringCache: false)
            }
        }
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

    private nonisolated static func shouldRetry(_ error: APIError) -> Bool {
        error.isOffline || error.status == 404 || error.status == 408 || error.status == 429
            || error.status >= 500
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
