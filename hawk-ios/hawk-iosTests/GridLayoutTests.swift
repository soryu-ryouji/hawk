import XCTest

@testable import hawk_ios

nonisolated final class GridLayoutTests: XCTestCase {
    private func item(_ path: String, width: Int = 16, height: Int = 9) -> SkeletonItem {
        SkeletonItem(
            id: "same-content", path: path, resourceKind: .image, width: width, height: height,
            star: 0, size: 1024, media: nil)
    }

    func testLandscapePairFitsWithoutOversizedSingleRows() throws {
        let items = [item("a/1.jpg"), item("b/1.jpg"), item("c/1.jpg")]
        let rows = GridLayout.rows(items, width: 380, targetHeight: 130, gap: 5)
        let first = try XCTUnwrap(rows.first)
        XCTAssertEqual(first.indexRange, 0..<2)
        XCTAssertEqual(first.cells.reduce(0) { $0 + $1.width } + 5, 380, accuracy: 0.001)
        XCTAssertEqual(rows.last?.cells.first?.height, 130)
        XCTAssertEqual(rows.flatMap(\.cells).map(\.id), items.map(\.key))
    }

    func testPanoramaDoesNotCompressAdjacentImages() {
        let items = [item("a.jpg"), item("wide.jpg", width: 120, height: 9), item("last.jpg")]
        let rows = GridLayout.rows(items, width: 380, targetHeight: 130, gap: 5)
        XCTAssertEqual(rows.map(\.indexRange), [0..<1, 1..<2, 2..<3])
        XCTAssertEqual(rows.flatMap(\.cells).map(\.index), [0, 1, 2])
    }

    func testReflowKeepsAllItemsAndWindowIndices() {
        let items = (0..<96).map { item("folder/\($0).jpg", width: $0 % 12 + 5) }
        for width: CGFloat in [304, 380, 760, 1130] {
            let rows = GridLayout.rows(items, width: width, targetHeight: 130, gap: 5)
            XCTAssertEqual(rows.flatMap(\.indexRange), Array(items.indices))
            for row in rows {
                XCTAssertEqual(row.id, row.cells.first?.id)
                XCTAssertEqual(row.cells.map(\.index), Array(row.indexRange))
                let occupied =
                    row.cells.reduce(0) { $0 + $1.width } + CGFloat(row.cells.count - 1) * 5
                XCTAssertLessThanOrEqual(occupied, width + 0.001)
            }
        }
    }
}
