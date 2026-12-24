# hawk-ios

iPhone / iPad 原生客户端（SwiftUI）。设计文档见 [../docs/frontend/ios-app.md](../docs/frontend/ios-app.md)。

## 环境

- Xcode 27（iOS 27.1 SDK），部署目标 iOS 26.0
- 真机调试需登录 Apple ID（免费账号签名 7 天有效；TestFlight 分发需付费开发者账号）

## 工程现状

| 项 | 值 |
| -- | -- |
| 工程 / target / scheme | `hawk-ios.xcodeproj` / `hawk-ios` + `hawk-ios-share` / 同名 scheme（已共享，进仓库） |
| 源码目录 | `hawk-ios/`（主 App）、`hawk-ios-share/`（分享扩展）、`PhotoImport/`（两端共享），均为 Xcode 同步文件夹 |
| App Group | `group.com.soryu-ryouji.hawk`（主 App 写当前库的地址与 AccessKey，分享扩展只读并直连 daemon HTTP API）；需付费开发者账号 |
| 部署目标 | iOS 26.0 / iPadOS 26.0（Foundation Models 文本能力 26.0，图片理解 27.0，按 `#available` 分支） |
| 设备 | iPhone + iPad 单 target（`TARGETED_DEVICE_FAMILY = "1,2"`） |
| Bundle ID | `com.soryu-ryouji.hawk` |
| Swift | Swift 6 语言模式；`SWIFT_DEFAULT_ACTOR_ISOLATION = MainActor`、`SWIFT_APPROACHABLE_CONCURRENCY = YES` |
| Info.plist | 由构建设置生成（`GENERATE_INFOPLIST_FILE = YES`），键走 `INFOPLIST_KEY_*`，不落文件 |
| 平台 | 仅 `iphoneos iphonesimulator`（不构建 macOS / visionOS） |
| 原生依赖 | 无第三方原生依赖，纯 URLSession HTTP；GRDB 计划在 M2 引入 |

新增 Info.plist 键时改 target 的 Build Settings（`INFOPLIST_KEY_<Key>`），不要改成物理 plist 文件。当前配置了：

- `NSLocalNetworkUsageDescription`：局域网直连素材库
- `NSCameraUsageDescription`：扫描配对二维码
- `NSPhotoLibraryAddUsageDescription`：保存图片和视频到相册（仅添加）。导入用系统照片选择器，只读取用户选中的图片，不申请相册读取权限
- `UIUserInterfaceStyle = Dark`：与桌面/web 深色主题一致

忽略规则在本目录的 `.gitignore`（与 `hawk-daemon/`、`hawk-app/` 的惯例一致，子项目自管）；仓库根 `.gitignore` 只放跨项目条目。

## 已实现

### 连接

- 纯局域网直连：候选地址依次读取 `/api/v1/app/lan/connection-info`，校验 `protocol=3` 后用 AccessKey 直接访问 daemon HTTP API（默认端口 27375）
- V3 配对载荷：`v=3`、可选 `target_library_id`、`access_key` 与 `lan_endpoints`；AccessKey 存 Keychain
- 手动填写局域网地址（端口可省略，默认 27375）+ AccessKey；首个候选失败后自动尝试其余地址
- 连接页优先显示已保存的素材库，左滑可编辑或删除。新连接可扫码、从剪贴板导入或手动填写地址与 AccessKey
- 连接阶段可视化（读取连接信息 → 索引就绪）与取消；失败回连接列表并展示服务端错误

### 浏览

- iPhone：底部 Tab（素材 / 浏览）：素材页是网格 + 搜索，浏览页是智能分组/文件夹树/分类/标签的推入式列表
- iPad：`NavigationSplitView`；横屏常驻侧栏，竖屏收起（detail 工具栏的系统按钮可随时拉出）；单栏（Split View / 窄窗口）自动退化为 Tab，两种导航切换保留当前视图
- 在线首屏不建索引：库信息 + 隐藏集 + 锁集到了就进主界面，`item/list` 首页与 `item/skeleton` 并发，分类/标签与计数后台补齐
- 齐行网格按窗口宽度选择目标行高，换行时取更接近目标高度的排法，`LazyVStack` 按需渲染。缩略图下只显示单行文件名；点击预览，长按打开操作菜单。各视图独立记忆滚动位置。缩略图按卡片显示像素（点 × 屏幕 scale）选择 512/1024 档，不请求原图
- 全屏预览（相册式手势）：横向翻页跟手（首尾页橡皮筋）、图片双击/双指缩放、放大后单指平移（越界回弹）。未放大时下拉，图片跟随手指缩小，背景逐渐透明；短拖松手回弹，下拉足够远或快速下甩收回当前缩略图。顶部显示文件名和序号，底部三个图标依次为保存到相册、系统分享、素材信息。尺寸、文件大小、备注等在信息面板查看。相邻页只加载 1024 缩略图，仅当前页叠加请求原图，切页即取消旧页的原图请求；原图成功后以既有暗底铺满 fitted 区域（透明原图不透出底层缩略图），加载中或失败时保持透明显示底图
- 视频按 `resource_kind` 分流：仅当前页创建短期播放会话与 AVKit 系统播放器，邻页只读缩略图海报；切页、关闭和退后台立即暂停并释放会话；缩略图显示播放/时长角标，详情显示时长、MIME、编码与音轨信息
- 原文件导出使用 `URLSession.download` 临时文件，不把媒体整读进内存；图片与视频分别走 Photos 对应 API，系统分享直接复用文件 URL
- 图片缓存按凭证命名空间、URL/ID、尺寸与媒体版本隔离且有界；共享在途下载按订阅计数，最后一个订阅者取消时才取消 URLSessionTask，主动取消不报错也不重试；缩略图 404（后台生成中）自动重试（最多三次尝试）并绕过旧缓存，原图 404 直接失败不自动重试；网络/超时/限流/5xx 仍自动重试（退避期间不占用在途下载），401/403 直接展示原因；全屏原图与详情图支持手动重新加载
- 工具栏提供系统搜索（名称/备注）和筛选（评分、短边像素范围、颜色）。短边可手输或选预设值。点「应用」提交，点网格上方的条件可单独移除。排序和设置在「更多」菜单中，支持下拉刷新
- 设置页可切换素材库、重新连接、调整缩略图大小或断开连接。点素材库名称查看地址、权限和扫描状态
- 排序偏好按视图（文件夹/分类/标签 scope）存服务端 `.hawk/view.toml`，与桌面端同步；局域网 AccessKey 恒为可读写

