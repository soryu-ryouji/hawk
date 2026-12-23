import Foundation
import UniformTypeIdentifiers

nonisolated struct ImportDestination: Equatable, Sendable {
    var folderPath = ""
    var categories: Set<String> = []
    var tags: Set<String> = []
}

nonisolated struct PhotoImportError: LocalizedError, Sendable {
    let message: String
    var errorDescription: String? { message }

    init(_ message: String) { self.message = message }
}

nonisolated struct PhotoImportClient: Sendable {
    let baseURL: URL
    let token: String
    var session: URLSession = .shared

    private struct Envelope<T: Decodable>: Decodable {
        let status: String
        let data: T?
        let error: ErrorPayload?
    }

    private struct ErrorPayload: Decodable {
        let code: String?
        let message: String?
    }

    private struct Named: Decodable {
        let name: String
    }

    private struct UploadResult: Decodable {
        let skipped: Bool
    }

    func libraryName() async throws -> String {
        let info: Named = try await get("api/v1/library/info")
        return info.name
    }

    func categories() async throws -> [String] {
        let list: [Named] = try await get("api/v1/category/list")
        return list.map(\.name)
    }

    func tags() async throws -> [String] {
        let list: [Named] = try await get("api/v1/tag/list")
        return list.map(\.name)
    }

    /// 逐张从磁盘上传；只有服务端明确返回 skipped 才计为重复。
    @concurrent
    func upload(
        fileURL: URL, filename: String, destination: ImportDestination, unlock: String? = nil
    ) async throws -> Bool {
        let boundary = "hawk-\(UUID().uuidString)"
        let bodyURL = FileManager.default.temporaryDirectory
            .appendingPathComponent("hawk-upload-\(UUID().uuidString)")
        defer { try? FileManager.default.removeItem(at: bodyURL) }
        try MultipartBody.write(
            to: bodyURL, boundary: boundary, fileURL: fileURL, filename: filename,
            destination: destination)
        try Task.checkCancellation()
        var request = request("api/v1/item/upload")
        request.httpMethod = "POST"
        if let unlock { request.setValue(unlock, forHTTPHeaderField: "X-Hawk-Unlock") }
        request.setValue(
            "multipart/form-data; boundary=\(boundary)", forHTTPHeaderField: "Content-Type")
        request.timeoutInterval = 120
        let (data, response) = try await session.upload(for: request, fromFile: bodyURL)
        let result: UploadResult = try Self.decode(data, response: response)
        return result.skipped
    }

    private func request(_ path: String) -> URLRequest {
        var request = URLRequest(url: baseURL.appending(path: path))
        request.setValue("Bearer \(token)", forHTTPHeaderField: "Authorization")
        return request
    }

    private func get<Value: Decodable>(_ path: String) async throws -> Value {
        var request = request(path)
        request.timeoutInterval = 15
        let (data, response) = try await session.data(for: request)
        return try Self.decode(data, response: response)
    }

    private static func decode<Value: Decodable>(_ data: Data, response: URLResponse) throws
        -> Value
    {
        let status = (response as? HTTPURLResponse)?.statusCode ?? 0
        let envelope = try? JSONDecoder().decode(Envelope<Value>.self, from: data)
        if (200..<300).contains(status), envelope?.status == "success", let value = envelope?.data {
            return value
        }
        let code = envelope?.error?.code
        if code == "LOCKED" { throw PhotoImportError("内容已锁定，请先在 hawk 解锁") }
        if status == 401 || code == "UNAUTHORIZED" {
            throw PhotoImportError("连接凭证已失效，请在 hawk 重新连接素材库")
        }
        if status == 403 || code == "READ_ONLY" { throw PhotoImportError("当前连接没有导入权限") }
        if status == 413 { throw PhotoImportError("单张图片的上传请求不能超过 256 MiB") }
        if let message = envelope?.error?.message { throw PhotoImportError(message) }
        throw PhotoImportError((200..<300).contains(status) ? "服务端响应无法解析" : "服务端响应 \(status)")
    }
}

nonisolated enum MultipartBody {
    static func write(
        to bodyURL: URL, boundary: String, fileURL: URL, filename: String,
        destination: ImportDestination
    ) throws {
        FileManager.default.createFile(atPath: bodyURL.path, contents: nil)
        let output = try FileHandle(forWritingTo: bodyURL)
        defer { try? output.close() }

        func field(_ name: String, _ value: String) throws {
            let text =
                "--\(boundary)\r\nContent-Disposition: form-data; name=\"\(name)\"\r\n\r\n\(value)\r\n"
            try output.write(contentsOf: Data(text.utf8))
        }
        if !destination.folderPath.isEmpty { try field("folder_path", destination.folderPath) }
        for name in destination.categories.sorted() where !name.isEmpty {
            try field("categories", name)
        }
        for tag in destination.tags.sorted() where !tag.isEmpty { try field("tags", tag) }
        try field("skip_existing", "true")

        let safeName =
            filename
            .replacingOccurrences(of: "\"", with: "")
            .replacingOccurrences(of: "\r", with: "")
            .replacingOccurrences(of: "\n", with: "")
            .replacingOccurrences(of: "\\", with: "_")
        let mime =
            UTType(filenameExtension: (safeName as NSString).pathExtension)?.preferredMIMEType
            ?? "application/octet-stream"
        let header =
            "--\(boundary)\r\nContent-Disposition: form-data; name=\"file\"; filename=\"\(safeName)\"\r\nContent-Type: \(mime)\r\n\r\n"
        try output.write(contentsOf: Data(header.utf8))
        let input = try FileHandle(forReadingFrom: fileURL)
        defer { try? input.close() }
        while let chunk = try input.read(upToCount: 1 << 20), !chunk.isEmpty {
            try Task.checkCancellation()
            try output.write(contentsOf: chunk)
        }
        try output.write(contentsOf: Data("\r\n--\(boundary)--\r\n".utf8))
    }
}
