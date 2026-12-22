import CoreGraphics
import Observation
import SwiftUI

/// 预览挂在根层 overlay，保留底下的网格以便下拉时显示和定位当前缩略图。
@MainActor
@Observable
final class PreviewCoordinator {
    struct Session: Identifiable {
        let id = UUID()
        let index: Int
        let key: String
        let showsInfo: Bool
        /// 源格子在全屏坐标下的矩形（hero 转场的起点与回场终点）；未知时用中心缩放兜底
        let sourceFrame: CGRect?
        let context: LibraryContext
        let store: GridStore
    }

    private(set) var session: Session?
    /// 可见格子的全局矩形（key = item key）：预览内左右翻页后，回场目标要跟着当前图走
    private(set) var cellFrames: [String: CGRect] = [:]

    func reportCellFrame(_ frame: CGRect, key: String) {
        cellFrames[key] = frame
    }

    /// 当前预览的图片（翻页后跟着变）：源格子置空与回场目标都按它走
    private(set) var activeKey: String?

    func setActiveKey(_ key: String?) {
        activeKey = key
    }

    /// 回场目标不在可视区时，请网格把该 item 所在行滚进视口（随后帧表会被重新填充）
    var scrollRequest: String?

    func requestCenterScroll(_ key: String) {
        scrollRequest = key
    }

    func clearScrollRequest() {
        scrollRequest = nil
    }
    /// 是否隐藏源格子缩略图：回场一开始就置 false，让缩略图在图片飞回期间提前重新就位
    private(set) var hidesSource = true

    func beginClosing() {
        hidesSource = false
    }

    func open(
        context: LibraryContext, store: GridStore, index: Int, showsInfo: Bool,
        sourceFrame: CGRect?
    ) {
        guard let item = store.item(at: index) else { return }
        hidesSource = true
        session = Session(
            index: index, key: item.key, showsInfo: showsInfo, sourceFrame: sourceFrame,
            context: context, store: store)
    }

    func close() {
        session = nil
        activeKey = nil
        hidesSource = true
    }
}