### 从相册导入

- 在素材网格右上角点「＋」，选择最多 20 张图片，核对缩略图、文件夹、分类和标签后点「保存」。从文件夹、分类或标签页进入时会预选当前项，其他页面默认保存到根目录。文件夹可搜索，分类和标签可搜索、多选。
- 只读连接、回收站和未解锁的视图不显示入口。保存后返回网格会自动刷新。
- 也可以在系统「照片」中点「分享 → hawk」，选分类和标签，保存到当前库根目录。
- 两个入口都逐张上传，显示进度和重复跳过数，失败后点「重试」从失败项继续。JPEG、PNG、GIF、WebP 不重编码，HEIC/HEIF 转 PNG；主 App 保留分辨率，分享扩展转码时将长边限制为 4096 像素。

### 锁与实时性

- 锁集 `lock/list` 进 bootstrap；锁定视图展示解锁界面（密码 → 全局票据），票据以 `X-Hawk-Unlock` 头与媒体 URL 的 `?unlock=` 附带；所有 folder/category/tag 共用同一密码，任一位置解锁后票据解锁全部锁，重新锁定任一位置或收到 `locks.changed` 都清空票据；列表、详情、缩略图与原图在 daemon 使用同一请求级票据判定
- 侧栏对锁定条目显示锁图标，未解锁的锁定文件夹不可展开，解锁后可展开；解锁后可长按「重新锁定」，清空全局票据后已展开的锁定子树不再渲染，再次解锁恢复展开；也可在「更多」菜单中选择「重新锁定」
- SSE `/api/v1/events` 使用 Bearer：`item.*` / `items.*` 更新详情与媒体版本，成员变化刷新骨架与计数，`locks.changed` / `global_filter.changed` / `library.updated` / `task.progress` / `lan.access.changed` 就地应用；断线按退避重连并对齐访问信息、锁、隐藏集、分类与计数；前后台切换自动停/启订阅

## 未实现 / 后续里程碑

- 本地索引（GRDB / SQLite）与离线浏览（M2）
- 首屏快照缓存（二次启动/切换库秒开）
- App Intents / Spotlight 语义索引（M2）
- Foundation Models 自然语言查询、Vision 图像理解（M3）
- 写回（标签/备注）（M4）

`hawk-iosTests` 覆盖网格布局、锁定语义、V3 配对、网络与播放契约、分享文件暂存，以及相册导入的目标选择、转码、multipart、去重和失败重试；图片侧覆盖缩略图选档/URL、图片缓存 key 隔离、重试策略和在途下载订阅计数。

## 开发与自检

```bash
# 在 hawk-ios/ 目录执行
# 格式化（提交前本地跑；配置在 .swift-format）
xcrun swift-format format --in-place --recursive hawk-ios PhotoImport hawk-ios-share hawk-iosTests
xcrun swift-format lint --strict --recursive hawk-ios PhotoImport hawk-ios-share hawk-iosTests

# 构建（不需要设备与签名）
xcodebuild -scheme hawk-ios -destination 'generic/platform=iOS Simulator' build

# 单元测试
xcodebuild test -scheme hawk-ios -destination 'platform=iOS Simulator,name=iPhone 17'
```

本地冒烟（Debug 构建）可用环境变量预置连接与落点，跳过手动输入：

```bash
SIMCTL_CHILD_HAWK_IOS_DEBUG_PROFILE='{"id":"11111111-1111-1111-1111-111111111111","kind":"lan","name":"测试素材库","url":"http://127.0.0.1:27375","accessKey":"<access-key>"}' \
  xcrun simctl launch booted com.soryu-ryouji.hawk
```

