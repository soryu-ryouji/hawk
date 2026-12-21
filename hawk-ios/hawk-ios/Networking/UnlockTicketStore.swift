import Foundation

/// 解锁票据：全库所有锁共用一份密码，任一锁解锁后返回的票据解锁全部锁，
/// 随请求以 `X-Hawk-Unlock` 头或媒体 URL 的 `?unlock=` 参数附带。
/// 票据只存在本客户端内存中，清空即「锁定回去」。
/// 服务端语义见 hawk-daemon/internal/library/locks.go。
nonisolated final class UnlockTicketStore: @unchecked Sendable {
    private let lock = NSLock()
    private var ticket: String?

    var hasTicket: Bool {
        lock.withLock { ticket != nil }
    }

    func replace(_ token: String) {
        lock.withLock { ticket = token }
    }

    func clear() {
        lock.withLock { ticket = nil }
    }

    /// 请求头取值：无票返回 nil（不发送空头）。
    func headerValue() -> String? {
        lock.withLock { ticket }
    }
}
