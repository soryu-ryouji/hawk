import Foundation

/// 分享扩展没有主 App 的会话，独立解析当前库的地址。
nonisolated struct ShareModel: Sendable {
    let client: PhotoImportClient
    let targetLabel: String
    let categories: [String]
    let tags: [String]

    static func connect() async throws -> ShareModel {
        guard let target = ShareTargetStore.load(), !target.accessKey.isEmpty else {
            throw PhotoImportError("请先在 hawk 连接素材库")
        }
        var lastError: Error = PhotoImportError("素材库地址不可用")
        for raw in target.urls {
            try Task.checkCancellation()
            guard let base = normalizedURL(raw) else { continue }
            let client = PhotoImportClient(baseURL: base, token: target.accessKey)
            do {
                _ = try await client.libraryName()
                async let categories = client.categories()
                async let tags = client.tags()
                return ShareModel(
                    client: client, targetLabel: target.label,
                    categories: ((try? await categories) ?? []).sorted(),
                    tags: ((try? await tags) ?? []).sorted())
            } catch {
                lastError = error
            }
        }
        throw lastError
    }

    private static func normalizedURL(_ raw: String) -> URL? {
        var value = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !value.isEmpty else { return nil }
        if !value.contains("://") { value = "http://\(value)" }
        guard let url = URL(string: value), url.scheme?.lowercased() == "http" else { return nil }
        return url
    }
}
