# 技术栈

## 总览

```text
后端：Go
前端：Vue 3 + TypeScript (Vite)，只走 HTTP
桌面端：Electron + Vue（跨平台）与 C# + WPF（Windows），本地库使用独立 Go 后端
移动端：Swift + SwiftUI（iOS 26+）/ Kotlin + Jetpack Compose（Android 8+），原生，复用同一套 HTTP 契约
契约：OpenAPI
传输：局域网明文 HTTP（不做 TLS/QUIC 加密）
```

## 后端

Go 1.27，见 [hawk-daemon](backend/server-go.md)（`hawk-daemon/`）：

- HTTP：标准库 `net/http`（Go 1.22+ 路由模式）+ SSE
- SQLite：`modernc.org/sqlite`（纯 Go，无 cgo）
- 文件监听：`fsnotify`
- 内容哈希：`zeebo/blake3`（item id = BLAKE3 hex，存储契约）
- 图像：标准库 + `golang.org/x/image` + `disintegration/imaging`（Lanczos）+ `gen2brain/webp`（cgo-free WebP 编解码）
- 视频探测和抽帧在独立进程中执行。Windows 使用 [hawk-media.exe](../tools/media-windows.cpp) 调用 Media Foundation，macOS 使用 [hawk-media](../tools/media-macos.swift) 调用 AVFoundation。Go 端与图片共用 WebP 编码器。Linux 不运行视频派生工具。
- 配置/注册表：`pelletier/go-toml/v2`
- 密码哈希：`golang.org/x/crypto/argon2`（锁）

并发模型：一把 `RWMutex` 保护内存索引；写入由 `writeMu` 串行；扫描、监听、缩略图在独立 goroutine 中做 IO/CPU 工作。结果在锁内暂存，按 SQLite 提交、原子更新内存索引、发布事件的顺序应用；缓存文件删除回到锁外执行。没有单独的 actor 框架。

## 前端与桌面壳：hawk-app/

Electron 壳 + Vue 3 前端（Composition API + `<script setup>` + Pinia），设计见 [hawk-app 设计](frontend/hawk-app.md)。约束：

- 前端只通过 REST API 与后端通信，不依赖 Electron IPC
- Electron 主进程只负责：创建窗口、拉起/回收后端进程、注入 token、局域网连接描述符
- electron-builder 打包，`extraResources` 携带各平台 Go 后端二进制
- 配对二维码：`qrcode`（仅设置面板按需生成 PNG data URL）

## Windows 原生端 hawk-win/

[hawk-win](frontend/hawk-win.md) 使用 .NET 10、WPF 和 XAML。WindowChrome 处理无边框窗口的拖动和调整大小，标题栏及按钮由客户端绘制。HttpClient、System.Text.Json 和 System.Net.ServerSentEvents 负责协议层，SkiaSharp 解码 WebP 缩略图及原图，MediaElement 播放系统支持的视频。MSBuild 调用 Go 编译随程序分发的 daemon，并用 Node.js 26 在构建期打包共享网站与插件运行时。脚本继续使用 hawk-app 的 QuickJS 沙箱，QRCoder 生成设备配对二维码。xUnit 覆盖布局、状态和真实 daemon 联调。

## 移动端：hawk-ios/（M1 只读浏览已实现）

原生 iOS / iPadOS 客户端，设计见 [iOS 客户端设计](frontend/ios-app.md)。约束：

- Swift 6 + SwiftUI，部署目标 iOS 26.0，iPhone/iPad 单 target；不使用 WebView 壳、Kotlin Multiplatform、Flutter
- 只走 HTTP 契约：局域网明文 HTTP 直连 daemon，Bearer AccessKey
- iOS 当前无第三方依赖：网络用 URLSession，图片降采样用 ImageIO，视频用 AVKit / AVPlayer，凭证存 Keychain
- AI 能力：App Intents（Spotlight 语义索引）、Foundation Models（本地推理）、Vision（OCR/分类）
- M1 交付范围：局域网直连、扫码配对、齐行网格、首屏分页先出、预览/保存、搜索/筛选、文件夹树

## 移动端：hawk-android/（M1 只读浏览已实现）

原生 Android 客户端，设计见 [Android 客户端设计](frontend/android-app.md)。约束：

- Kotlin 2.4 + Jetpack Compose（Material 3），单模块 `app`，minSdk 26 / targetSdk 37；不使用 XML 布局、Fragment、Navigation Compose
- 只走 HTTP 契约：局域网明文 HTTP 直连 daemon，Bearer AccessKey
- 依赖：OkHttp 5、kotlinx.serialization、Coil 3、Media3 / ExoPlayer（视频）、CameraX + ZXing（扫码）；无 GMS 依赖
- 凭证存应用私有 SharedPreferences，备份通道关闭
- M1 交付范围：连接管理、扫码配对、在线首屏、齐行网格、窗口分页、预览/保存、搜索筛选、自适应侧栏

## 契约：OpenAPI

- `hawk-daemon/openapi.json` 是唯一契约来源；Go handler 与 DTO 按它实现
- `node tools/sync-openapi.mjs` 同步到 `hawk-daemon/internal/api/openapi.json`（`go:embed` 服务 `/openapi/v1.json`）
- Go 测试 `TestEmbeddedOpenAPIMatchesRepository` 校验两份文件同步
- TypeScript 类型从 schema 生成（`npm run gen:types`）；原 CI 校验生成产物与仓库同步（Actions 已停用，改为本地补跑）
