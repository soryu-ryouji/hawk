# 架构设计

## 总体架构

hawk 是纯局域网素材管理工具，前后端通过 HTTP API 通信。桌面端打开本地库时由 Electron 或 Windows 原生客户端拉起 Go 后端进程，退出时一起回收。桌面和手机直接访问素材库所在设备的 Go 后端。浏览器插件通过本机 hawk-app 或 hawk-win 保存到桌面当前打开的库。

```text
┌──────────────────────────────────────────────────────┐
│                    用户素材目录                        │
│   design.jpg  photo.png  ...（无任何 hawk 文件）       │
│   .hawk/                                             │
│     ├── config.toml   项目配置（参与同步）              │
│     ├── categories.toml / tags.toml / view.toml /    │
│     │   global_filter.toml / locks.toml   注册表       │
│     ├── metadata.db   素材元数据（SQLite，本地专用）     │
│     └── trash/        回收站（本地专用）                │
│   缩略图 → 库外系统缓存目录（本地专用）                  │
└──────────────────────┬───────────────────────────────┘
                       │ 文件系统监听 / 读写
                       ▼
┌──────────────────────────────────────────────────────┐
│                 hawk-daemon (Go)                     │
│  ┌───────────┐  ┌───────────┐  ┌───────────────────┐│
│  │ Watcher   │  │ Hash      │  │ Thumbnail/Poster   ││
│  │ (fsnotify)│  │ (blake3)  │  │ (image/video/webp) ││
│  └───────────┘  └───────────┘  └───────────────────┘│
│  ┌────────────────────────┐                         │
│  │ In-Memory Index/Search │                         │
│  │ (启动时 SQLite 注水)    │                         │
│  └────────────────────────┘                         │
│       REST API + SSE (net/http)                     │
└──────────────────────┬───────────────────────────────┘
                       │ HTTP（局域网明文 + AccessKey）
          ┌────────────┼────────────┬────────────┐
          ▼            ▼            ▼            ▼
    ┌──────────┐ ┌──────────┐ ┌──────────┐ ┌──────────┐
    │ Web 前端 │ │ iOS      │ │ Android  │ │ Electron │
    │ (Vue 3)  │ │ SwiftUI  │ │ Compose  │ │ 插件入口 │
    └──────────┘ └──────────┘ └──────────┘ └──────────┘
```

详见 [技术栈](tech-stack.md) 与 [存储设计](backend/storage.md)。

## 核心原则

**1. 素材读写统一走 HTTP API**

Web 和桌面渲染进程通过 HTTP 读取和修改素材，通过 SSE 接收变更。桌面专有能力由 preload 提供，例如选择素材库和取得本机文件路径。

**2. 后端不依赖 Electron**

后端是独立的 Go 二进制，不依赖任何桌面端代码。

**3. API 契约先行**

REST API 由 `hawk-daemon/openapi.json` 固化契约；Go handler 与 DTO 按它实现，契约测试校验嵌入副本同步。TypeScript 类型从 schema 生成（`npm run gen:types`），二进制文件字段映射为 `Blob`。桌面端、Web 和插件复用这些类型。

**4. 编辑计算归客户端，server 归存储与管理**

图片编辑（旋转、裁切等）的解码/变换/重编码在客户端完成（Web 标准 canvas 能力），server 只提供存储层能力（`item/replace` 内容替换：校验、哈希、写盘、id 漂移闭环）。

本机管理员可通过 `item/add` 传绝对路径，让 daemon 在本机复制文件。其他导入走 `item/upload`。上传和编辑保存均使用 `multipart/form-data`，图片作为 `file` 二进制文件传输。原图和缩略图由 HTTP 直接返回文件内容。

**5. 局域网明文，不做传输加密**

产品边界是同一可信局域网。传输层不做 TLS/QUIC 加密，访问控制由目标 daemon 的 AccessKey + 能力表强制执行。需要跨网段时由用户自行用 Tailscale 等工具组网。

**6. 原文件播放与派生预览分离**

