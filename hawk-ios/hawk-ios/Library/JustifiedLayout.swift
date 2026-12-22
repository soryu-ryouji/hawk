import CoreGraphics

/// 齐行布局只计算缩略图，文件名高度由 SwiftUI 按当前字体决定。
nonisolated enum GridLayout {
    struct Cell: Identifiable, Hashable, Sendable {
        let index: Int
        let item: SkeletonItem
        let width: CGFloat
        let height: CGFloat

        var id: String { item.key }
    }

    struct Row: Identifiable, Hashable, Sendable {
        let id: String
        let cells: [Cell]
        let startIndex: Int
        let endIndex: Int

        var indexRange: Range<Int> { startIndex..<endIndex }
    }

    static func rows(
        _ items: [SkeletonItem], width: CGFloat, targetHeight: CGFloat, gap: CGFloat
    ) -> [Row] {
        guard width > 0, targetHeight > 0, !items.isEmpty else { return [] }
        var rows: [Row] = []
        var pending: [(index: Int, item: SkeletonItem, ratio: CGFloat)] = []
        var ratiosSum: CGFloat = 0

        func flush(isLast: Bool) {
            guard !pending.isEmpty else { return }
            let totalGap = CGFloat(pending.count - 1) * gap
            let fitHeight = (width - totalGap) / ratiosSum
            let height = min(fitHeight, isLast ? targetHeight : targetHeight * 1.75)
            let cells = pending.map { entry in
                Cell(
                    index: entry.index,
                    item: entry.item,
                    width: max(1, height * entry.ratio),
                    height: max(1, height)
                )
            }
            rows.append(
                Row(
                    id: pending[0].item.key,
                    cells: cells,
                    startIndex: pending[0].index,
                    endIndex: pending[pending.count - 1].index + 1
                )
            )
            pending.removeAll(keepingCapacity: true)
            ratiosSum = 0
        }

        for (index, item) in items.enumerated() {
            let ratio = CGFloat(item.aspectRatio)
            let available = width - CGFloat(pending.count) * gap
            let withNext = available / (ratiosSum + ratio)
            if !pending.isEmpty, withNext < targetHeight {
                // 比较换行前后的行高，避免两张横图只差几个点就各占一行。
                let withoutNext = (available + gap) / ratiosSum
                if withNext < targetHeight * 0.5
                    || withoutNext - targetHeight <= targetHeight - withNext
                {
                    flush(isLast: false)
                }
            }
            pending.append((index, item, ratio))
            ratiosSum += ratio
        }
        flush(isLast: true)
        return rows
    }
}
