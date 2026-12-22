import SwiftUI

enum HawkTheme {
    static let gridInset: CGFloat = 8
    static let gridGap: CGFloat = 5
    static let thumbnailRadius: CGFloat = 5

    static let filterColors: [(hex: String, name: String)] = [
        ("#e5534b", "红色"), ("#e8a33d", "橙色"), ("#e5d54b", "黄色"), ("#4caf50", "绿色"),
        ("#4a9eff", "蓝色"), ("#8a6bff", "紫色"), ("#e06bb5", "粉色"), ("#e8e8e8", "白色"),
        ("#1e1e1e", "黑色"), ("#8b5a2b", "棕色"),
    ]
}

extension Color {
    init(hex: String) {
        let cleaned = hex.trimmingCharacters(in: CharacterSet.alphanumerics.inverted)
        var value: UInt64 = 0
        Scanner(string: cleaned).scanHexInt64(&value)
        let r: UInt64
        let g: UInt64
        let b: UInt64
        let a: UInt64
        switch cleaned.count {
        case 3:
            (r, g, b, a) = ((value >> 8) * 17, (value >> 4 & 0xF) * 17, (value & 0xF) * 17, 255)
        case 6:
            (r, g, b, a) = (value >> 16, value >> 8 & 0xFF, value & 0xFF, 255)
        case 8:
            (r, g, b, a) = (value >> 24, value >> 16 & 0xFF, value >> 8 & 0xFF, value & 0xFF)
        default:
            (r, g, b, a) = (128, 128, 128, 255)
        }
        self.init(
            .sRGB,
            red: Double(r) / 255,
            green: Double(g) / 255,
            blue: Double(b) / 255,
            opacity: Double(a) / 255
        )
    }
}