素材以 `resource_kind` 粗分为图片、视频、音频、模型、文档和其他文件。浏览器和原生播放器通过 `item/file` 的 HEAD / Range / 206 读取原视频。Windows 和 macOS 素材库所在设备的 daemon 分别在独立进程中通过 `hawk-media` 调用 Media Foundation 和 AVFoundation，提取视频信息和海报；Linux 不自动派生视频信息和海报。此过程不修改原文件。

Web 和 Electron 的媒体请求复用现有 Cookie 或同源 Bearer 注入。系统播放器使用短期、单素材、单位置的 playback 会话，长期 AccessKey 不进入播放 URL。客户端按资源类型选择预览器，只有当前页创建活跃播放器，邻页仅加载海报。

图片网格只请求 daemon 已生成的 512/1024 WebP 档，客户端按显示像素与 DPR 选档。预览先铺 1024 缩略图，仅当前页请求原图，相邻页不预取原图；离屏、快速翻页和关闭会释放订阅，共享加载器在最后一个使用者离开后取消网络请求。下载、重试退避和 daemon 派生队列分别调度：当前原图与可见缩略图优先，退避不占用下载槽，HTTP 缩略图未命中优先于扫描和维护生成。成功媒体响应使用私有长期缓存并按认证头、解锁请求头与 Cookie 区分，错误响应不缓存；客户端内存缓存按解码后的字节数或平台等价成本限制。

## 部署形态

### 桌面版（sidecar 模式）

[hawk-win](frontend/hawk-win.md) 使用 WPF 的自绘窗口和系统文件对话框，按库管理独立的 daemon 进程和 HTTP 会话。局域网直连只需目标设备运行 daemon。以下为跨平台桌面端的启动顺序。

Electron 壳与后端二进制一起打包发行（electron-builder 的 `extraResources`）：

```text
Electron 启动
  → 按本机设置启动插件集成服务，可直接连接远程素材库
  → 打开本地库时按配置选择 daemon 端口并生成随机 token
  → spawn hawk-daemon 子进程
      - `local <素材库路径> --port <端口> --web-dist <dist> --identity-dir <dir> --exit-on-stdin-close`
      - token 经环境变量 HAWK_ADMIN_TOKEN 传入
      - 先监听端口，初始索引后台构建
  → 轮询 GET /api/v1/app/startup（200ms 间隔）：
      starting → 进度帧驱动启动进度页；ready → 加载主界面；error → 弹错误框
  → SQLite 恢复后即可浏览已有索引，目录遍历和哈希在后台继续
Electron 换库、重启或退出
  → 关闭子进程专用的 stdin 管道，等待 daemon 停止后台任务、关闭监听器和数据库后退出
```

### API 与权限

`hawk-daemon/openapi.json` 定义对外契约。daemon 在 `internal/api/routes.go` 一起注册方法、路径模板、所需能力和处理函数。Go 的 `ServeMux` 匹配请求后执行对应的鉴权和就绪检查。角色权限与监听器上限取交集，只有本机管理员有管理权限。契约测试核对方法、路径和认证要求，避免新端点漏配或文档漂移。

本机环回端口默认使用 27371。Electron 以进程令牌调用管理接口，为当前 API 同源的图片和事件流补充 Bearer。健康检查和 OpenAPI 文档公开。API 地址中不携带登录凭证。详见[权限与凭证](backend/access-control.md)。