| 变量 | 作用 |
| -- | -- |
| `HAWK_IOS_DEBUG_PROFILE` | 预置并激活一条连接（Keychain 里的旧连接不会随卸载清除，此变量每次都覆盖同 id 记录） |
| `HAWK_IOS_DEBUG_TAB` | `browse` 时直接落在浏览 Tab |
| `HAWK_IOS_DEBUG_FOLDER` | 直接打开指定文件夹（iPhone 推入 / iPad 选中） |
| `HAWK_IOS_DEBUG_PREVIEW` | `1` 自动打开首图预览，`info` 同时打开素材信息 |
| `HAWK_IOS_DEBUG_SHEET` | `filter` / `settings` 自动弹出对应面板 |
| `HAWK_IOS_DEBUG_UNLOCK` | 自动填入密码走一遍解锁链路（模拟器无法注入键盘输入） |

均在 `#if DEBUG` 内，Release 构建不含这些路径。真机冒烟仍需覆盖：

1. 局域网：扫码和手填 `http://<IP>:27375` + AccessKey 各一次，浏览缩略图、原图与 SSE；验证错误 AccessKey、daemon 未启动与多候选地址回退
2. 相册导入：在文件夹内点「＋」多选 JPEG / HEIC，指定分类、标签并保存，检查分辨率、目标位置和网格刷新；再次导入检查重复跳过，断网后重试检查已成功项不重传
3. 相册保存与分享：主 App 流式下载并保存原图/视频，分享复用文件 URL；从「照片」分享给 hawk，检查导入根目录和重复跳过
4. 锁定视图：输入密码解锁、错误密码保留服务端提示、退出重进需重新解锁
5. 凭证与前台：目标端删除设备后凭证失效并回到连接页；切后台再回来，列表、锁集和隐藏集刷新且不白屏

`ATS` 保持默认（不加 `NSAllowsArbitraryLoads`）。局域网请填 IP 字面量（如 `192.168.1.5:27375`）；若将来用 `.local` 主机名或 mDNS 发现，需要另行补 `NSAppTransportSecurity` / `NSBonjourServices`。

## 源码结构

```text
hawk-ios/hawk-ios/
├── HawkApp.swift            App 入口
├── App/
│   ├── AppModel.swift       启动状态机、连接编排、前后台切换
│   ├── AppTheme.swift       网格间距、筛选色板与颜色解析
│   └── Haptics.swift        触感反馈
├── Networking/
│   ├── APIClient.swift      信封解包、Bearer 鉴权、解锁票据头、SSE 会话、错误映射
│   ├── Models.swift         REST DTO、查询状态、视图/锁/排序偏好模型
│   ├── EventStream.swift    SSE 帧解析
│   └── UnlockTicketStore.swift  解锁票据（全局单份）
├── Connection/
│   ├── ConnectionProfile.swift
│   ├── ConnectionStore.swift
│   ├── ConnectionLauncher.swift  局域网候选连接、协议校验与启动等待
│   ├── KeychainStore.swift
│   ├── ShareTarget.swift  分享给扩展的当前库地址与 AccessKey
│   └── PairingPayload.swift
├── Library/
│   ├── LibraryContext.swift 会话级共享状态：库信息/分类树/计数/锁/隐藏集/排序偏好/SSE
│   ├── PhotoImport.swift    导入默认目标、权限与解锁票据
│   ├── GridStore.swift      单个网格页的视图、查询、骨架与分页详情
│   └── JustifiedLayout.swift 齐行布局纯函数
├── Support/
│   ├── ImageStore.swift     缩略图/原图降采样、凭证隔离缓存、共享下载取消与错误重试
│   ├── MediaExporter.swift  保存到相册 / 分享原文件
│   ├── PhotoSaver.swift
│   └── Format.swift
└── Views/
    ├── RootView.swift       阶段切换
    ├── AdaptiveLibraryView.swift  iPhone Tab / iPad 分栏与横竖屏
    ├── BrowseScreen.swift   智能分组/文件夹树/分类/标签
    ├── GridScreen.swift     网格页：工具栏、筛选、锁定态、预览入口
    ├── PhotoImportSheet.swift 系统照片选择器与导入确认页
    ├── ItemGrid.swift       缩略图、长按菜单、滚动位置、空态
    ├── PreviewView.swift    全屏预览、工具栏与手势
    ├── ItemInfoSheet.swift  素材信息、备注与视频参数
    ├── VideoPreview.swift   当前页 AVKit 播放、播放会话生命周期与邻页海报
    ├── ZoomableImage.swift  预览缩放层：UIScrollView 双击/双指缩放、越界回弹
    ├── LockScreen.swift     解锁界面
    ├── FilterSheet.swift / SettingsView.swift / ConnectView.swift / ProfileFormView.swift / QRScannerView.swift
    └── Components.swift     连接与扫描状态、错误提示、操作反馈

hawk-ios/PhotoImport/       两端共享：图片准备、导入表单、批量上传与重试
hawk-ios/hawk-ios-share/    Share Extension：读取分享图片和当前库连接
hawk-ios/hawk-iosTests/     网格、锁、配对、网络契约与相册导入测试
```
