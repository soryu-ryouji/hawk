import SwiftUI

struct LockScreen: View {
    let context: LibraryContext
    let target: LockTarget
    let view: LibraryView
    var onUnlocked: () -> Void

    @State private var password = ""
    @State private var busy = false
    @State private var error: String?
    @FocusState private var focused: Bool

    var body: some View {
        GeometryReader { proxy in
            ScrollView {
                VStack(spacing: 16) {
                    Image(systemName: "lock.fill")
                        .font(.largeTitle)
                        .foregroundStyle(.secondary)
                        .accessibilityHidden(true)
                    Text(
                        target == view.lockTarget
                            ? "\(target.dimension.title)已锁定" : "“\(target.displayName)”已锁定"
                    )
                    .font(.title3.weight(.semibold))
                    .multilineTextAlignment(.center)
                    .fixedSize(horizontal: false, vertical: true)

                    VStack(spacing: 12) {
                        SecureField("密码", text: $password)
                            .textFieldStyle(.plain)
                            .padding(.horizontal, 16)
                            .padding(.vertical, 12)
                            .frame(minHeight: 48)
                            .background(
                                Color(.secondarySystemBackground),
                                in: RoundedRectangle(cornerRadius: 14)
                            )
                            .submitLabel(.go)
                            .focused($focused)
                            .onSubmit { Task { await unlock() } }

                        if let error {
                            Text(error)
                                .font(.footnote)
                                .foregroundStyle(.red)
                                .multilineTextAlignment(.center)
                                .fixedSize(horizontal: false, vertical: true)
                                .transition(.opacity)
                        }

                        Button {
                            Task { await unlock() }
                        } label: {
                            Group {
                                if busy {
                                    ProgressView().controlSize(.small)
                                } else {
                                    Text("解锁")
                                }
                            }
                            .frame(maxWidth: .infinity)
                        }
                        .accessibilityLabel("解锁")
                        .buttonStyle(.glassProminent)
                        .controlSize(.large)
                        .disabled(password.isEmpty || busy)
                    }
                    .frame(maxWidth: .infinity)
                    .padding(.top, 6)
                }
                .padding(28)
                .frame(maxWidth: 420)
                .frame(maxWidth: .infinity)
                .frame(minHeight: proxy.size.height)
            }
            .scrollDismissesKeyboard(.interactively)
        }
        .onAppear { focused = true }
        .task { await debugAutoUnlock() }
        .animation(.easeOut(duration: 0.15), value: error)
    }

    #if DEBUG
        /// 本地冒烟：模拟器无法注入键盘输入，用环境变量自动填密码走一遍解锁链路
        private func debugAutoUnlock() async {
            guard let password = ProcessInfo.processInfo.environment["HAWK_IOS_DEBUG_UNLOCK"],
                !password.isEmpty
            else { return }
            self.password = password
            await unlock()
        }
    #else
        private func debugAutoUnlock() async {}
    #endif

    private func unlock() async {
        guard !busy, !password.isEmpty else { return }
        busy = true
        error = nil
        defer { busy = false }
        do {
            try await context.unlock(target, password: password)
            Haptics.success()
            password = ""
            focused = false
            onUnlocked()
        } catch {
            Haptics.warning()
            focused = true
            if let apiError = error as? APIError {
                self.error =
                    apiError.isThrottled ? apiError.message : "密码不正确，请重新输入"
            } else {
                self.error =
                    (error as? LocalizedError)?.errorDescription ?? error.localizedDescription
            }
        }
    }
}
