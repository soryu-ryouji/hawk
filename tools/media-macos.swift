// 独立进程隔离系统解码器。标准输出为一行元数据和按行排列的 BGRA 像素。
import AVFoundation
import CoreGraphics
import CoreMedia
import Darwin
import Foundation

struct Header: Encodable {
    let DurationMS: Int64
    let VideoCodec: String
    let AudioCodec: String
    let HasAudio: Bool
    let Width: Int
    let Height: Int
    let FrameWidth: Int
    let FrameHeight: Int
}

struct ToolError: Error, CustomStringConvertible {
    let description: String

    init(_ description: String) {
        self.description = description
    }
}

@main
enum Entry {
    static func main() async {
        guard CommandLine.arguments.count == 2 else {
            FileHandle.standardError.write(Data("usage: hawk-media <file>\n".utf8))
            exit(2)
        }

        do {
            try await extract(URL(fileURLWithPath: CommandLine.arguments[1]))
        } catch {
            FileHandle.standardError.write(Data("AVFoundation: \(error)\n".utf8))
            exit(1)
        }
    }
}

func extract(_ url: URL) async throws {
    let asset = AVURLAsset(url: url)
    let duration = try await asset.load(.duration)
    let videoTracks = try await asset.loadTracks(withMediaType: .video)
    let audioTracks = try await asset.loadTracks(withMediaType: .audio)

    guard let video = videoTracks.first else {
        throw ToolError("没有可显示的视频流")
    }

    let naturalSize = try await video.load(.naturalSize)
    let transform = try await video.load(.preferredTransform)
    let videoDescriptions = try await video.load(.formatDescriptions)
    let videoRange = try await video.load(.timeRange)

    guard naturalSize.width.isFinite, naturalSize.height.isFinite,
          naturalSize.width > 0, naturalSize.height > 0 else {
        throw ToolError("视频编码尺寸无效")
    }

    // 元数据和海报都按 preferredTransform 使用显示方向。
    let display = CGRect(origin: .zero, size: naturalSize).applying(transform)
    let displayWidth = abs(display.width)
    let displayHeight = abs(display.height)
    guard displayWidth.isFinite, displayHeight.isFinite,
          displayWidth >= 1, displayHeight >= 1,
          displayWidth <= 65535, displayHeight <= 65535 else {
        throw ToolError("视频显示尺寸无效")
    }

    var durationMS = milliseconds(duration)
    if durationMS == 0 {
        durationMS = milliseconds(videoRange.duration)
    }

    var audioCodec = ""
    if let audio = audioTracks.first {
        let descriptions = try await audio.load(.formatDescriptions)
        audioCodec = codecName(descriptions)
    }

    let generator = AVAssetImageGenerator(asset: asset)
    generator.appliesPreferredTrackTransform = true
    generator.maximumSize = CGSize(width: 1024, height: 1024)
    generator.requestedTimeToleranceBefore = .zero
    generator.requestedTimeToleranceAfter = .zero
    let requested = CMTime(seconds: durationMS > 1000 ? 1 : 0, preferredTimescale: 600)
    let (image, _) = try await generator.image(at: requested)

    let frameWidth = image.width
    let frameHeight = image.height
    let pixels = try bgraPixels(image)
    let header = Header(
        DurationMS: durationMS,
        VideoCodec: codecName(videoDescriptions),
        AudioCodec: audioCodec,
        HasAudio: !audioTracks.isEmpty,
        Width: Int(displayWidth.rounded()),
        Height: Int(displayHeight.rounded()),
        FrameWidth: frameWidth,
        FrameHeight: frameHeight
    )
    let json = try JSONEncoder().encode(header)
    guard json.count + 1 <= 4096 else {
        throw ToolError("视频帧头过大")
    }

    // 全部步骤成功后再写 stdout，避免错误结果被当成完整帧。
    let stdout = FileHandle.standardOutput
    try stdout.write(contentsOf: json)
    try stdout.write(contentsOf: Data([0x0A]))
    try stdout.write(contentsOf: Data(pixels))
}

func milliseconds(_ time: CMTime) -> Int64 {
    guard time.isValid, !time.isIndefinite else { return 0 }
    let seconds = CMTimeGetSeconds(time)
    guard seconds.isFinite, seconds > 0,
          seconds < Double(Int64.max) / 1000 else { return 0 }
    return Int64((seconds * 1000).rounded())
}

func bgraPixels(_ image: CGImage) throws -> [UInt8] {
    let width = image.width
    let height = image.height
    guard width > 0, height > 0, width <= 1024, height <= 1024 else {
        throw ToolError("解码帧尺寸无效：\(width)×\(height)")
    }
    guard let colorSpace = CGColorSpace(name: CGColorSpace.sRGB) else {
        throw ToolError("无法创建 sRGB 色彩空间")
    }

    var pixels = [UInt8](repeating: 0, count: width * height * 4)
    let bitmapInfo = CGBitmapInfo.byteOrder32Little.rawValue
        | CGImageAlphaInfo.premultipliedFirst.rawValue
    let drew = pixels.withUnsafeMutableBytes { raw -> Bool in
        guard let base = raw.baseAddress,
              let context = CGContext(
                  data: base,
                  width: width,
                  height: height,
                  bitsPerComponent: 8,
                  bytesPerRow: width * 4,
                  space: colorSpace,
                  bitmapInfo: bitmapInfo
              ) else { return false }
        context.setBlendMode(.copy)
        // 普通位图上下文的内存首行就是图片顶行，无需额外翻转。
        context.draw(image, in: CGRect(x: 0, y: 0, width: width, height: height))
        return true
    }
    guard drew else { throw ToolError("无法创建 BGRA 像素缓冲区") }
    return pixels
}

func codecName(_ descriptions: [CMFormatDescription]) -> String {
    guard let description = descriptions.first else { return "" }
    let raw = fourCC(CMFormatDescriptionGetMediaSubType(description))
    switch raw {
    case "avc1", "avc3": return "h264"
    case "hvc1", "hev1", "dvh1", "dvhe": return "hevc"
    case "av01": return "av1"
    case "vp09": return "vp9"
    case "vp08": return "vp8"
    case "jpeg", "mjpa", "mjpb": return "mjpeg"
    case "mp4v": return "mpeg4"
    case "mp2v": return "mpeg2video"
    case "ap4h", "ap4x", "apch", "apcn", "apcs", "apco": return "prores"
    case "mp4a", "aac ", "aach", "aacp", "aacl", "aace": return "aac"
    case ".mp3": return "mp3"
    case "alac": return "alac"
    case "ac-3": return "ac3"
    case "ec-3": return "eac3"
    case "Opus", "opus": return "opus"
    case "fLaC", "flac": return "flac"
    default: return raw.trimmingCharacters(in: .whitespaces)
    }
}

func fourCC(_ code: FourCharCode) -> String {
    let bytes: [UInt8] = [
        UInt8((code >> 24) & 0xff),
        UInt8((code >> 16) & 0xff),
        UInt8((code >> 8) & 0xff),
        UInt8(code & 0xff),
    ]
    return String(bytes: bytes, encoding: .ascii) ?? ""
}