hawk-app 和 hawk-win 默认在 `127.0.0.1:27401–27410` 中选择一个空闲端口提供插件服务，桌面端可在「设置 → 插件」随时启停。插件从本机取得当前库标识、显示名和短期 token，将图片（含 GIF）或 MP4 视频以 Blob 形式通过 multipart 交给本机桌面端。桌面端核对目标并只转发允许的字段，远程设备地址和 AccessKey 留在桌面端。详见[插件接口](backend/server-rest-api-v1.md#浏览器插件集成)。

### 桌面插件和本地索引

Electron 主进程的 `PluginHost` 负责应用级插件的注册、启动、停用和退出清理。启用时如果偏好写入失败，会回收刚启动的服务。按库运行的网站与设备直连由 daemon 管理。设置面板将两类服务映射为同一种开关和状态显示。

外部单文件脚本通过 `hawk.define` 注册命令。主进程从已安装清单恢复菜单与启用状态，执行命令才创建工作线程和 QuickJS 实例。跨运行时仅传递 JSON，`libraryTools` 给脚本和 MCP 提供同一套经过校验的操作。切库后不会把执行中的操作重新路由到其他库。插件停用时回收线程，菜单和 MCP 命令列表都从运行时注册表刷新。

AI 搜索在独立的 utility process 中加载 ONNX 模型。按库保存向量，查询时先取得当前视图内可见的内容 ID，再计算相似度。列表和骨架接口都用 `order_by=ids` 延续相关性排序。参见[插件管理](frontend/plugins.md)。

远程 AI 请求通过素材库所在设备的 Peer 监听器进入。daemon 验证访问密钥，使用启动时注入的随机环回端口和独立凭证请求 Electron 的 AI 插件。这个接口只提供状态与搜索，随 daemon 退出关闭。推理进程固定使用本机 daemon，即使库主机窗口正浏览另一台设备，也不转发到那个设备。AI 索引包含全局隐藏素材，排除锁定项和回收站。每个模型按视觉及文本权重与输入尺寸区分缓存，不同库各有独立 SQLite。模型清单只提供固定格式的数据与文件哈希，下载验证后由推理子进程加载。基础向量优先建库，OCR 与局部特征在后台补算。检索以当前视图的可见内容为准，结合素材路径、备注、标签、分类与图片文字重排，远程客户端复用同一套排序。

### 局域网访问

daemon 提供两个可独立启停的监听器。`[web].enabled` 控制网站，`[web].peer_enabled` 控制其他设备直连和发现本机。关闭直连仍可主动连接其他设备。

- **Web 端口**（默认 27372）：托管 Web 前端，浏览器只在登录时提交 AccessKey，后续请求、图片和 SSE 复用 HttpOnly 会话 Cookie。退出时服务端撤销会话。
- **Peer 端口**（默认 27375）：给 hawk-app / iOS / Android 直连，Bearer AccessKey，不托管网页。手动连接地址省略端口时按 27375 补全；发现、配对、二维码和已保存连接使用实际监听端口。

两个端口都只监听局域网，不做 TLS。访问密钥由目标端签发、按库隔离；局域网密钥统一为 editor，撤销在下一请求生效。

### 局域网发现与配对

- 直连监听启动后，通过 UDP 27374 广播 probe/announce；在 Tailscale 等没有广播域的网络里，向 `tailscale status --json` 列出的同 tailnet 节点单播同一 probe。公告只含设备名、库名、端口与写能力提示，不含任何 token。
- 桌面端之间通过 `POST /api/v1/app/lan/pair-requests` 发起配对，目标端用户确认后签发专用 AccessKey；一次审批可双向保存回连 profile。
- 手机端通过二维码或手动输入「地址 + AccessKey」直连，二维码载荷只含 `access_key`、`lan_endpoints` 与库标识。

### 移动端（iOS / Android 原生，M1 只读浏览已实现）

移动端不走 WebView 壳，也不做服务器版：客户端只吃 HTTP 契约，局域网直连 daemon。选原生的原因是系统级集成（iOS 的 App Intents / Spotlight / Foundation Models，Android 的 App Actions / 系统搜索）只有原生可用。客户端不链接 AGPL 代码，许可证与上架不受约束。

- iOS：SwiftUI，设计见 [iOS 客户端设计](frontend/ios-app.md)
- Android：Kotlin + Jetpack Compose，设计见 [Android 客户端设计](frontend/android-app.md)

## 仓库结构

```text
hawk/
├── hawk-daemon/             ← Go 素材库 daemon
├── hawk-app/                ← 桌面应用（Electron 壳 + Vue 前端）
├── hawk-win/                ← Windows 原生客户端（C# + WPF）
├── hawk-browser-extension/  ← 浏览器插件（Chrome/Firefox，WXT）
├── hawk-ios/                ← iOS 原生客户端
├── hawk-android/            ← Android 原生客户端
├── tools/                   ← 仓库级脚本（构建/安装/冒烟/压测/文档链接检查）
└── docs/                    ← 设计文档
```
